// What closes an ask by itself, and who is told that a PR ended: the thread that asked, once, whichever of the poll and Home saw it first.
import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test'
import { bindItemClosers, notifyPrEndedOnce, _unbindItemClosersForTesting } from '../../app/item-closers.js'
import { markOperatorTapped, markOperatorDismissed, markOperatorWrote, markUserMessaged } from '../../infra/home-status.js'
import { actRequest } from '../../app/web-act.js'
import { mergeAct, prState, type MergeDeps } from '../../app/web-merge.js'
import { isMergedPr, listRecentMergedPrs, recordMergedPr, _resetMergedPrsForTesting } from '../../connectors/github/merged-prs.js'
import { autoWatch, ensureMergeCloseWatch, listWatches, prWatchDeps, unwatchPr, watchPr, _pollAllForTesting, _setPortsForTesting } from '../../connectors/github/pr-watch.js'
import { emit, on, type EventMap } from '../../infra/event-bus.js'
import { checkIdempotency, clearIdempotency, listIdempotencyEntries, registerIdempotency } from '../../infra/idempotency.js'
import { applySessionItems, dismissItems, moveItems, stampMergeSha } from '../../sessions/items.js'
import { registry, sessionItemsOf, threadRegistry, type SessionInfo, type ThreadMetadata } from '../../sessions/registry.js'
import { removeSpecialist, setSpecialist } from '../../sessions/specialists.js'
import { isPushedSince } from '../../shared/items.js'
import type { DeliverOutcome } from '../../app/targets.js'

const NOW = 1_800_000_000_000
const PR = 'https://github.com/o/r/pull/42'
const merge = { key: 'PR #42', on: 'you', ask: 'merge', text: 'Merge it', url: PR }
const question = { key: 'Wire', on: 'you', ask: 'answer', text: 'Resend it?' }
const realApi = prWatchDeps.api

let told: string[] = [], refuse = 0
let pr: { state: string; merged?: boolean; title: string; head: { sha: string } }
let heads: Array<{ resolve: (sha: string, at?: number) => void; fail: () => void }> = []
let observed: EventMap['pr:observed'][] = [], replied: EventMap['operator:replied'][] = [], ended: string[][] = []
let offs: Array<() => void> = []

function clear(): void {
  for (const id of [...registry.sessions.keys()]) registry.delete(id)
  for (const id of [...registry.threadToSession.keys()]) registry.deleteThread(id)
  threadRegistry.threads.clear()
  for (const w of listWatches()) unwatchPr(w.prUrl)
  for (const e of listIdempotencyEntries()) clearIdempotency(e.key)
  _resetMergedPrsForTesting()
}
function session(name: string, over: Partial<SessionInfo> = {}): SessionInfo {
  const info = { sessionId: `s-${name}`, tmuxName: name, threadId: `t-${name}`, topic: '', createdAt: 1, lastActive: 1, listening: false, engine: 'claude', adapter: { liveness: () => 'alive', isConnected: () => true }, sessionType: 'thread_owner', parentId: null, ...over } as unknown as SessionInfo
  registry.set(info.sessionId, info)
  if (info.sessionType !== 'thread_guest') {
    registry.setThread(info.threadId, info.sessionId)
    threadRegistry.threads.set(info.threadId, { threadId: info.threadId, topic: '', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0, sessionHistory: [] } as unknown as ThreadMetadata)
  }
  return info
}
const say = (info: SessionInfo, ...deltas: unknown[]) => { applySessionItems(info, null, deltas); return sessionItemsOf(info) }
const ask = (info: SessionInfo, n = 0) => { const on = sessionItemsOf(info)[n]!.on; if (on.kind !== 'operator') throw new Error('not an ask'); return on }
const lives = (info: SessionInfo) => sessionItemsOf(info).map(i => i.life.state === 'closed' ? i.life.how : i.life.state)
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
const landed = (to: string): DeliverOutcome => ({ ok: true, status: 'queued', sessionId: 's', sessionName: 's', threadId: to, revived: false })
const deliver = async ({ to }: { to: string }): Promise<DeliverOutcome> => {
  if (refuse > 0) { refuse--; return { ok: false, failure: { kind: 'deferred', reason: 'busy' } } }
  told.push(to)
  return landed(to)
}

const webDeps = (over: Partial<MergeDeps> = {}): MergeDeps => ({
  board: async () => ({ merges: [{ thread: 't-kid', need: 'kid-need', url: PR, words: '' }] }) as never,
  say: async thread => { told.push(thread) },
  gql: async q => {
    if (q.startsWith('mutation')) { pr = { ...pr, state: 'closed', merged: true }; return { data: {} } }
    return { data: { repository: { viewerDefaultMergeMethod: 'SQUASH', pullRequest: { id: 'P', title: 'Fix', body: '', state: pr.merged ? 'MERGED' : 'OPEN', isDraft: false, mergeable: 'MERGEABLE', headRefOid: 'aaa', baseRefName: 'main', additions: 1, deletions: 1, changedFiles: 1, reviewThreads: { nodes: [] }, commits: { nodes: [] } } } } }
  },
  ...over,
})
/** A tap on Merge in a chat (the parent's, unless named). */
const tap = (by: { askId?: string; need?: string }, deps = webDeps(), thread = 't-pm') => mergeAct(thread, { kind: 'merge', need: '', sha: 'aaa', base: 'main', url: PR, failed: false, open: 0, ...by }, deps)

beforeEach(() => {
  setSystemTime(NOW); clear()
  told = []; refuse = 0; heads = []; observed = []; replied = []; ended = []
  pr = { state: 'open', title: 'Fix', head: { sha: 'aaa' } }
  prWatchDeps.api = async endpoint => endpoint.endsWith('pulls/42') ? pr : endpoint.includes('check-runs') ? { check_runs: [] } : endpoint.endsWith('/status') ? { statuses: [] } : []
  _setPortsForTesting({ deliver, onWatchRemoved: () => {} })
  bindItemClosers({ deliver, readHead: () => new Promise((resolve, reject) => heads.push({ resolve: (sha, at = NOW) => resolve({ sha, at }), fail: () => reject(new Error('down')) })) })
  offs = [on('pr:observed', e => { observed.push(e) }, 'test'), on('operator:replied', e => { replied.push(e) }, 'test'), on('items:closed', e => { ended.push(e.items.map(i => i.key)) }, 'test')]
})
afterEach(() => { _unbindItemClosersForTesting(); for (const off of offs) off(); prWatchDeps.api = realApi; clear(); setSystemTime() })

test('a PR merged on GitHub closes its ask, is remembered as merged, and its asker is told once', async () => {
  const s = session('kid')
  say(s, merge)
  pr = { ...pr, state: 'closed', merged: true }
  await _pollAllForTesting()
  emit('pr:observed', observed[0]!)
  ensureMergeCloseWatch(PR, s.sessionId, s.threadId)
  await _pollAllForTesting()
  expect([lives(s), told, listWatches(), isMergedPr(PR)]).toEqual([['merged'], ['t-kid'], [], true])
  expect(observed[0]).toEqual({ prUrl: PR, state: 'MERGED', sha: 'aaa', title: 'Fix', at: NOW })
  expect(listRecentMergedPrs(0, NOW)[0]!.threadIds).toEqual(['t-kid'])
})

test('a notice that did not land is told by the watch, now or at a later poll', async () => {
  const s = session('kid')
  say(s, merge)
  pr = { ...pr, state: 'closed' }
  refuse = 2   // the closer's try, and the watch's own after it
  await _pollAllForTesting()
  expect([told, listWatches().length, lives(s)]).toEqual([[], 1, ['pr_closed']])
  await _pollAllForTesting()
  expect([told, listWatches()]).toEqual([['t-kid'], []])
})

test('a specialist is told once, though its watch names it and its ask names its thread', async () => {
  setSpecialist('ops', { threadId: 't-kid' } as never)
  try {
    say(session('kid'), merge)
    pr = { ...pr, state: 'closed', merged: true }
    expect(listWatches().map(w => w.to)).toEqual(['ops'])
    await _pollAllForTesting()
    expect([told, listWatches()]).toEqual([['t-kid'], []])
    expect(await notifyPrEndedOnce({ prUrl: 'https://github.com/O/R/pull/42/files', how: 'merged', ownerThreadId: 't-kid' })).toBe(false)
  } finally { removeSpecialist('ops') }
})

test('a PR closed, opened again and closed again is told both times', async () => {
  const s = session('kid')
  // As app/targets.ts deliverVia: a key that landed is not delivered again. The ask's own notice has none, so it is made to fail.
  _setPortsForTesting({ deliver: async (t, _text, o) => { if (checkIdempotency(o.idempotencyKey!).blocked) return landed(t.to); registerIdempotency(o.idempotencyKey!, '', 60_000, 'completed'); return deliver(t) }, onWatchRemoved: () => {} })
  for (let n = 1; n <= 2; n++) {
    pr = { ...pr, state: 'open' }
    say(s, merge)
    await _pollAllForTesting()
    pr = { ...pr, state: 'closed' }
    refuse = 1
    await _pollAllForTesting()
    expect(told.length).toBe(n)
  }
})

test('merged from Home, by its ask or the board\'s need, from its parent\'s chat: only the session that asked is told, and no poll tells it again', async () => {
  for (const how of ['askId', 'need'] as const) {
    clear(); told = []; observed = []
    pr = { state: 'open', title: 'Fix', head: { sha: 'aaa' } }
    const pm = session('pm'), kid = session('kid', { parentId: 's-pm' })
    say(kid, merge)
    ensureMergeCloseWatch(PR, pm.sessionId, pm.threadId)
    expect(await (how === 'askId' ? tap({ askId: ask(kid).askId }) : tap({ need: 'kid-need' }, webDeps(), 't-kid'))).toBeUndefined()
    expect(observed.map(o => [o.state, o.sha])).toEqual([['MERGED', 'aaa']])
    await _pollAllForTesting()
    expect([how, told, lives(kid), listWatches()]).toEqual([how, ['t-kid'], ['merged'], []])
  }
})

test('a parent with no session now is left out too, and is not recorded as having watched the merge', async () => {
  const pm = session('pm'), kid = session('kid', { parentId: 's-pm' })
  threadRegistry.get('t-pm')!.sessionHistory = [{ sessionId: 's-pm', tmuxName: 'pm', startedAt: 1, endedAt: 2 }] as never
  say(kid, merge)
  ensureMergeCloseWatch(PR, pm.sessionId, pm.threadId)
  registry.delete('s-pm'); registry.deleteThread('t-pm')
  await tap({ askId: ask(kid).askId })
  expect([told, listWatches().map(w => w.to), listRecentMergedPrs(0, NOW)[0]!.threadIds]).toEqual([['t-kid'], ['t-kid'], ['t-kid']])
})

test('an ask by need, which no item holds, is told by hydra when the chat could not be', async () => {
  session('kid')
  expect(await tap({ need: 'kid-need' }, webDeps({ say: async () => { throw new Error('gone') } }), 't-kid')).toBeUndefined()
  expect(told).toEqual(['t-kid'])
})

test('one watch for a thread and a PR, however its address is spelled: one poll, and one unwatch ends it', async () => {
  const s = session('kid'), spelled = 'https://github.com/O/R/pull/42'
  ensureMergeCloseWatch(spelled, s.sessionId, s.threadId)
  autoWatch(s.sessionId, spelled)
  while (listWatches()[0]!.wakeOn) await Bun.sleep(1)
  await watchPr(`${spelled}/files`, s.sessionId, s.threadId, { wakeOn: ['close'] })
  expect(listWatches().map(w => [w.to, w.wakeOn, w.prUrl])).toEqual([['t-kid', ['close'], PR]])
  unwatchPr(PR)
  expect(listWatches()).toEqual([])
  for (const [name, url] of [['kid', PR], ['pm', spelled], ['peer', PR]] as const) await watchPr(url, session(name).sessionId, `t-${name}`, { wakeOn: ['close'] })
  observed = []
  pr = { ...pr, state: 'closed', merged: true }
  await _pollAllForTesting()
  expect([observed.length, told.sort(), listWatches()]).toEqual([1, ['t-kid', 't-peer', 't-pm'], []])
  const held = session('held', { artifacts: [spelled] })
  registry.dropArtifact(PR)
  expect(held.artifacts).toEqual([])
})

test('a watch someone asked for, or one not above the asker, still hears of a merge from Home', async () => {
  const pm = session('pm'), kid = session('kid', { parentId: 's-pm' }), peer = session('peer')
  say(kid, merge)
  await watchPr(PR, pm.sessionId, pm.threadId, { wakeOn: ['close'] })
  ensureMergeCloseWatch(PR, peer.sessionId, peer.threadId)
  await tap({ askId: ask(kid).askId })
  await _pollAllForTesting()
  expect(told.sort()).toEqual(['t-kid', 't-peer', 't-pm'])
})

test('when Home could not tell the asker, hydra does, once, and its parent is still left out', async () => {
  const pm = session('pm'), kid = session('kid', { parentId: 's-pm' })
  say(kid, merge)
  ensureMergeCloseWatch(PR, pm.sessionId, pm.threadId)
  let fail!: () => void
  const merging = tap({ askId: ask(kid).askId }, webDeps({ say: () => new Promise((_, reject) => { fail = () => reject(new Error('gone')) }) }))
  while (!fail) await settle()
  const poll = _pollAllForTesting()
  await settle()
  expect(told).toEqual([])
  fail()
  expect(await merging).toBeUndefined()
  await poll
  await _pollAllForTesting()
  expect(told).toEqual(['t-kid'])
})

test('an ask that closed, or never was, merges nothing; an ask id from outside is checked', async () => {
  const kid = session('kid')
  say(kid, merge, question)
  const { askId } = ask(kid), other = ask(kid, 1).askId
  expect(await mergeAct('t-kid', { kind: 'merge', need: '', askId, sha: 'aaa', base: 'main', url: 'https://github.com/o/r/pull/43', failed: false, open: 0 }, webDeps())).toBe('It changed since you looked')
  say(kid, { key: 'PR #42', on: 'done' })
  expect([await tap({ askId }), await tap({ askId: other }), told, pr.merged]).toEqual(['Nobody is asking for this merge any more', 'Nobody is asking for this merge any more', [], undefined])
  const body = (id: unknown) => actRequest({ key: 'k', act: { kind: 'merge', need: '', askId: id, sha: 'a'.repeat(40), base: 'main', url: PR, failed: false, open: 0 } })
  expect([body('a-1f')?.act, body('x'), body(7)]).toMatchObject([{ askId: 'a-1f' }, undefined, undefined])
  expect(body(undefined)?.act).not.toHaveProperty('askId')
})

test('asking for a merge never takes a wake away from a watch, and a close-only one gives way to a full one', async () => {
  const s = session('kid'), pm = session('pm')
  await watchPr(PR, s.sessionId, s.threadId, { wakeOn: ['feedback', 'green'] })
  ensureMergeCloseWatch('https://github.com/O/R/pull/42/files', s.sessionId, s.threadId)
  expect(listWatches().map(w => [w.wakeOn, w.auto])).toEqual([[['feedback', 'green', 'close'], undefined]])
  unwatchPr(PR)
  ensureMergeCloseWatch(PR, s.sessionId, s.threadId)
  expect(listWatches().map(w => [w.wakeOn, w.auto])).toEqual([[['close'], true]])
  // A parent's own feedback watch does not take it over, and the asker's reply that links the PR still starts its feedback.
  await watchPr(PR, pm.sessionId, pm.threadId, { wakeOn: ['green', 'close'] })
  autoWatch(s.sessionId, PR)
  while (listWatches().find(w => w.to === 't-kid')?.wakeOn) await Bun.sleep(1)
  unwatchPr(PR)
  ensureMergeCloseWatch(PR, s.sessionId, s.threadId)
  await watchPr(PR, pm.sessionId, pm.threadId)
  await watchPr(PR, pm.sessionId, pm.threadId, { wakeOn: ['feedback', 'close'] })
  expect(listWatches().map(w => w.to).sort()).toEqual(['t-kid', 't-pm'])
})

test('a merge ask covers the head its own read gave; a push shows, and a slow or stale read takes nothing back', async () => {
  const s = session('kid')
  say(s, merge)
  setSystemTime(NOW + 10)
  pr = { ...pr, head: { sha: 'bbb' } }
  await _pollAllForTesting()
  heads[0]!.resolve('aaa', NOW)   // asked before the poll, answered after it
  await settle()
  expect([ask(s), isPushedSince(sessionItemsOf(s)[0]!)]).toMatchObject([{ askedSha: 'aaa', headSha: 'bbb' }, true])
  say(s, merge)
  // Asked for in the same millisecond as the poll, the ask's own read does not win.
  stampMergeSha(ask(s).askId, 2, 'aaa', false, NOW + 10)
  expect(ask(s)).toMatchObject({ askedSha: 'aaa', headSha: 'bbb' })
  say(s, merge)
  expect(ask(s)).toMatchObject({ askedSha: null, headSha: 'bbb' })
  expect(stampMergeSha(ask(s).askId, 1, 'aaa', false, NOW + 20)).toBe(false)
  heads[2]!.fail()
  await settle()
  expect(ask(s)).toMatchObject({ askedSha: null })
})

test('the operator\'s message answers the questions of the session it reached, asked by then; Done and a card tap answer none', () => {
  const host = session('host'), guest = session('critic', { sessionType: 'thread_guest', threadId: 't-host' })
  say(host, question, merge, { key: 'Card', on: 'you', ask: 'do' }); say(guest, question)
  setSystemTime(NOW + 10)
  say(host, { ...question, key: 'Later' })
  markOperatorDismissed(host, NOW); markOperatorTapped(host, NOW)
  expect([replied, lives(host)]).toEqual([[], ['open', 'open', 'open', 'open']])
  markUserMessaged(host, true, NOW, 'm0', true)   // what Merge says for the operator
  expect([replied, lives(host)]).toEqual([[], ['open', 'open', 'open', 'open']])
  markUserMessaged(host, true, NOW, 'm1')
  expect(replied).toEqual([{ sessionId: 's-host', threadId: 't-host', messageId: 'm1', at: NOW }])
  expect([lives(host), lives(guest)]).toEqual([['answered', 'open', 'open', 'open'], ['open']])
  markOperatorWrote(guest, NOW)
  expect([lives(host), lives(guest)]).toEqual([['answered', 'open', 'open', 'open'], ['answered']])
})

test('a PR known to have merged is asked for by no item, whatever became of the one that asked, and a move closes its ask', () => {
  const a = session('a'), b = session('b')
  say(a, merge)
  recordMergedPr({ prUrl: PR, at: NOW })
  moveItems('t-a', 't-b')
  expect(lives(b)).toEqual(['merged'])
  say(b, { key: 'PR #42', on: 'me', text: 'Another task' })
  applySessionItems(b, null, [merge])
  expect(sessionItemsOf(b)[0]!.on).toEqual({ kind: 'me' })
})

test('Done on several asks ends all or none, in one write for each thread', () => {
  const a = session('a'), b = session('b')
  say(a, question, { key: 'Form', on: 'you', ask: 'do' }, merge); say(b, question)
  const t = (info: SessionInfo, n: number, expectedRev = 1) => ({ askId: ask(info, n).askId, expectedRev })
  for (const [bad, why] of [[t(b, 0, 9), 'stale_rev'], [t(a, 2), 'not_dismissible'], [{ askId: 'a-none', expectedRev: 1 }, 'not_found']] as const)
    expect(dismissItems([t(a, 0), bad], NOW)).toEqual({ failed: [{ askId: bad.askId, why }] })
  expect([lives(a), lives(b), ended]).toEqual([['open', 'open', 'open'], ['open'], []])
  expect([dismissItems([t(a, 0), t(a, 1), t(b, 0)], NOW), dismissItems([t(a, 0, 7)], NOW)]).toEqual(['ok', 'ok'])
  expect([lives(a), lives(b), ended]).toEqual([['dismissed', 'dismissed', 'open'], ['dismissed'], [['Wire', 'Form'], ['Wire']]])
})

test('two spellings of one PR are one merge under way: a read of either waits for it', async () => {
  const kid = session('kid')
  say(kid, merge)
  let go!: () => void
  const held = new Promise<void>(r => { go = r }), gql = webDeps().gql!
  const merging = tap({ askId: ask(kid).askId }, webDeps({ gql: async (q, v) => { if (q.startsWith('mutation')) await held; return gql(q, v) } }))
  const read = prState('https://github.com/O/R/pull/42/files', gql)
  await settle()
  go()
  expect([await merging, (await read)[0]]).toMatchObject([undefined, { state: 'MERGED' }])
})

test('a PR merged elsewhere after a later push is seen at the head that merged, not the one on the card', async () => {
  const kid = session('kid')
  say(kid, merge)
  pr = { ...pr, state: 'closed', merged: true }
  await mergeAct('t-kid', { kind: 'merge', need: '', askId: ask(kid).askId, sha: 'old', base: 'main', url: PR, failed: false, open: 0 }, webDeps())
  expect(observed.map(o => o.sha)).toEqual(['aaa'])
})
