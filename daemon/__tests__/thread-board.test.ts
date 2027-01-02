// What the surfaces other than the page read of a session that speaks by items, and that one with `progress` alone reads as before.
import { afterEach, beforeEach, expect, jest, setSystemTime, spyOn, test } from 'bun:test'
import { readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { isSessionComplete } from '../../app/auto-handoff.js'
import { __test as dash, homeHoldersFor } from '../../app/dashboard.js'
import { onThreadDeleted } from '../../app/destroy.js'
import { _closeFeedWindowsForTesting, _resetFeedsForTesting, bindFeeds } from '../../app/feeds.js'
import { __test as classic } from '../../app/home-classic.js'
import { _unbindItemClosersForTesting, bindItemClosers } from '../../app/item-closers.js'
import { _unbindProgressLogForTesting, bindProgressLog } from '../../app/progress-log.js'
import { setProgress } from '../../app/own-record.js'
import { asksNow, boardNow } from '../../app/thread-board.js'
import { moveKept, recordHome, unlinkRehomed } from '../../app/thread-kept.js'
import { effectiveTurnOf, itemsListed, lenderOf, lendersOf, liveNamesOf, turnOf } from '../../app/turn.js'
import { appendLog, DECISIONS_LOG } from '../../infra/decision-log.js'
import { decisionsFrom } from '../../app/web-decisions.js'
import { changesSince, fleetNow } from '../../app/web-fleet.js'
import { panelOf } from '../../app/web-panel.js'
import { quietRoute } from '../../app/web-quiet.js'
import { withInFlight } from '../../app/web-sessions.js'
import { EMPTY_CONFIG } from '../../config/load.js'
import { gateway, STATE_DIR } from '../../infra/config.js'
import { emit, on, _resetForTesting as resetBus } from '../../infra/event-bus.js'
import { operatorReplied } from '../../infra/home-status.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { _resetProgressLogForTesting } from '../../infra/progress-log.js'
import { transport } from '../../sessions/bridge-transport.js'
import { applySessionItems, closeItemsByPr, moveGuestItems, setMergedPrLookup, withdrawItems } from '../../sessions/items.js'
import { killsInProgress } from '../../sessions/kills.js'
import { countDelivery } from '../../sessions/message-tally.js'
import { registry, threadRegistry, type SessionInfo, type ThreadMetadata } from '../../sessions/registry.js'
import { discord } from '../../shared/gateways/discord.js'
import { saidAskId, saidItemId } from '../../shared/home-board.js'
import { MAX_OPEN_ITEMS } from '../../shared/items.js'
import type { ProgressEntry } from '../../shared/progress-log.js'
import { sanitizeStoredWaits } from '../../shared/waits.js'
import { fakeAdapter } from './test-harness.js'
import './arm-gate.js'

const NOW = Date.UTC(2026, 11, 25, 19)
const LOG = join(STATE_DIR, 'progress')
const PR = 'https://github.com/o/r/pull/42'
const question = { key: 'Wire', on: 'you', ask: 'answer', text: 'Resend it?' }
let has: ReturnType<typeof spyOn<typeof transport, 'has'>>

function clear(): void {
  for (const id of [...registry.sessions.keys()]) registry.delete(id)
  for (const id of [...registry.threadToSession.keys()]) registry.deleteThread(id)
  threadRegistry.threads.clear(); killsInProgress.clear()
  rmSync(LOG, { recursive: true, force: true }); _resetProgressLogForTesting()
}
function session(name: string, over: Partial<SessionInfo> = {}): SessionInfo {
  const info = { sessionId: `s-${name}`, tmuxName: name, threadId: `t-${name}`, threadUrl: `https://x.test/${name}`, topic: 'work', createdAt: NOW - 1000, lastActive: NOW, listening: false, engine: 'claude', sessionType: 'thread_owner', parentId: null, adapter: fakeAdapter({ liveness: (i: SessionInfo) => i.deadAt ? 'dead' : 'alive' }), ...over } as SessionInfo
  registry.set(info.sessionId, info)
  if (info.sessionType !== 'thread_guest') {
    registry.setThread(info.threadId, info.sessionId)
    threadRegistry.threads.set(info.threadId, { threadId: info.threadId, threadUrl: info.threadUrl, topic: 'work', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0, sessionHistory: [{ sessionId: info.sessionId, tmuxName: name, startedAt: NOW - 1000 }] } as unknown as ThreadMetadata)
  }
  return info
}
const say = (s: SessionInfo, now: string | null, ...items: unknown[]) => applySessionItems(s, now, items)
const board = (who?: string) => dash!.homeBoards(async (_s, waits) => ({ status: waits ? 'needs_you' : 'idle', actionable: false, oauthUrl: null }))('', true, 40, { modules: ['on_you', 'on_me', 'on_others', 'tree'] }, who)
const lines = (g: { needs?: { text: string; key?: string }[]; items?: { text: string; key?: string }[] } | null | undefined) => (g?.needs ?? g?.items ?? []).map(n => `${n.key}: ${n.text}`)
const logged = (): ProgressEntry[] => { try { return readFileSync(join(LOG, '2026-12-25.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) } catch { return [] } }

beforeEach(() => { setSystemTime(NOW); clear(); resetBus(); has = spyOn(transport, 'has').mockImplementation(id => !registry.get(id)?.deadAt); _setHydraConfigForTesting(EMPTY_CONFIG) })
afterEach(() => { has.mockRestore(); _unbindProgressLogForTesting(); _unbindItemClosersForTesting(); _resetFeedsForTesting(); resetBus(); clear(); _setHydraConfigForTesting(undefined); setSystemTime(); delete (discord as { drawsChats?: boolean }).drawsChats })

// Guards: a parent and its child saying one ask twice on Home, or the child's row adding a bare "needs you" for it; a guest's ask missing.
test('Home draws a followed child\'s ask once, on the parent\'s item, beside a guest\'s own and one sent with `progress`', async () => {
  const pm = session('pm'), kid = session('kid', { parentId: 's-pm' })
  session('old', { progress: { inFlight: 'x', next: 'y', needsYou: ['Pay it?'], at: NOW } })
  say(session('critic', { sessionType: 'thread_guest', threadId: 't-pm', parentId: 's-pm' }), null, { key: 'Key', on: 'you', ask: 'do', text: 'Paste it' })
  say(kid, 'coding', question, { key: 'PR', on: 'you', ask: 'merge', url: PR, text: 'Merge it' })
  say(pm, null, { key: 'wire', on: 'kid', text: 'the wire' }, { key: 'Bank', on: 'Ed', text: 'confirm' }, { key: 'Later', on: 'queued', text: 'docs' }, { key: 'Peer', on: 'old', text: 'review' })
  const b = await board()
  expect(lines(b.onYou).sort()).toEqual(['Key: Paste it', 'PR: Merge it', 'undefined: Pay it?', 'wire: Resend it?'])
  expect(b.onYou!.needs.find(n => n.key === 'wire')).toMatchObject({ session: { name: 'pm' }, chip: { name: 'kid' } })
  expect(b.onYou!.needs.find(n => n.key === 'PR')!.moveUrl).toBe(PR)
  expect([lines(b.onOthers), lines(b.onMe), lines(b.notStarted)]).toEqual([['Bank: confirm'], ['Peer: review'], ['Later: docs']])
  const states = (ss: typeof b.sessions): Record<string, string> => Object.assign({}, ...ss.map(s => ({ [s.name]: s.status.state, ...states(s.children ?? []) })))
  expect(states(b.sessions)).toMatchObject({ kid: 'needs_you', critic: 'needs_you' })
  // With the other ask gone, the child's own row has no line: nothing stands in for the one drawn above.
  closeItemsByPr(PR, 'merged', NOW)
  expect(lines((await board('you')).onYou).sort()).toEqual(['Key: Paste it', 'undefined: Pay it?', 'wire: Resend it?'])
  expect(asksNow().map(a => a.text).sort()).toEqual(['Paste it', 'Pay it?', 'Resend it?'])
})

// Guards: a session's own board empty while its status says it needs the operator, because a parent not on that board follows the ask.
test('on a session\'s own board its ask is its own line, whoever follows it from outside', async () => {
  const pm = session('pm'), kid = session('kid', { parentId: 's-pm' })
  say(kid, null, question, { key: 'Docs', on: 'me', text: 'write' }); say(pm, null, { key: 'Wire', on: 'kid', text: 'the wire' })
  const own = await dash!.homeBoards(async (_s, waits) => ({ status: waits ? 'needs_you' : 'idle', actionable: false, oauthUrl: null }))('t-kid', false, 40, { modules: ['on_you', 'on_me'] })
  expect([lines(own.onYou), own.onYou!.needs[0]!.session?.name]).toEqual([['Wire: Resend it?'], undefined])
  expect((await board()).onYou!.needs.map(n => n.session!.name)).toEqual(['pm'])
})

// Guards: a keystroke in Discord's holder list, or the page's alerts, waiting on a tmux call for each session once any has an item.
test('the boards read from memory ask no session whether it runs', async () => {
  let asked = 0
  has.mockImplementation(() => false)
  const s = session('a', { adapter: fakeAdapter({ liveness: () => { asked++; return 'alive' } }) })
  say(s, null, question)
  expect([await homeHoldersFor('', true), asksNow().map(a => a.text), itemsListed(s, [], new Map()).items!.length, asked]).toEqual([['you'], ['Resend it?'], 1, 0])
})

// Guards: a board of one session's tree asking tmux about every session, for a guest it does not draw.
test('a guest outside a board\'s sessions has no session asked whether it runs', () => {
  session('a'); say(session('critic', { sessionType: 'thread_guest', threadId: 't-a' }), null, question)
  const asked: string[] = [], of = (who: string) => boardNow(id => id === who, s => { asked.push(s.tmuxName); return true }).onYou.length
  expect([of('s-a'), asked.length, of('s-critic'), asked.length]).toEqual([0, 0, 1, 2])
})

// Guards: an item following a child that still speaks by `progress` going blank, or losing the ask that child states.
test('an item follows a child that speaks by `progress` through its turn, and an ended child stays with a note', async () => {
  const pm = session('pm'), kid = session('kid', { parentId: 's-pm', progress: { inFlight: 'x', next: 'Approve the refund', needsYou: [], holder: 'you', at: NOW } })
  say(pm, null, { key: 'Refund', on: 'kid', text: 'the refund' })
  expect(lines((await board()).onYou)).toEqual(['Refund: Approve the refund'])
  // What it ended long ago does not make it speak by items.
  say(kid, null, question, { key: 'Wire', on: 'done' }); say(kid, null, { key: 'Wire', on: 'done' })
  expect(lines((await board()).onYou)).toContain('Refund: Approve the refund')
  kid.deadAt = NOW
  const held = (await board()).onMe!.items
  expect([lines({ items: held }), held[0]!.label]).toEqual([['Refund: the refund'], 'ended'])
})

// Guards: Done offered on a parent's item that says its stuck child's trouble, clearing the item while the child stays stuck.
test('an item that follows a child by `progress` is no ask of the parent\'s own', () => {
  session('pm', { progress: { inFlight: 'x', next: 'y', needsYou: [], holder: 'me', at: NOW, overview: { at: NOW, items: [{ key: 'K', move: 'fix', builder: 'kid', seen: NOW }] } } })
  session('kid', { parentId: 's-pm', progress: { inFlight: 'x', next: 'y', needsYou: [], holder: 'me', at: NOW } })
  expect(asksNow()).toEqual([])
})

// Guards: a parent's item asking its child's turn by an id no ask has, where the child's own overview or open card speaks for that turn.
test('an item asks its child\'s turn only where that turn is an ask', async () => {
  session('pm', { progress: { inFlight: 'x', next: 'y', needsYou: [], holder: 'me', at: NOW, overview: { at: NOW, items: [{ key: 'K', move: 'fix', builder: 'kid', seen: NOW }] } } })
  const kid = session('kid', { parentId: 's-pm', progress: { inFlight: 'x', next: 'Merge PR #7', needsYou: [], holder: 'you', at: NOW, overview: { at: NOW, items: [{ key: 'L', move: 'tests', holder: 'me', seen: NOW }] } } })
  const both = async () => [(await board()).onYou?.needs.map(n => n.askId) ?? [], asksNow().map(a => a.askId)]
  expect(await both()).toEqual([[], []])
  // Said after the overview, it is an ask again.
  kid.progress!.at = NOW + 1
  const turn = [saidAskId('s-kid', 'Merge PR #7')]
  expect(await both()).toEqual([turn, turn])
  // Its open card said again: the card is the ask.
  kid.progress!.act = { verb: 'decide', via: 'card' }
  expect(await both()).toEqual([turn, turn])
  _setHydraConfigForTesting({ ...EMPTY_CONFIG, decisions: { enabled: true } } as never)
  appendLog(STATE_DIR, { event: 'asked', kind: 'ask', id: 'card-1', session: 'kid', thread: 't-kid', messageId: 'm', question: 'Which?', options: ['x', 'y'], pick: 'a', at: new Date(NOW).toISOString() } as never)
  try { expect([await both(), lendersOf([kid], [], NOW)[0]!.turn]).toEqual([[['card-1'], ['card-1']], undefined]) } finally { rmSync(join(STATE_DIR, DECISIONS_LOG)) }
  // A guest's card is not its own, and at a dialog the turn is hydra's word: lent as ever.
  const lent = (by: string, status?: 'plan_mode') => lenderOf(kid, effectiveTurnOf(kid, status, NOW), new Map([['t-kid', [{ session: by } as never]]])).turn?.holder
  expect([lent('kid'), lent('guest'), lent('kid', 'plan_mode')]).toEqual([undefined, 'you', 'you'])
})

// Guards: a session told to ask again, as an item, what its open decision card asks.
test('the turn that says an open card again is not among what the switch to items ended', () => {
  const s = session('a')
  const switched = () => { s.progress = { inFlight: 'x', next: 'Pick a region', needsYou: [], holder: 'you', act: { verb: 'decide', via: 'card' }, at: NOW }; return setProgress('s-a', { now: null, items: [] }) }
  expect(switched()).toContain('"Pick a region". Send again')
  _setHydraConfigForTesting({ ...EMPTY_CONFIG, decisions: { enabled: true } } as never)
  appendLog(STATE_DIR, { event: 'asked', kind: 'ask', id: 'card-1', session: 'a', thread: 't-a', messageId: 'm', question: 'Which region?', options: ['x', 'y'], pick: 'a', at: new Date(NOW).toISOString() } as never)
  try { expect(switched()).toBe('set, nothing posted') } finally { rmSync(join(STATE_DIR, DECISIONS_LOG)) }
})

// Guards: an ask gone from Home because its session crashed, or because the parent whose item shows it did.
test('an ask outlives its session and the parent that follows it, on Home', async () => {
  const pm = session('pm'), kid = session('kid', { parentId: 's-pm' })
  say(kid, null, question); say(pm, null, { key: 'Wire', on: 'kid', text: 'the wire' })
  pm.deadAt = NOW
  expect(lines((await board()).onYou)).toEqual(['Wire: Resend it?'])
  kid.deadAt = NOW
  expect(lines((await board()).onYou)).toEqual(['Wire: Resend it?'])
  for (const t of ['t-pm', 't-kid']) threadRegistry.get(t)!.sessionHistory[0]!.endedAt = NOW
  expect(asksNow().map(a => a.text)).toEqual(['Resend it?'])
})

// Guards: an unrelated session's item taking a grandchild's ask from the session at the top, because the parent between them ended.
test('authority goes through a parent that ended and left nothing', async () => {
  const top = session('top'), kid = session('kid', { parentId: 's-mid' }), peer = session('peer')
  threadRegistry.threads.set('t-mid', { threadId: 't-mid', sessionHistory: [{ sessionId: 's-mid', tmuxName: 'mid', parentId: 's-top', startedAt: 1, endedAt: 2 }] } as unknown as ThreadMetadata)
  say(kid, null, question); say(top, null, { key: 'Wire', on: 'kid' }); say(peer, null, { key: 'Wire', on: 'me' })
  Object.assign(threadRegistry.get('t-peer')!.items![0]!, { on: { kind: 'session', threadId: 't-kid', name: 'kid' }, createdAt: 1 })
  expect((await board()).onYou!.needs.map(n => n.session!.name)).toEqual(['top'])
})

// Guards: a session that carries an old `progress` beside its items losing what that one asks.
test('a `progress` beside items keeps its asks, and the item wins a key both have', async () => {
  const s = session('a', { progress: { inFlight: 'old', next: 'n', needsYou: ['Pay it?'], at: NOW, overview: { at: NOW - 1, items: [{ key: 'WIRE', move: 'stale', holder: 'you', seen: 1 }, { key: 'Tax', move: 'file', holder: 'you', seen: 1 }] } } })
  say(s, 'new', question)
  expect(lines((await board()).onYou).sort()).toEqual(['Tax: file', 'Wire: Resend it?', 'undefined: Pay it?'])
  delete s.progress!.overview
  expect(lines((await board()).onYou).sort()).toEqual(['Wire: Resend it?', 'undefined: Pay it?'])
  // An item that ended takes the older one of its key with it, never one asked since.
  s.progress = { ...s.progress!, needsYou: [], overview: { at: 1, items: [{ key: 'wire', move: 'stale', holder: 'you', seen: 1 }] } }
  say(s, 'new', { key: 'Wire', on: 'done' })
  expect(lines((await board()).onYou)).toEqual([])
  s.progress.overview!.items[0]!.seen = NOW + 1
  expect(lines((await board()).onYou)).toEqual(['wire: stale'])
})

// Guards: the Slack tab showing nothing, an empty field, or no ask of a session that speaks by items.
test('the classic tab lists what it is doing and what it asks, with no empty field', async () => {
  const s = session('a'); say(s, 'coding', question)
  const { rows } = await classic!.rowsOf([s], 5, async () => ({ status: 'idle', actionable: false, oauthUrl: null }))
  expect(classic!.buildBoard(rows, 0, []).sessions[0]!.progress!.fields).toEqual([{ label: 'In flight', text: 'coding' }, { label: 'Needs you', text: 'Resend it?' }])
})

// Guards: the Slack tab leaving out what a child that speaks by `progress` asks through the parent's item, or lending an ended one's turn.
test('the classic tab lists on a parent what the child its item follows asks', async () => {
  const pm = session('pm', { progress: { inFlight: '', next: '', needsYou: [], at: 1, overview: { at: 1, items: [{ key: 'Old', move: 'x', builder: 'kid', seen: 1 }] } } })
  const kid = session('kid', { parentId: 's-pm', progress: { inFlight: 'x', next: 'Approve the refund', needsYou: [], holder: 'you', at: NOW } })
  say(pm, null, { key: 'Refund', on: 'kid', text: 'the refund' })
  const fields = async () => { const { rows } = await classic!.rowsOf([pm], 5, async () => ({ status: 'idle', actionable: false, oauthUrl: null })); return classic!.buildBoard(rows, 0, []).sessions[0]!.progress!.fields }
  expect(await fields()).toEqual([{ label: 'Needs you', text: 'Approve the refund' }])
  kid.deadAt = NOW; threadRegistry.get('t-kid')!.sessionHistory[0]!.endedAt = NOW
  expect(await fields()).toEqual([])
})

// Guards: list_sessions and `hydra list` without what a session now says, or an old one's answer changed.
test('the lists say `now` and the items, and a session with `progress` reads as before', () => {
  const pm = session('pm'), kid = session('kid', { parentId: 's-pm' }), old = session('old', { progress: { inFlight: 'x', next: 'y', needsYou: [], holder: 'me', at: NOW } })
  say(kid, 'coding', question); say(pm, null, { key: 'Wire', on: 'kid' })
  const all = [pm, kid, old], listed = (s: SessionInfo) => itemsListed(s, lendersOf(all, []), liveNamesOf(all)).items
  expect(turnOf(kid)).toEqual({ now: 'coding' })
  expect(listed(pm)).toMatchObject([{ key: 'Wire', holder: 'you', move: 'Resend it?', builder: 'kid' }])
  expect([turnOf(old), listed(old)]).toEqual([{ holder: 'me', next: 'y' }, undefined])
})

// Guards: the page's live step, next step and lanes reading only `progress`; the checklist shown as moving while nothing is done.
test('the page\'s panel, rows, fleet and "since you left" read `now` and the items', () => {
  const s = session('a', { progress: { inFlight: 'old', inFlightSeen: 1, next: 'n', needsYou: [], holder: 'me', at: 1 } })
  threadRegistry.get('t-a')!.plan = { steps: [{ step: 'x', state: 'now' }], at: 1 }
  setSystemTime(NOW - 120_000); say(s, 'coding', question); setSystemTime(NOW)
  const panel = () => panelOf('t-a') as Exclude<ReturnType<typeof panelOf>, { unread: string } | undefined>
  expect([panel().next, panel().plan!.steps[0]!.state]).toEqual([{ text: 'Resend it?', holder: 'you' }, 'now'])
  const row = withInFlight({ sessions: [{ sessionId: 's-a', progress: { prs: [], ci: [] } }] } as never).sessions[0]!.progress!
  expect([row.inFlight, row.inFlightSeen]).toEqual(['coding', NOW - 120_000])
  s.createdAt = 1
  expect(fleetNow().lanes.map(l => l.segments.map(g => g.state))).toEqual([['you']])
  expect(changesSince(NOW - 200_000, undefined, {}).changes.map(c => c.text)).toEqual(['Needs you: Resend it?'])
  say(s, null)
  expect(panel().plan!.steps[0]!.state).toBe('left')
  delete s.progress
  say(s, 'again', { key: 'Wire', on: 'done' })
  expect(fleetNow().lanes).toEqual([])   // under a minute of it
  setSystemTime(NOW + 120_000)
  expect(fleetNow().lanes.map(l => l.segments.map(g => g.state))).toEqual([['working']])
})

// Guards: an answered question missing from the Decisions page, its words kept where no page draws chats, or one end logged twice.
test('the log has each change of an item, and how it ended with the message that answered it', async () => {
  ;(discord as { drawsChats?: boolean }).drawsChats = true
  bindProgressLog(); bindItemClosers()
  const s = session('a')
  say(s, null, question, { key: 'Which', on: 'you', ask: 'answer', text: 'A or b?' }, { key: 'PR', on: 'me', text: 'write' })
  setSystemTime(NOW + 5000)
  say(s, null, { key: 'PR', on: 'you', ask: 'do', text: 'write' })
  operatorReplied(s, NOW + 5000, 'm7')
  say(s, null, { key: 'PR', on: 'done' })
  const seen = logged().map(e => [e.key, e.holder?.from, e.holder?.to, e.how, e.message, e.askedAt])
  expect(seen).toEqual([['Wire', 'new', 'you', undefined, undefined, undefined], ['Which', 'new', 'you', undefined, undefined, undefined], ['PR', 'new', 'me', undefined, undefined, undefined], ['PR', 'me', 'you', undefined, undefined, undefined],
    ['Wire', 'you', 'removed', 'answered', 'm7', NOW], ['Which', 'you', 'removed', 'answered', 'm7', NOW], ['PR', 'you', 'removed', 'done', undefined, NOW + 5000]])
  const { calls } = await decisionsFrom(logged(), [], () => [{ id: 'm7', at: '', from: { who: 'operator' }, text: 'yes, a', files: [] }])
  expect([calls.map(c => c.question).sort(), new Set(calls.map(c => c.id)).size]).toEqual([['A or b?', 'Resend it?'], 2])
})

// Guards: a parent's lifted hold on a child not told for the item that follows it; a guest that goes on told as new work.
test('a hold lifted on a followed child names the item, and a guest\'s items going on with it are no news', () => {
  bindProgressLog()
  const pm = session('pm'); session('kid', { parentId: 's-pm' })
  say(pm, null, { key: 'API', on: 'kid' })
  emit('session:holds-changed', { info: pm, at: NOW, events: [{ action: 'lift', id: 'h', dont: 'x', until: 'y', by: 'you', reason: 'z', of_thread: 't-kid', of_session: 'kid' }] })
  expect(logged().at(-1)!.for).toEqual([{ session: 'pm', key: 'API' }])
  const was = session('g1', { sessionType: 'thread_guest', threadId: 't-pm' }), next = session('g2', { sessionType: 'thread_guest', threadId: 't-pm' })
  say(was, null, question)
  const before = logged().length, told: unknown[] = []
  on('items:changed', e => { told.push([e.sessionId, e.was.length]) }, 'test')
  moveGuestItems(was, next)
  expect([told, logged().length]).toEqual([[['s-g2', 1]], before])
})

test('where no page draws chats, an answered question is logged without its words', () => {
  bindProgressLog(); bindItemClosers()
  const s = session('a'); say(s, null, question)
  operatorReplied(s, NOW, 'm7')
  expect(logged().at(-1)).toMatchObject({ answered: true, how: 'answered' })
  expect(logged().at(-1)).not.toHaveProperty('asks')
})

// Guards: a feed silent for items, or telling a killed session's work as done.
test('a feed posts what changed in the items, and nothing for what a kill withdraws', async () => {
  const sent: string[] = [], send = spyOn(gateway, 'send').mockImplementation((async (_: string, t: string) => { sent.push(t); return { id: 'm' } }) as never)
  _setHydraConfigForTesting({ ...EMPTY_CONFIG, feeds: { f: { id: 'f', place: { kind: 'channel', channel: '200000000000000001' }, scope: 'all', style: { kind: 'handoffs', numbers: 'circles', size: 'normal' } } } } as never)
  bindFeeds()
  try {
    const s = session('a'); say(s, null, { key: 'A-1', on: 'me', text: 'fix' }); await _closeFeedWindowsForTesting()
    sent.length = 0
    say(s, null, { key: 'A-1', on: 'you', ask: 'do', text: 'approve' }); await _closeFeedWindowsForTesting()
    expect([sent.length, sent[0]]).toEqual([1, expect.stringContaining('approve')])
    sent.length = 0
    say(s, null, { key: 'A-1', on: 'done' }); await _closeFeedWindowsForTesting()
    expect(sent[0]).toContain('done')
    say(s, null, { key: 'A-2', on: 'me', text: 'fix' }); await _closeFeedWindowsForTesting()
    sent.length = 0
    say(s, null, { key: 'A-3', on: 'me', text: 'test' })   // a window is open when it is killed
    session('b'); moveKept('t-a', 't-b', 'a'); await _closeFeedWindowsForTesting()
    expect(sent.filter(t => t.includes('done'))).toEqual([])
    // One that moved is not held against what the session says next in that window.
    say(s, null, { key: 'B-1', on: 'me', text: 'one' }); await _closeFeedWindowsForTesting(); sent.length = 0
    moveKept('t-a', 't-b', 'a'); say(s, null, { key: 'B-2', on: 'me', text: 'two' }); await _closeFeedWindowsForTesting()
    expect([sent.some(t => t.includes('two')), sent.some(t => t.includes('done'))]).toEqual([true, false])
    moveKept('t-b', 't-a', 'b'); await _closeFeedWindowsForTesting(); sent.length = 0
    say(s, null, { key: 'A-3', on: 'me', text: 'test it' }, { key: 'A-4', on: 'me', text: 'test' })
    withdrawItems(s, NOW); await _closeFeedWindowsForTesting()
    expect([sent.length, sent[0]]).toEqual([1, expect.stringContaining('test')])
    expect(sent[0]).not.toContain('done')
  } finally { send.mockRestore() }
})

// Guards: work done in a feed's window never told, or told as it was before, because its item had left the thread earlier in that window.
test('an item that left and came back in one window is told as it last was', async () => {
  const sent: string[] = [], send = spyOn(gateway, 'send').mockImplementation((async (_: string, t: string) => { sent.push(t); return { id: 'm' } }) as never)
  _setHydraConfigForTesting({ ...EMPTY_CONFIG, feeds: { f: { id: 'f', place: { kind: 'channel', channel: '200000000000000001' }, scope: 'all', style: { kind: 'changes' } } } } as never)
  bindFeeds()
  const posted = async () => { sent.length = 0; await _closeFeedWindowsForTesting(); return sent.flatMap(t => t.split('\n')).filter(l => l.includes('A-1')) }
  const one = { key: 'A-1', on: 'me', text: 'fix v1' }, done = { key: 'A-1', on: 'done' }
  try {
    let s = session('a'); session('b')
    const fresh = async () => { s = session('a'); say(s, null, one); await posted() }
    await fresh(); withdrawItems(s, NOW); say(s, null, one); say(s, null, done)
    expect(await posted()).toEqual([expect.stringContaining('removed')])
    await fresh(); withdrawItems(s, NOW); say(s, null, { ...one, text: 'fix v2' }); withdrawItems(s, NOW)
    expect(await posted()).toEqual([expect.stringContaining('fix v2')])
    // Said again with `progress`: one line, its new holder.
    await fresh(); withdrawItems(s, NOW); s.progress = { inFlight: '', next: '', needsYou: [], at: NOW + 1, overview: { at: NOW + 1, items: [{ key: 'A-1', move: 'fix v1', holder: 'you', seen: NOW + 1 }] } }
    expect(await posted()).toEqual([expect.stringContaining('On me → On you')])
    // Done by the next session of the thread.
    await fresh(); withdrawItems(s, NOW); const next = session('a2', { threadId: 't-a' })
    say(next, null, one); say(next, null, done)
    expect(await posted()).toEqual([expect.stringContaining('removed')])
    // By that session too, done and moved on, or left again with other words.
    await fresh(); withdrawItems(s, NOW); const mover = session('a3', { threadId: 't-a' })
    say(mover, null, one); say(mover, null, done, { key: 'B-2', on: 'me', text: 'other' }); moveKept('t-a', 't-b', 'a')
    expect(await posted()).toEqual([expect.stringContaining('removed')])
    await fresh(); withdrawItems(s, NOW); const later = session('a4', { threadId: 't-a' })
    say(later, null, { ...one, text: 'fix v2' }); withdrawItems(later, NOW)
    expect(await posted()).toEqual([expect.stringMatching(/fix v1.*→.*fix v2/), expect.stringMatching(/new.*fix v2/)])
    // It left this thread alone: a guest's list and another thread's had none of it.
    await fresh(); const other = { key: 'B-3', on: 'me', text: 'other' }
    say(session('g', { sessionType: 'thread_guest', threadId: 't-a' }), null, other); say(session('c'), null, other); withdrawItems(s, NOW)
    expect(await posted()).toEqual([])
    // A guest's own item left its list, and no other guest's.
    const guest = session('g2', { sessionType: 'thread_guest', threadId: 't-a' }); say(guest, null, one); await posted()
    say(registry.get('s-g')!, null, { ...other, text: 'more' }); withdrawItems(guest, NOW)
    expect(await posted()).toEqual([])
    // Moved once nobody is in the thread any more.
    await fresh(); say(s, 'x'); registry.delete(s.sessionId); registry.deleteThread('t-a'); moveKept('t-a', 't-b', 'a')
    expect((await posted()).filter(l => l.includes('removed'))).toEqual([])
    // Done, and then the thread's work moved, which leaves no record of it there.
    await fresh(); withdrawItems(s, NOW); say(s, null, one); say(s, null, done, { key: 'B-1', on: 'me', text: 'other' }); moveKept('t-a', 't-b', 'a')
    expect(threadRegistry.get('t-a')!.items).toBeUndefined()
    expect(await posted()).toEqual([expect.stringContaining('removed')])
  } finally { send.mockRestore() }
})

// Guards: a session complete or not by the order its items are kept in, when two ended at one ms.
test('of items that ended at one ms, each must be its own done for the session to be complete', () => {
  const s = session('a'), both = () => { const t = threadRegistry.get('t-a')!, was = isSessionComplete(s); t.items!.reverse(); return [was, isSessionComplete(s)] }
  say(s, null, { key: 'A', on: 'me' }, { key: 'PR', on: 'you', ask: 'merge', url: PR })
  closeItemsByPr(PR, 'merged', NOW); say(s, null, { key: 'A', on: 'done' })
  expect(both()).toEqual([false, false])
  setSystemTime(NOW + 1); say(s, null, { key: 'B', on: 'me' }, { key: 'C', on: 'me' }); say(s, null, { key: 'B', on: 'done' }, { key: 'C', on: 'done' })
  expect(both()).toEqual([true, true])
  setSystemTime(NOW + 2); say(s, null, { key: 'PR2', on: 'you', ask: 'merge', url: `${PR}0`, phase: 'complete' }); closeItemsByPr(`${PR}0`, 'merged', NOW + 2)
  expect(both()).toEqual([true, true])
})

// Guards (G8.1): a letter asked of a session that is done, or a finished-looking one ended with work or an ask open.
test('a session that speaks by items is complete only with nothing now, nothing open but complete, and no newer message', () => {
  const s = session('a')
  const complete = (now: string | null, ...items: unknown[]) => { delete threadRegistry.get('t-a')!.items; say(s, now, ...items); return isSessionComplete(s) }
  const done = { key: 'A', on: 'me', phase: 'complete' }
  expect([complete(null, done), complete('coding', done), complete(null, done, question), complete(null, { ...done, phase: 'fixing' }), complete(null, done, { key: 'B', on: 'me' })]).toEqual([true, false, false, false, false])
  expect([complete(null, { key: 'A', on: 'me' }), (say(s, null, { key: 'A', on: 'done' }), isSessionComplete(s))]).toEqual([false, true])
  complete(null, { key: 'A', on: 'me' }); withdrawItems(s, NOW)
  expect(isSessionComplete(s)).toBe(false)
  complete(null, done)
  s.reportOwedSince = 1; expect(isSessionComplete(s)).toBe(false); delete s.reportOwedSince
  s.lastWorkAt = NOW + 1; expect(isSessionComplete(s)).toBe(false)
  // A merge after the operator wrote is not the session's word on what they wrote.
  complete(null, done, { key: 'PR', on: 'you', ask: 'merge', url: PR, phase: 'complete' })
  closeItemsByPr(PR, 'merged', NOW + 5); expect(isSessionComplete(s)).toBe(false)
  setSystemTime(NOW + 10); say(s, null, done); expect(isSessionComplete(s)).toBe(true)   // its word, though nothing of it changed
  setSystemTime(NOW)
  s.progress = { inFlight: '', next: '', needsYou: ['Pay it?'], at: NOW }; expect(isSessionComplete(s)).toBe(false)
})

// Guards: an old overview item that an item closed or took over keeping the session on "needs you", and never complete.
test('an old `progress` item that an item closed or took over asks nothing of the operator any more', async () => {
  const s = session('a', { progress: { inFlight: '', next: '', needsYou: [], at: 1, overview: { at: 1, items: [{ key: 'wire', move: 'stale', holder: 'you', seen: 1 }] } } })
  const state = async () => (await board()).sessions.find(r => r.name === 'a')!.status.state
  expect(await state()).toBe('needs_you')
  say(s, null, { key: 'Wire', on: 'me', phase: 'complete' })
  expect([await state(), isSessionComplete(s)]).toEqual(['idle', true])
  say(s, null, { key: 'Wire', on: 'done' })
  expect([await state(), isSessionComplete(s)]).toEqual(['idle', true])
  s.progress!.overview!.items[0]!.seen = NOW + 1   // asked since
  expect([await state(), isSessionComplete(s)]).toEqual(['needs_you', false])
})

// Guards: a turn of "you" left open by Done on the last thing asked, held by an old overview item an item closed; or closed while an item still asks.
test('Done on the last thing asked closes the turn, whatever an item has ended, and not while an item asks', async () => {
  const thread = 'web-00000000-0000-4000-8000-000000000091'
  for (const asks of [false, true]) {
    const s = session('a', { threadId: thread, progress: { inFlight: '', next: 'File it', needsYou: [], holder: 'you', at: NOW - 5, overview: { at: NOW - 5, items: [{ key: 'wire', move: 'stale', holder: 'you', seen: 1 }, { key: 'Tax', move: 'file', holder: 'you', seen: 1 }] } } })
    say(s, null, { key: 'wire', on: 'me' }, ...(asks ? [question, { key: 'Q', on: 'you', ask: 'do', text: 'x' }] : [{ key: 'wire', on: 'done' }]))
    await quietRoute(new Request('http://x', { method: 'POST', body: JSON.stringify({ kind: 'done', targets: asksNow().filter(a => a.askId === saidItemId('s-a', 'Tax')).map(({ askId, rev }) => ({ askId, rev })) }) }), () => {})
    expect([s.progress!.overview!.items[1]!.dismissed, s.lastOperatorMessageAt]).toEqual([NOW, asks ? undefined : NOW])
  }
})

// Guards: a session taken for done after new work, on a list of which nothing was stored.
test('only a list something was taken of counts as the session\'s word on its items', () => {
  const s = session('a'), full = Array.from({ length: MAX_OPEN_ITEMS }, (_, n) => ({ key: `k${n}`, on: 'me', phase: 'complete' }))
  say(s, null, ...full)
  s.lastWorkAt = NOW + 1; setSystemTime(NOW + 10)
  threadRegistry.get('t-a')!.items!.push({ ...threadRegistry.get('t-a')!.items![0]!, key: 'Gone', normKey: 'gone', on: { kind: 'operator', ask: 'do', askId: 'a-1', askedAt: 1 }, text: 'x', life: { state: 'dismissed', at: NOW } })
  setMergedPrLookup(() => true)
  try { say(s, null, { on: 'me' }, { key: 'over', on: 'me' }, { key: 'typo', on: 'done' }, { key: 'k1', on: 'you', ask: 'merge', url: PR }, { key: 'Gone', on: 'you', text: 'x' }) } finally { setMergedPrLookup(() => false) }
  expect([s.itemsSaidAt, isSessionComplete(s)]).toEqual([NOW, false])
  say(s, null, { on: 'me' }, full[0])
  expect([s.itemsSaidAt, isSessionComplete(s)]).toEqual([NOW + 10, true])
  setSystemTime(NOW + 20); say(s, null, { key: 'k0', on: 'done' })
  expect(s.itemsSaidAt).toBe(NOW + 20)
  setSystemTime(NOW + 30); say(s, null, { key: 'k0', on: 'done' })   // said again
  expect(s.itemsSaidAt).toBe(NOW + 30)
})

// Guards: each message to a waiting session holding its delivery up on a write of all threads.
test('a message to a waiting session is delivered before its thread is written, which follows', () => {
  const s = session('a'); threadRegistry.get('t-a')!.waits = [{ id: 'w', at: NOW + 60_000, why: 'x', setAt: 1, setBy: 'a' }]
  const now = spyOn(threadRegistry, 'persist').mockImplementation(() => {})
  jest.useFakeTimers()
  try {
    countDelivery({ type: 'notification', content: 'hi', meta: { user_id: 'u' } }, s)
    countDelivery({ type: 'notification', content: 'hi', meta: { user_id: 'u' } }, s)
    expect(now).not.toHaveBeenCalled()
    jest.advanceTimersByTime(2000)
    expect(now).toHaveBeenCalledTimes(1)
  } finally { jest.useRealTimers(); now.mockRestore() }
})

// Guards: a woken time kept only on `progress`, lost on a restart, or set on a host's wait by a message to its guest.
test('a message to a waiting session is noted on its wait, and the lists say when', () => {
  const s = session('a'), guest = session('g', { sessionType: 'thread_guest', threadId: 't-a' }), thread = threadRegistry.get('t-a')!
  thread.waits = [{ id: 'w', at: NOW + 60_000, why: 'x', setAt: 1, setBy: 'a' }]
  const hello = { type: 'notification' as const, content: 'hi', meta: { user_id: 'u' } }
  countDelivery(hello, guest)
  expect(thread.waits[0]!.wokenAt).toBeUndefined()
  countDelivery(hello, s)
  expect(turnOf(s).woken_at).toBe(new Date(NOW).toISOString())
  expect(sanitizeStoredWaits(JSON.parse(JSON.stringify(thread.waits))).waits![0]!.wokenAt).toBe(NOW)
  expect(sanitizeStoredWaits([{ ...thread.waits[0], wokenAt: 'x' }]).waits![0]).not.toHaveProperty('wokenAt')
})

// Guards: a parent's item left on the old thread when its child's work moves, even where the child has no items.
test('what follows a thread follows its work to the next one, and becomes that thread\'s own there', () => {
  const pm = session('pm'); session('kid', { parentId: 's-pm' }); const next = session('next', { parentId: 's-pm' }); session('kin', { parentId: 's-next' })
  say(pm, null, { key: 'API', on: 'kid' })
  registry.get('s-kid')!.parentId = 's-next'; say(next, null, { key: 'B', on: 'kid' })
  moveKept('t-kid', 't-next', 'x')
  expect(threadRegistry.get('t-pm')!.items![0]).toMatchObject({ on: { kind: 'session', threadId: 't-next' }, rev: 1 })
  expect(threadRegistry.get('t-next')!.items![0]!.on).toEqual({ kind: 'me' })
})

// Guards: every deleted thread rewriting threads.json.
test('only a thread that took another over is written when it lets go of it', () => {
  session('a'); const persist = spyOn(threadRegistry, 'persist').mockImplementation(() => {})
  try {
    unlinkRehomed('t-a'); unlinkRehomed('t-none')
    expect(persist).not.toHaveBeenCalled()
    threadRegistry.get('t-a')!.formerThreadIds = ['x']; unlinkRehomed('t-a')
    expect([threadRegistry.get('t-a')!.formerThreadIds, persist.mock.calls.length]).toEqual([undefined, 1])
  } finally { persist.mockRestore() }
})

// Guards: with decisions off, a deleted thread still answering for the one it took over.
test('a deleted thread no longer stands for the one it took over, with decisions on or off', () => {
  for (const decisions of [false, true]) {
    _setHydraConfigForTesting({ ...EMPTY_CONFIG, decisions: { enabled: decisions } } as never)
    const s = session('new'); registry.delete(s.sessionId); registry.deleteThread('t-new')
    threadRegistry.get('t-new')!.formerThreadIds = ['472d35be-061a-43d8-bd50-eba33b094694']
    expect(recordHome('472d35be-061a-43d8-bd50-eba33b094694')).toBe('t-new')
    onThreadDeleted('t-new')
    expect(recordHome('472d35be-061a-43d8-bd50-eba33b094694')).toBe('472d35be-061a-43d8-bd50-eba33b094694')
  }
})

// Guards: an ask of a `progress` that the first write with items ended staying open for good in the log.
test('the log says what went with a `progress` that items took the place of', () => {
  bindProgressLog()
  const s = session('a', { progress: { inFlight: 'x', next: 'build', needsYou: [], holder: 'me', at: NOW, overview: { at: NOW, items: [{ key: 'Tax', move: 'file', holder: 'you', seen: NOW }] } } })
  s.progress!.overview!.items.push({ key: 'Wire', move: 'send', holder: 'you', seen: NOW }, { key: 'Old', move: 'x', holder: 'you', seen: NOW, dismissed: NOW })
  setProgress(s.sessionId, { now: null, items: [question] })
  expect(logged().map(e => [e.key, e.holder])).toEqual([['Wire', { from: 'new', to: 'you' }], ['a', { from: 'me' }], ['Tax', { from: 'you', to: 'removed' }]])
})
