// What closes an ask by itself, and who is told that a PR ended: the thread that asked, once, whichever of the poll and Home saw it first.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test'
import { bindItemClosers, notifyPrEndedOnce, _unbindItemClosersForTesting } from '../../app/item-closers.js'
import { markOperatorDismissed, markOperatorWrote, operatorReplied } from '../../infra/home-status.js'
import { actRequest } from '../../app/web-act.js'
import { mergeAct, prState, type MergeDeps } from '../../app/web-merge.js'
import { isMergedPr, listRecentMergedPrs, recordMergedPr, _resetMergedPrsForTesting } from '../../connectors/github/merged-prs.js'
import { forgetPrClosed, tellPrEndedOnce } from '../../connectors/github/pr-end.js'
import { autoWatch, ensureMergeCloseWatch, listWatches, prWatchDeps, retargetWatches, unwatchPr, watchPr, _loadForTesting, _pollAllForTesting, _setPortsForTesting, _setWatchForTesting, type WatchEntry } from '../../connectors/github/pr-watch.js'
import { emit, on, type EventMap } from '../../infra/event-bus.js'
import * as idempotency from '../../infra/idempotency.js'
import { clearIdempotency, listIdempotencyEntries } from '../../infra/idempotency.js'
import { applySessionItems, dismissItems, moveItems, stampMergeSha } from '../../sessions/items.js'
import { transport } from '../../sessions/bridge-transport.js'
import { registry, sessionItemsOf, threadRegistry, type SessionInfo, type ThreadMetadata } from '../../sessions/registry.js'
import { removeSpecialist, setSpecialist } from '../../sessions/specialists.js'
import { isPushedSince } from '../../shared/items.js'
import { deliverToTarget, type DeliverOutcome } from '../../app/targets.js'
import { bindSlackDelivery, deliverForSlack } from '../../connectors/slack/runtime.js'
import * as targets from '../../app/targets.js'
import './arm-gate.js'
import { STATE_DIR } from '../../infra/config.js'
import { rmSync, writeFileSync } from 'fs'
import { join } from 'path'

bindSlackDelivery(targets)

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
  say: async thread => { told.push(thread); return true },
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
  bindItemClosers({ deliver, readHead: () => new Promise((resolve, reject) => heads.push({ resolve: (sha, at = NOW) => resolve({ sha, at, title: 'Fix', state: pr.merged ? 'MERGED' : pr.state === 'closed' ? 'CLOSED' : 'OPEN' }), fail: () => reject(new Error('down')) })) })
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

// Guards: one poll trying twice, by the ask it closed and then by the watch, or ending the watch though nobody was told.
test('a notice that did not land is tried once in a poll, and told by the watch at the next', async () => {
  for (const merged of [false, true]) {
    clear(); told = []
    const s = session('kid')
    say(s, merge)
    pr = { ...pr, state: 'closed', merged }
    refuse = 1
    await _pollAllForTesting()
    expect([told, refuse, listWatches().length, lives(s)]).toEqual([[], 0, 1, [merged ? 'merged' : 'pr_closed']])
    await _pollAllForTesting()
    expect([told, listWatches()]).toEqual([['t-kid'], []])
  }
})

test('a specialist is told once, though its watch names it and its ask names its thread', async () => {
  setSpecialist('ops', { threadId: 't-kid' } as never)
  try {
    say(session('kid'), merge)
    pr = { ...pr, state: 'closed', merged: true }
    expect(listWatches().map(w => w.to)).toEqual(['ops'])
    await _pollAllForTesting()
    expect([told, listWatches()]).toEqual([['t-kid'], []])
    expect(await notifyPrEndedOnce({ prUrl: 'https://github.com/O/R/pull/42/files', how: 'merged', to: 't-kid' })).toBe(false)
  } finally { removeSpecialist('ops') }
})

test('a PR closed, opened again and closed again is told both times', async () => {
  const s = session('kid')
  for (let n = 1; n <= 2; n++) {
    pr = { ...pr, state: 'open' }
    say(s, merge)
    await _pollAllForTesting()
    pr = { ...pr, state: 'closed' }
    refuse = 1
    await _pollAllForTesting()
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
  expect(listWatches().map(w => [w.to, w.wakeOn, w.prUrl])).toEqual([['t-kid', ['close'], spelled]])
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
  const merging = tap({ askId: ask(kid).askId }, webDeps({ say: () => new Promise<boolean>((_, reject) => { fail = () => reject(new Error('gone')) }) }))
  while (!fail) await settle()
  const poll = _pollAllForTesting()
  await settle()
  expect(told).toEqual([])
  fail()
  expect(await merging).toBeUndefined()
  await poll
  expect(listWatches()).toEqual([])   // the poll's watch followed hydra's own notice too, not only Home's that failed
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
  markOperatorDismissed(host, NOW); markOperatorWrote(host, NOW)
  expect([replied, lives(host)]).toEqual([[], ['open', 'open', 'open', 'open']])
  operatorReplied(host, NOW, 'm1')   // held: it lands after 'Later' was asked
  expect(replied).toEqual([{ sessionId: 's-host', threadId: 't-host', messageId: 'm1', at: NOW }])
  expect([lives(host), lives(guest)]).toEqual([['answered', 'open', 'open', 'open'], ['open']])
  operatorReplied(guest, NOW)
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

// Guards: a PR told closed, reopened and watched again, then closed before any poll saw it open, ending its watch untold.
test('a watch that starts on a reopened PR hears its next close', async () => {
  const s = session('kid')
  for (let n = 1; n <= 2; n++) {
    pr = { ...pr, state: 'open' }
    await watchPr(PR, s.sessionId, s.threadId)
    pr = { ...pr, state: 'closed' }
    await _pollAllForTesting()
    expect([told.length, listWatches()]).toEqual([n, []])
  }
})

// Guards: watch_pr after a merge ask answering "already watching" and leaving a watch that hears no review.
test('watch_pr widens the watch a merge ask made to the default one, from the newest comment on; one chosen close-only stays', async () => {
  const s = session('kid'), pm = session('pm'), api = prWatchDeps.api
  prWatchDeps.api = async e => e.includes('/comments?') ? [{ id: 9, created_at: '', updated_at: '' }] : api(e)
  say(s, merge)
  expect(await watchPr(PR, s.sessionId, s.threadId)).toContain('already watching')
  expect(listWatches()).toMatchObject([{ lastReviewCommentId: 9, lastIssueCommentId: 9 }])
  expect(listWatches().map(w => [w.wakeOn, w.auto])).toEqual([[undefined, undefined]])
  await watchPr(PR, pm.sessionId, pm.threadId, { wakeOn: ['close'] })
  await watchPr(PR, pm.sessionId, pm.threadId)
  expect(listWatches().find(w => w.to === 't-pm')!.wakeOn).toEqual(['close'])
})

// Guards: a merge ask left open for ever, its asker never told, because its session stopped watching the PR.
test('an open merge ask is polled for with no watch on its PR', async () => {
  const s = session('kid')
  say(s, merge)
  unwatchPr(PR)
  pr = { ...pr, head: { sha: 'bbb' } }
  await _pollAllForTesting()
  expect(ask(s)).toMatchObject({ headSha: 'bbb' })
  pr = { ...pr, state: 'closed', merged: true }
  await _pollAllForTesting()
  expect([told, lives(s)]).toEqual([['t-kid'], ['merged']])
  observed = []
  await _pollAllForTesting()
  expect(observed).toEqual([])
})

// Guards: an ask for a PR its session was told is closed ending with no word.
test('asked again while the PR is still closed, the ask ends at once and its session is told again', async () => {
  const s = session('kid')
  pr = { ...pr, state: 'closed' }
  for (let n = 1; n <= 2; n++) {
    say(s, merge)
    heads.at(-1)!.resolve('aaa')
    await settle()
    expect([told.length, lives(s)]).toEqual([n, ['pr_closed']])
  }
})

// Guards: one failed read of the head leaving "(pushed since)" off for the life of the ask.
test('an ask whose own read of the head failed covers the one the next poll sees', async () => {
  const s = session('kid')
  say(s, merge)
  heads[0]!.fail()
  await settle()
  await _pollAllForTesting()
  expect(ask(s)).toMatchObject({ askedSha: 'aaa', headSha: 'aaa' })
  setSystemTime(NOW + 10)
  pr = { ...pr, head: { sha: 'bbb' } }
  await _pollAllForTesting()
  expect([ask(s), isPushedSince(sessionItemsOf(s)[0]!)]).toMatchObject([{ askedSha: 'aaa', headSha: 'bbb' }, true])
})

// Guards: the end of a guest's ask told to its host's session, or the host's own telling standing for the guest's.
test('a guest is told of its own ask, and its host only of the host\'s, from the poll and from Home', async () => {
  const host = session('host'), guest = session('critic', { sessionType: 'thread_guest', threadId: 't-host' })
  say(guest, merge)
  expect(listWatches()).toEqual([])
  await tap({ askId: ask(guest).askId })
  expect([told, lives(guest)]).toEqual([['s-critic'], ['merged']])
  clear(); told = []
  for (const s of [host, guest]) registry.set(s.sessionId, s)
  threadRegistry.threads.set('t-host', { threadId: 't-host', sessionHistory: [] } as unknown as ThreadMetadata); registry.setThread('t-host', 's-host')
  delete guest.guestItems
  say(host, merge); say(guest, merge)
  pr = { ...pr, state: 'closed', merged: false }
  await _pollAllForTesting()
  expect(told.sort()).toEqual(['s-critic', 't-host'])
})

// Guards: a guest's merge from Home ending, untold, the watch of a thread above its host.
test('a guest\'s merge from Home leaves the watches above its host, which hear of it', async () => {
  const pm = session('pm')
  session('host', { parentId: 's-pm' })
  const guest = session('critic', { sessionType: 'thread_guest', threadId: 't-host' })
  say(guest, merge)
  ensureMergeCloseWatch(PR, pm.sessionId, pm.threadId)
  await tap({ askId: ask(guest).askId })
  expect([told, listWatches().map(w => w.to)]).toEqual([['s-critic'], ['t-pm']])
  await _pollAllForTesting()
  expect([told, listWatches()]).toEqual([['s-critic', 't-pm'], []])
})

// Guards: a full disk, once the tap was answered, leaving no word that who was told was not saved.
test('a record of who was told that cannot be saved is logged, though the tap was answered', async () => {
  const s = session('kid')
  say(s, merge)
  let take!: (took: boolean) => void
  const wait = spyOn(globalThis, 'setTimeout').mockImplementation(((done: () => void) => { queueMicrotask(done) }) as never)
  try { expect(await tap({ askId: ask(s).askId }, webDeps({ say: () => new Promise(r => { take = r }) }))).toBeUndefined() } finally { wait.mockRestore() }
  const save = spyOn(idempotency, 'registerIdempotency').mockImplementation(() => { throw new Error('ENOSPC') })
  const log = spyOn(process.stderr, 'write').mockReturnValue(true)
  try {
    take(false)
    await settle(); await settle()
    expect(log.mock.calls.filter(([l]) => String(l).includes('was not saved: ENOSPC'))).toHaveLength(1)
  } finally { log.mockRestore(); save.mockRestore() }
})

// Guards: the daemon's own delivery reading a guest's session id as a thread, which nothing is in.
test('hydra\'s own notice reaches a guest by its session', async () => {
  const got: string[] = []
  session('critic', { sessionType: 'thread_guest', threadId: 't-host', adapter: { liveness: () => 'alive', isConnected: () => true, deliver: async (s: SessionInfo) => { got.push(s.sessionId); return { status: 'accepted', via: 'bridge-socket' } } } as never })
  expect(await deliverToTarget({ to: 's-critic' }, 'x', { initiator: 'test' })).toMatchObject({ ok: false })
  _unbindItemClosersForTesting()
  expect(await notifyPrEndedOnce({ prUrl: PR, how: 'merged', to: 's-critic' })).toBe(true)
  expect(got).toEqual(['s-critic'])
})

// Guards: a merge from Home recorded as told when its message was posted and no session took it, or hydra's failed notice sent twice at once.
test('when the asker\'s session did not take what Home said, hydra tells it, or its watch does later', async () => {
  const s = session('kid')
  say(s, merge)
  refuse = 1   // one try, shared by what closed the ask and Home; a second would land
  expect(await tap({ askId: ask(s).askId }, webDeps({ say: async () => false }))).toBe('Merged, but the session was not told: it did not take the message')
  expect(told).toEqual([])
  await _pollAllForTesting()
  expect([told, listWatches()]).toEqual([['t-kid'], []])
})

// Guards: an asker that had stopped watching its PR never told, when the one notice did not land.
test('a notice that did not land is tried again at the next poll, though its session had stopped watching', async () => {
  const s = session('kid')
  say(s, merge)
  unwatchPr(PR)
  pr = { ...pr, state: 'closed', merged: true }
  refuse = 1
  await _pollAllForTesting()
  await settle()
  expect([told, lives(s)]).toEqual([[], ['merged']])
  await _pollAllForTesting()
  expect([told, listWatches()]).toEqual([['t-kid'], []])
})

// Guards: an answer from GitHub that comes late undoing what was seen since: a close told twice, or an ask made after the PR reopened closed.
test('a late answer about a PR undoes nothing newer', async () => {
  const s = session('kid')
  say(s, merge)
  setSystemTime(NOW + 10)
  emit('pr:observed', { prUrl: PR, state: 'CLOSED', at: NOW + 10 })
  await settle()
  emit('pr:observed', { prUrl: PR, state: 'OPEN', at: NOW + 5 })
  expect(await notifyPrEndedOnce({ prUrl: PR, how: 'closed', to: 't-kid' })).toBe(false)
  setSystemTime(NOW + 20)
  say(s, merge)
  emit('pr:observed', { prUrl: PR, state: 'CLOSED', at: NOW + 15 })
  expect(lives(s)).toEqual(['open'])
})

// Guards: a close still being told when the PR opens again recorded afterwards, which silences the next close.
test('a PR reopened while its close is being told has its next close told too', async () => {
  session('kid')
  let land!: () => void
  const end = { prUrl: PR, how: 'closed', to: 't-kid' } as const
  const first = tellPrEndedOnce(end, () => new Promise(r => { land = () => r(true) }))
  emit('pr:observed', { prUrl: PR, state: 'OPEN', at: NOW + 1 })
  land()
  expect([await first, await notifyPrEndedOnce({ ...end, at: NOW + 2 })]).toEqual(['told', true])
})

// Guards: a tap on Merge, and every read of that PR's state, held for minutes behind another message's download.
test('a tap on Merge answers though the session has not taken the message yet, and the telling goes on', async () => {
  const s = session('kid')
  say(s, merge)
  let take!: (took: boolean) => void
  const wait = spyOn(globalThis, 'setTimeout').mockImplementation(((done: () => void) => { queueMicrotask(done) }) as never)
  try { expect(await tap({ askId: ask(s).askId }, webDeps({ say: () => new Promise(r => { take = r }) }))).toBeUndefined() } finally { wait.mockRestore() }
  expect((await prState(PR, webDeps().gql))[0]).toMatchObject({ state: 'MERGED' })
  expect(told).toEqual([])
  take(false)
  await settle()
  expect(told).toEqual(['t-kid'])
})

// Guards: the told record kept for less than the week a PR's other watchers and asks can take to see its end.
test('who was told is remembered for 7 days', async () => {
  const end = { prUrl: PR, how: 'merged', to: 't-kid' } as const, day = 24 * 60 * 60_000
  expect(await notifyPrEndedOnce(end)).toBe(true)
  setSystemTime(NOW + 7 * day - 1)
  expect(await notifyPrEndedOnce(end)).toBe(false)
  setSystemTime(NOW + 7 * day + 1)
  expect(await notifyPrEndedOnce(end)).toBe(true)
})

// Guards: two spellings of a PR on disk loading as two watches, or a watch losing the address as it was written.
test('watches saved under two spellings of one PR load as one, its address as written', () => {
  const file = join(STATE_DIR, 'pr-watches.json'), cased = 'https://github.com/Org/MyRepo/pull/42'
  const saved = (prUrl: string) => ({ prUrl, owner: 'Org', repo: 'MyRepo', prNumber: 42, to: 't-kid', threadId: 't-kid', createdAt: 1 })
  writeFileSync(file, JSON.stringify([saved(cased.toLowerCase()), saved(cased)]))
  try { _loadForTesting() } finally { rmSync(file) }
  expect(listWatches().map(w => w.prUrl)).toEqual([cased])
  unwatchPr(cased.toLowerCase())
  expect(listWatches()).toEqual([])
})

// Guards: a Slack message the session only overheard closing its questions, or one to it counting from when it landed.
test('what the operator writes in Slack answers only when it was to the session, and what it had asked by then', async () => {
  const s = session('kid', { threadId: '1234567890', adapter: { liveness: () => 'alive', isConnected: () => true, deliver: async () => ({ status: 'accepted', via: 'bridge-socket' }) } as never })
  say(s, question)
  setSystemTime(NOW + 10)
  say(s, { ...question, key: 'Later' })
  expect(await deliverForSlack({ to: '1234567890' }, 'to a colleague', 'k1', true)).toMatchObject({ ok: true })
  expect([lives(s), s.lastOperatorMessageAt]).toEqual([['open', 'open'], NOW + 10])
  await deliverForSlack({ to: '1234567890' }, 'to the app', 'k2', true, NOW + 5)
  expect(lives(s)).toEqual(['answered', 'open'])
})

// Guards: every PR's polling stopped for as long as one merged PR's message from Home takes to land.
test('a poll does not keep the other PRs waiting for an end being told from Home, and its watch ends once it is', async () => {
  const s = session('kid'), peer = session('peer'), api = prWatchDeps.api, polled: string[] = []
  say(s, merge)
  await watchPr('https://github.com/o/r/pull/43', peer.sessionId, peer.threadId, { wakeOn: ['close'] })
  prWatchDeps.api = async e => { polled.push(e); return api(e) }
  let take!: (took: boolean) => void
  const merging = tap({ askId: ask(s).askId }, webDeps({ say: () => new Promise(r => { take = r }) }))
  while (!take) await settle()
  const poll = _pollAllForTesting()
  await settle(); await settle()
  expect([polled.some(e => e.endsWith('pulls/43')), told, listWatches().some(w => w.to === 't-kid')]).toEqual([true, [], true])
  take(true)
  await merging
  await poll
  expect([told, listWatches().map(w => w.to)]).toEqual([[], ['t-peer']])
})

// Guards: the same stall when the poll itself is the first to see the PR end, and the notice it starts is slow.
test('a poll that tells of a PR\'s end does not keep the next PR waiting for it', async () => {
  const s = session('kid'), peer = session('peer'), api = prWatchDeps.api, polled: string[] = []
  say(s, merge)
  await watchPr('https://github.com/o/r/pull/43', peer.sessionId, peer.threadId, { wakeOn: ['close'] })
  prWatchDeps.api = async e => { polled.push(e); return api(e) }
  let land!: () => void
  const slow = async ({ to }: { to: string }): Promise<DeliverOutcome> => { await new Promise<void>(r => { land = r }); return deliver({ to }) }
  _unbindItemClosersForTesting()
  bindItemClosers({ deliver: slow, readHead: () => new Promise(() => {}) })
  pr = { ...pr, state: 'closed', merged: true }
  const poll = _pollAllForTesting()
  await settle(); await settle()
  expect([polled.some(e => e.endsWith('pulls/43')), told]).toEqual([true, []])
  land()
  await poll
  expect([told, listWatches().map(w => w.to)]).toEqual([['t-kid'], ['t-peer']])
})

// Guards: a notice refused for good sent again by every poll that came while it was under way, or sent to a session that unwatched meanwhile.
test('however many polls see a PR ended while its watch is being told, it is told by one, and not once unwatched', async () => {
  const s = session('kid')
  let refused!: () => void, tries = 0
  _setPortsForTesting({ onWatchRemoved: () => {}, deliver: async () => { tries++; await new Promise<void>(r => { refused = r }); return { ok: false, failure: { kind: 'gone', reason: 'ended' } } } })
  await watchPr(PR, s.sessionId, s.threadId, { wakeOn: ['close'] })
  pr = { ...pr, state: 'closed', merged: true }
  const polls = [_pollAllForTesting()]; await settle(); await settle()
  polls.push(_pollAllForTesting()); await settle(); await settle()
  refused(); await settle(); await settle()
  expect([tries, listWatches()]).toEqual([1, []])
  await Promise.all(polls)
  pr = { ...pr, state: 'open', merged: false }
  await watchPr(PR, s.sessionId, s.threadId, { wakeOn: ['close'] })
  let fail!: () => void
  const home = tellPrEndedOnce({ prUrl: PR, how: 'merged', to: 't-kid' }, () => new Promise(r => { fail = () => r(false) }))
  pr = { ...pr, state: 'closed', merged: true }
  const poll = _pollAllForTesting(); await settle(); await settle()
  unwatchPr(PR)
  fail(); await home; await poll
  expect(tries).toBe(1)
})

// Guards: a slow notice of a close ending the watch of a PR opened again meanwhile, so its session never hears that it merged.
test('a PR opened again, or merged, while its close is being told keeps its watch, which hears the merge', async () => {
  for (const between of ['open', 'merged']) {
    clear(); told = []
    const s = session('kid')
    let land!: () => void
    _setPortsForTesting({ onWatchRemoved: () => {}, deliver: async t => { await new Promise<void>(r => { land = r }); return deliver(t) } })
    pr = { ...pr, state: 'open', merged: false }
    await watchPr(PR, s.sessionId, s.threadId, { wakeOn: ['close'] })
    setSystemTime(Date.now() + 10)
    pr = { ...pr, state: 'closed' }
    const polls = [_pollAllForTesting()]; await settle(); await settle()
    setSystemTime(Date.now() + 10)
    pr = between === 'open' ? { ...pr, state: 'open' } : { ...pr, merged: true }
    polls.push(_pollAllForTesting()); await settle(); await settle()
    land(); await Promise.all(polls)
    expect([between, told.length, listWatches().length]).toEqual([between, 1, 1])
    pr = { ...pr, state: 'closed', merged: true }
    const last = _pollAllForTesting(); await settle(); await settle()
    land(); await last
    expect([between, told.length, listWatches().length]).toEqual([between, 2, 0])
  }
})

// Guards: an old close, told after GitHub was asked again and said open, recorded as newer than that: the next close is then told to nobody.
test('a close told late does not stand for the next one, whether the OPEN answer comes before it lands or after', async () => {
  for (const landsFirst of [true, false]) {
    clear(); told = []; setSystemTime(NOW)
    const s = session('kid'), end = { prUrl: PR, how: 'closed', to: s.threadId } as const
    say(s, merge)
    let land!: () => void
    _unbindItemClosersForTesting()
    bindItemClosers({ deliver: async t => { await new Promise<void>(r => { land = r }); return deliver(t) }, readHead: () => new Promise(() => {}) })
    setSystemTime(NOW + 15)
    emit('pr:observed', { prUrl: PR, state: 'CLOSED', at: NOW + 10 })
    const lands = async () => { land(); await settle() }
    if (landsFirst) await lands()
    emit('pr:observed', { prUrl: PR, state: 'OPEN', at: NOW + 12 })
    if (!landsFirst) await lands()
    const next = notifyPrEndedOnce({ ...end, at: NOW + 30 })
    await settle(); land()
    expect([landsFirst, await next, told.length]).toEqual([landsFirst, true, 2])
  }
})

// Guards: the same, by a watch: its next close ends it with no word.
test('a watch told late of a close hears the next one, when the PR was seen open since GitHub was asked', async () => {
  const s = session('kid'), api = prWatchDeps.api
  let land!: () => void
  _setPortsForTesting({ onWatchRemoved: () => {}, deliver: async t => { await new Promise<void>(r => { land = r }); return deliver(t) } })
  await watchPr(PR, s.sessionId, s.threadId, { wakeOn: ['close'] })
  pr = { ...pr, state: 'closed' }
  setSystemTime(NOW + 10)
  prWatchDeps.api = async e => { setSystemTime(NOW + 15); return api(e) }
  const first = _pollAllForTesting(); await settle(); await settle()
  emit('pr:observed', { prUrl: PR, state: 'OPEN', at: NOW + 12 })
  land(); await first
  expect([told.length, listWatches().length]).toEqual([1, 1])
  setSystemTime(NOW + 30)
  const next = _pollAllForTesting(); await settle(); await settle()
  land(); await next
  expect([told.length, listWatches().length]).toEqual([2, 0])
})

// Guards: a close that waited behind another telling told, and recorded, after the PR was opened again.
test('a close that waited its turn is not told once the PR has been seen open since', async () => {
  session('kid')
  let fail!: () => void
  const end = { prUrl: PR, how: 'closed', to: 't-kid' } as const
  const first = tellPrEndedOnce(end, () => new Promise(r => { fail = () => r(false) }), NOW)
  const waiting = notifyPrEndedOnce({ ...end, at: NOW + 1 })
  emit('pr:observed', { prUrl: PR, state: 'OPEN', at: NOW + 2 })
  fail()
  expect([await first, await waiting, told]).toEqual(['retry', false, []])
  expect(await notifyPrEndedOnce({ ...end, at: NOW + 3 })).toBe(true)
})

// Guards: a watch on an open PR ended, and its session told, by an answer from before the PR was opened again.
test('a poll answered late with CLOSED ends no watch of a PR opened since', async () => {
  const s = session('kid'), api = prWatchDeps.api
  await watchPr(PR, s.sessionId, s.threadId, { wakeOn: ['close'] })
  prWatchDeps.api = async e => { setSystemTime(NOW + 10); emit('pr:observed', { prUrl: PR, state: 'OPEN', at: NOW + 10 }); return { ...(await api(e) as object), state: 'closed' } }
  await _pollAllForTesting()
  expect([told, listWatches().length, observed.length]).toEqual([[], 1, 1])
})

// Guards: an asker that had stopped watching, and whose session has ended, never told when the one notice did not land.
test('a notice that did not land is tried again though its asker had stopped watching and its session has ended', async () => {
  const s = session('kid')
  say(s, merge)
  unwatchPr(PR)
  registry.delete(s.sessionId); registry.deleteThread(s.threadId)
  pr = { ...pr, state: 'closed', merged: true }
  refuse = 1
  await _pollAllForTesting()
  await settle()
  expect(told).toEqual([])
  await _pollAllForTesting()
  expect([told, listWatches()]).toEqual([['t-kid'], []])
})

// Guards: an ask on an open PR closed by an answer from before the PR was opened again. The head is the same before and after.
test('a CLOSED answer older than the last OPEN one closes no ask', async () => {
  const s = session('kid')
  say(s, merge)
  for (const [state, at] of [['OPEN', NOW + 1], ['OPEN', NOW + 20], ['CLOSED', NOW + 10]] as const) emit('pr:observed', { prUrl: PR, state, sha: 'aaa', at })
  await settle()
  expect([lives(s), told]).toEqual([['open'], []])
  emit('pr:observed', { prUrl: PR, state: 'CLOSED', sha: 'aaa', at: NOW + 30 })
  await settle()
  expect([lives(s), told]).toEqual([['pr_closed'], ['t-kid']])
})

// Guards: what one of two watches on a PR was asked to do lost at load, because the other spells the address another way.
test('two watches saved under two spellings load as one that does what both did', () => {
  const file = join(STATE_DIR, 'pr-watches.json'), cased = 'https://github.com/Org/MyRepo/pull/42'
  const saved = (prUrl: string, over: object) => ({ prUrl, owner: 'Org', repo: 'MyRepo', prNumber: 42, to: 't-kid', threadId: 't-kid', createdAt: 1, ...over })
  writeFileSync(file, JSON.stringify([saved(cased.toLowerCase(), { notifyGreen: true, wakeOn: ['green', 'close'], pinMessageId: 'p1' }), saved(cased, { wakeOn: ['feedback'] })]))
  try { _loadForTesting() } finally { rmSync(file) }
  expect(listWatches()).toMatchObject([{ prUrl: cased, notifyGreen: true, pinMessageId: 'p1' }])
  expect([...listWatches()[0]!.wakeOn!].sort()).toEqual(['close', 'feedback', 'green'])
})

// Guards: a Slack reply that lands while its session is relaunched closing nothing, because it names the launch that ended.
test('a reply from Slack delivered during a relaunch answers the new launch\'s questions', async () => {
  const thread = '1234567891'
  const s = session('kid', { threadId: thread, adapter: { liveness: () => 'alive', isConnected: () => true, deliver: async () => {
    registry.delete('s-kid')
    registry.set('s-new', { ...s, sessionId: 's-new' } as SessionInfo); registry.setThread(thread, 's-new')
    transport.moveQueue('s-kid', 's-new')
    return { status: 'accepted', via: 'bridge-socket' }
  } } as never })
  say(s, question)
  expect(await deliverForSlack({ to: thread }, 'yes', 'k3', true, NOW + 5)).toMatchObject({ ok: true, sessionId: 's-new' })
  expect([replied.map(r => r.sessionId), lives(s), registry.get('s-new')!.lastOperatorMessageAt]).toEqual([['s-new'], ['answered'], NOW])
})

// Guards: a thread told that a PR closed told again because another one asked for its merge while it was still closed.
test('asking for a closed PR\'s merge tells only the one that asked', async () => {
  const a = session('a'), ab = session('ab')
  pr = { ...pr, state: 'closed' }
  for (const s of [a, ab]) { say(s, merge); heads.at(-1)!.resolve('aaa'); await settle() }
  expect(told).toEqual(['t-a', 't-ab'])
  say(a, merge); heads.at(-1)!.resolve('aaa'); await settle()
  expect(told).toEqual(['t-a', 't-ab', 't-a'])
  expect(await notifyPrEndedOnce({ prUrl: PR, how: 'closed', to: 't-ab' })).toBe(false)
})

// Guards: every old review comment sent as new, when a merge was asked for while watch_pr was still reading the PR.
test('a watch a merge ask made while watch_pr read the PR starts at the newest comment too', async () => {
  const s = session('kid'), api = prWatchDeps.api
  prWatchDeps.api = async e => {
    if (e.endsWith('pulls/42')) ensureMergeCloseWatch(PR, s.sessionId, s.threadId)
    return e.includes('/comments?') ? [{ id: 9, created_at: '', updated_at: '' }] : api(e)
  }
  expect(await watchPr(PR, s.sessionId, s.threadId)).toContain('already watching')
  expect(listWatches()).toMatchObject([{ lastReviewCommentId: 9, lastIssueCommentId: 9 }])
  expect(listWatches()[0]!.wakeOn).toBeUndefined()
})

// Guards: a notice that may have landed, or never can, sent again by a later poll: a watch made for it, or the one there kept as owed.
test('a notice that no retry mends makes no watch, and ends the one that waited on it', async () => {
  for (const kind of ['uncertain-gone', 'gone'] as const) for (const watching of [false, true]) {
    clear()
    const s = session('kid'), tries: string[] = []
    const gone = (by: string) => async (): Promise<DeliverOutcome> => { tries.push(by); await settle(); return { ok: false, failure: { kind, reason: 'pane died', cause: 'pane died' } } }
    _unbindItemClosersForTesting()
    bindItemClosers({ deliver: gone('ask'), readHead: () => new Promise(() => {}) })
    _setPortsForTesting({ deliver: gone('watch'), onWatchRemoved: () => {} })
    pr = { ...pr, state: 'open', merged: false }
    say(s, merge)
    if (!watching) unwatchPr(PR)
    pr = { ...pr, state: 'closed', merged: true }
    await _pollAllForTesting()
    for (let n = 0; n < 3; n++) await settle()
    expect([kind, watching, tries, listWatches()]).toEqual([kind, watching, ['ask'], []])
    await _pollAllForTesting()
    expect(tries).toEqual(['ask'])
  }
})

// Guards: two watches that land in one thread each sending a notice that may have landed, or both dropped after one that is still owed.
test('a watch that waited on another watch\'s notice to the same thread ends with it only when no retry mends it', async () => {
  try {
    for (const [kind, left] of [['uncertain-gone', []], ['deferred', ['ops', 't-kid']]] as const) {
      clear(); removeSpecialist('ops')
      const s = session('kid')
      let tries = 0
      pr = { ...pr, state: 'open', merged: false }
      await watchPr(PR, s.sessionId, s.threadId, { wakeOn: ['close'] })
      setSpecialist('ops', { threadId: 't-kid' } as never)
      await watchPr(PR, s.sessionId, s.threadId, { wakeOn: ['close'] })
      expect(listWatches().map(w => w.to).sort()).toEqual(['ops', 't-kid'])
      _setPortsForTesting({ onWatchRemoved: () => {}, deliver: async () => { tries++; await settle(); return { ok: false, failure: { kind, reason: 'x', cause: 'x' } } } })
      pr = { ...pr, state: 'closed', merged: true }
      await _pollAllForTesting()
      expect([kind, tries, listWatches().map(w => w.to).sort()]).toEqual([kind, 1, [...left]])
    }
  } finally { removeSpecialist('ops') }
})

// Guards: what came of a telling misread by the one that waited: a crash or an out of date close taken as settled, a failure as told.
test('a telling that threw, or a close out of date, is still owed', async () => {
  session('kid')
  const end = { prUrl: PR, how: 'closed', to: 't-kid' } as const
  const first = tellPrEndedOnce(end, async () => { await settle(); throw new Error('ENOSPC') }).catch(() => 'threw')
  expect([await tellPrEndedOnce(end, async () => true, NOW, 'leave'), await first]).toEqual(['retry', 'threw'])
  emit('pr:observed', { prUrl: PR, state: 'OPEN', at: NOW + 1 })
  expect(await tellPrEndedOnce(end, async () => true, NOW)).toBe('retry')
})

// Guards: a close sharing another close's failure, or a merge taking the notice of a close for its own.
test('only a merge shares the notice under way, and only with a merge', async () => {
  session('kid')
  const end = { prUrl: PR, to: 't-kid' }
  refuse = 1
  expect(await Promise.all([notifyPrEndedOnce({ ...end, how: 'merged' }), notifyPrEndedOnce({ ...end, how: 'merged' })])).toEqual([false, false])
  refuse = 1
  expect(await Promise.all([notifyPrEndedOnce({ ...end, how: 'closed' }), notifyPrEndedOnce({ ...end, how: 'closed' })])).toEqual([false, true])
  clear(); session('kid')
  expect(await Promise.all([notifyPrEndedOnce({ ...end, how: 'closed' }), notifyPrEndedOnce({ ...end, how: 'merged' })])).toEqual([true, true])
  expect(told.length).toBe(3)
})

// Guards: a watch that waited on a notice of a close, asked about again since, ended though the next close is news to its session.
test('a close forgotten while another tells it is still owed to the one that waited', async () => {
  session('kid')
  let land!: () => void
  const end = { prUrl: PR, how: 'closed', to: 't-kid' } as const
  const first = tellPrEndedOnce(end, () => new Promise(r => { land = () => r(true) }))
  const waited = tellPrEndedOnce(end, async () => true, NOW, 'leave')
  forgetPrClosed(PR, NOW, 't-kid')
  land()
  expect([await first, await waited]).toEqual(['told', 'retry'])
})

// Guards: the operator told only that a guest "did not take the message", with the reason hydra had for it dropped.
test('a merge from Home whose guest could not be told says why', async () => {
  session('host')
  const guest = session('critic', { sessionType: 'thread_guest', threadId: 't-host' })
  say(guest, merge)
  refuse = 1
  expect(await tap({ askId: ask(guest).askId })).toBe('Merged, but the session was not told: busy')
})

// Guards: a watch heard by a poll as wanting reviews while it has read none, which sends every old one.
test('a watch widened to hear reviews has read the newest before it wants any', async () => {
  for (const raced of [false, true]) {
    clear()
    const s = session('kid'), api = prWatchDeps.api, wanted: unknown[] = []
    if (!raced) ensureMergeCloseWatch(PR, s.sessionId, s.threadId)
    prWatchDeps.api = async e => {
      if (raced && e.endsWith('pulls/42')) ensureMergeCloseWatch(PR, s.sessionId, s.threadId)
      if (e.includes('/comments?')) { await settle(); wanted.push(listWatches().map(w => w.wakeOn)) }
      return e.includes('/comments?') ? [{ id: 9, created_at: '', updated_at: '' }] : api(e)
    }
    await watchPr(PR, s.sessionId, s.threadId)
    expect(wanted.length).toBeGreaterThan(0)
    expect(wanted).toEqual(wanted.map(() => [['close']]))
    expect(listWatches()).toMatchObject([{ lastReviewCommentId: 9, lastIssueCommentId: 9 }])
    expect(listWatches()[0]!.wakeOn).toBeUndefined()
  }
})

// Guards: the same, for a watch made again while the first was being read for.
test('a watch ended and made again while it was being widened is read for too', async () => {
  const s = session('kid'), api = prWatchDeps.api
  ensureMergeCloseWatch(PR, s.sessionId, s.threadId)
  let again = true
  prWatchDeps.api = async e => {
    if (again) { again = false; unwatchPr(PR); ensureMergeCloseWatch(PR, s.sessionId, s.threadId) }
    return e.includes('/comments?') ? [{ id: 9, created_at: '', updated_at: '' }] : api(e)
  }
  await watchPr(PR, s.sessionId, s.threadId)
  expect(listWatches()).toMatchObject([{ lastReviewCommentId: 9, lastIssueCommentId: 9 }])
})

// Guards: comments the session has not been sent skipped, by reading the newest for a watch that has a place to go on from.
test('a watch asked for again goes on from where it, or the auto-watch it replaces, had read to', async () => {
  const s = session('kid'), board = session('board'), api = prWatchDeps.api
  let reads = 0
  prWatchDeps.api = async e => { if (e.includes('/comments?')) reads++; return e.includes('/comments?') ? [{ id: 9, created_at: '', updated_at: '' }] : api(e) }
  const at = { lastReviewCommentId: 0, lastIssueCommentId: 0, lastReviewId: 0 }
  const saved = (to: string, over: Partial<WatchEntry>) => _setWatchForTesting({ prUrl: PR, owner: 'o', repo: 'r', prNumber: 42, to, threadId: to, lastCheckedAt: '', ...at, lastHeadSha: '', lastCheckStatus: 'unknown', createdAt: 1, ...over })
  const marks = () => listWatches().map(w => [w.lastReviewCommentId, w.lastIssueCommentId, w.lastReviewId])
  // It hears reviews already, and the PR had none when it began.
  saved(s.threadId, {})
  await watchPr(PR, s.sessionId, s.threadId, { wakeOn: ['feedback', 'green'] })
  expect([marks(), reads]).toEqual([[[0, 0, 0]], 0])
  for (const read of ['lastReviewCommentId', 'lastIssueCommentId', 'lastReviewId'] as const) {
    unwatchPr(PR)
    saved(s.threadId, { wakeOn: ['close'], [read]: 5 })
    await watchPr(PR, s.sessionId, s.threadId, { wakeOn: ['feedback'] })
    expect([read, marks()]).toEqual([read, [Object.values({ ...at, [read]: 5 })]])
  }
  unwatchPr(PR)
  saved(board.threadId, { auto: true, lastReviewCommentId: 7 }); saved(s.threadId, { wakeOn: ['close'] })
  await watchPr(PR, s.sessionId, s.threadId, { wakeOn: ['feedback'] })
  expect([marks(), reads]).toEqual([[[7, 0, 0]], 0])
  // A link in a reply replaces a close-only watch: the PR is read for the new one alone.
  unwatchPr(PR)
  ensureMergeCloseWatch(PR, s.sessionId, s.threadId)
  autoWatch(s.sessionId, PR)
  while (listWatches()[0]!.wakeOn) await Bun.sleep(1)
  expect(reads).toBe(2)
})

// Guards: watch_pr never answering for a PR nobody has commented on, read for again and again.
test('widening the watch of a PR with no comments reads it once', async () => {
  const s = session('kid'), api = prWatchDeps.api
  let reads = 0
  ensureMergeCloseWatch(PR, s.sessionId, s.threadId)
  prWatchDeps.api = async e => { if (e.includes('/comments?') && ++reads > 2) throw new Error('read again'); return api(e) }
  await Promise.race([watchPr(PR, s.sessionId, s.threadId), (async () => { for (let n = 0; n < 50; n++) await settle() })()])
  expect([reads, listWatches()[0]!.wakeOn]).toEqual([2, undefined])
})

// Guards: a notice that may have landed sent again by a caller that waited on it, or a close dropped for good though asked about again since.
test('a dropped notice is left by every caller that waited on it, unless the close was forgotten meanwhile', async () => {
  session('kid')
  for (const forgotten of [false, true]) {
    told = []
    const end = { prUrl: PR, how: 'closed', to: 't-kid' } as const
    const first = tellPrEndedOnce(end, async () => { await settle(); return 'drop' }), waited = tellPrEndedOnce(end, async () => true, NOW, 'leave'), notice = notifyPrEndedOnce(end)
    if (forgotten) forgetPrClosed(PR, NOW, 't-kid')
    expect([forgotten, await first, await waited, await notice, told]).toEqual(forgotten ? [true, 'retry', 'retry', true, ['t-kid']] : [false, 'drop', 'drop', false, []])
  }
})

// Guards: a watch moved to another thread while its notice may have landed letting a second watch send it to the first thread again.
test('a watch moved while its notice failed for good is still owed, and the one that waited on it is not', async () => {
  const s = session('kid')
  const kin = session('new')
  let tries = 0
  try {
    await watchPr(PR, s.sessionId, s.threadId, { wakeOn: ['close'] })
    const moved = listWatches()[0]!
    setSpecialist('ops', { threadId: 't-kid' } as never)
    await watchPr(PR, s.sessionId, s.threadId, { wakeOn: ['close'] })
    _setPortsForTesting({ onWatchRemoved: () => {}, deliver: async () => { tries++; await settle(); removeSpecialist('ops'); retargetWatches(s, kin); setSpecialist('ops', { threadId: 't-kid' } as never); return { ok: false, failure: { kind: 'uncertain-gone', reason: 'x', cause: 'x' } } } })
    pr = { ...pr, state: 'closed', merged: true }
    await _pollAllForTesting()
    expect([tries, moved.to, listWatches().map(w => w.to)]).toEqual([1, 't-new', ['t-new']])
  } finally { removeSpecialist('ops') }
})

// Guards: a watch somebody asked for ended by another's, or comments not yet sent skipped by taking an auto-watch's place in the PR.
test('a watch that takes over an auto-watch leaves the ones asked for, and keeps its own place if it has one', async () => {
  const s = session('kid')
  const saved = (to: string, over: Partial<WatchEntry>) => _setWatchForTesting({ prUrl: PR, owner: 'o', repo: 'r', prNumber: 42, to, threadId: to, lastCheckedAt: '', lastReviewCommentId: 0, lastIssueCommentId: 0, lastReviewId: 0, lastHeadSha: '', lastCheckStatus: 'unknown', createdAt: 1, ...over })
  for (const [own, place] of [[{}, 0], [{ wakeOn: ['close'], lastReviewCommentId: 5 }, 5]] as [Partial<WatchEntry>, number][]) {
    unwatchPr(PR)
    saved(s.threadId, own); saved('t-board', { auto: true, lastReviewCommentId: 7 }); saved('t-pm', { lastReviewCommentId: 8 })
    await watchPr(PR, s.sessionId, s.threadId, { wakeOn: ['feedback', 'green'] })
    expect(listWatches().map(w => [w.to, w.lastReviewCommentId])).toEqual([['t-kid', place], ['t-pm', 8]])
  }
})

// Guards: a comment never sent, when a second call to widen the watch read the newest after the first had set its place.
test('two calls widening one watch at once leave it at the place the first one read', async () => {
  const s = session('kid'), api = prWatchDeps.api, slow: Array<() => void> = []
  ensureMergeCloseWatch(PR, s.sessionId, s.threadId)
  let calls = 0
  prWatchDeps.api = async e => {
    if (!e.includes('/comments?')) return api(e)
    if (++calls > 2) { await new Promise<void>(r => { slow.push(r) }); return [{ id: 12, created_at: '', updated_at: '' }] }
    return [{ id: 9, created_at: '', updated_at: '' }]
  }
  const first = watchPr(PR, s.sessionId, s.threadId), second = watchPr(PR, s.sessionId, s.threadId)
  await first
  for (const go of slow) go()
  await second
  expect([slow.length, listWatches()[0]!.lastReviewCommentId, listWatches()[0]!.lastIssueCommentId]).toEqual([2, 9, 9])
})
