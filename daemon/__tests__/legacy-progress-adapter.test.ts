// A parent and a child on the board where one speaks by items and the other by `progress`, as real calls store them.
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { __test as dash } from '../../app/dashboard.js'
import { saidAsks, saidItems } from '../../app/legacy-progress-adapter.js'
import { recordReply, setProgress } from '../../app/own-record.js'
import { asksNow, boardNow, saidOf } from '../../app/thread-board.js'
import { lendersOf } from '../../app/turn.js'
import { dismissAsks } from '../../app/web-quiet.js'
import { transport } from '../../sessions/bridge-transport.js'
import { applySessionItems } from '../../sessions/items.js'
import { registry, sessionItemsOf, threadRegistry, type SessionInfo, type ThreadMetadata } from '../../sessions/registry.js'
import { fakeAdapter } from './test-harness.js'
import './arm-gate.js'

let has: ReturnType<typeof spyOn<typeof transport, 'has'>>
function session(name: string, over: Partial<SessionInfo> = {}): SessionInfo {
  const info = { sessionId: `s-${name}`, tmuxName: name, threadId: `t-${name}`, threadUrl: `https://x.test/${name}`, topic: '', createdAt: 1, lastActive: 1, listening: false, engine: 'claude', sessionType: 'thread_owner', parentId: null, adapter: fakeAdapter({ liveness: () => 'alive' }), ...over } as SessionInfo
  registry.set(info.sessionId, info)
  registry.setThread(info.threadId, info.sessionId)
  threadRegistry.threads.set(info.threadId, { threadId: info.threadId, threadUrl: info.threadUrl, topic: '', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0, sessionHistory: [{ sessionId: info.sessionId, tmuxName: name, startedAt: 1 }] } as unknown as ThreadMetadata)
  return info
}
const clear = (): void => {
  for (const id of [...registry.sessions.keys()]) registry.delete(id)
  for (const id of [...registry.threadToSession.keys()]) registry.deleteThread(id)
  threadRegistry.threads.clear()
}
type Sent = { holder?: unknown; next?: string; needs_you?: string[]; overview?: unknown }
const progress = (s: SessionInfo, sent: Sent) => setProgress(s.sessionId, { progress: { in_flight: 'x', next: 'build', needs_you: [], holder: 'me', ...sent } as never })
const items = (s: SessionInfo, ...sent: unknown[]) => applySessionItems(s, null, sent)
const read = (s: SessionInfo) => saidItems(s, saidAsks(s, false)).map(i => [i.key, i.on.kind === 'session' ? i.on.threadId : i.on.kind, i.text])
const asks = () => asksNow().map(a => a.text).sort()
async function home(): Promise<Record<string, string[]>> {
  const b = await dash!.homeBoards(async (_s, waits) => ({ status: waits ? 'needs_you' : 'idle', actionable: false, oauthUrl: null }))('', true, 40, { modules: ['on_you', 'on_me', 'on_others'] })
  const row = (n: { key?: string; text: string; session?: { name: string }; chip?: { name: string } }) => `${n.session?.name}${n.chip ? `>${n.chip.name}` : ''} ${n.key}: ${n.text}`
  return { you: (b.onYou?.needs ?? []).map(row).sort(), me: (b.onMe?.items ?? []).map(row).sort() }
}
beforeEach(() => { process.stderr.write = (() => true) as never; clear(); has = spyOn(transport, 'has').mockReturnValue(true) })
afterEach(() => { has.mockRestore(); clear() })

// Guards: an item read as ended when the session only left its overview out, or kept when it dropped it; a `null` taken for a change.
test('what an overview leaves out, clears or drops is so on the next read, and nothing of it is stored', () => {
  const s = session('a')
  progress(s, { overview: { items: [{ key: 'A', move: 'do a', holder: 'me' }, { key: 'B', move: 'do b', holder: 'you' }] } })
  const both = [['A', 'me', 'do a'], ['B', 'operator', 'do b']]
  expect(read(s)).toEqual(both)
  progress(s, { next: 'test' })
  expect(read(s)).toEqual(both)
  recordReply(s, { progress: null })
  expect(() => setProgress(s.sessionId, { progress: null })).toThrow('null keeps')
  expect(read(s)).toEqual(both)
  progress(s, { overview: { items: [{ key: 'A', move: 'do a', holder: 'me' }] } })
  expect([read(s), asks()]).toEqual([both.slice(0, 1), []])
  progress(s, { overview: null })
  expect([read(s), sessionItemsOf(s)]).toEqual([[], []])
})

// Guards: an ask of a turn or a line left on Home once the turn is the session's again; one taking the place of an item that has its words as a key.
test('a line and a turn of "you" are asks with no key, and end with the `progress` that leaves them out', () => {
  const s = session('a')
  progress(s, { holder: 'you', next: 'Approve', needs_you: ['Pay'], overview: { items: [{ key: 'Pay', move: 'the tax', holder: 'me' }, { key: 'Approve', move: 'the plan', holder: 'me' }] } })
  expect([read(s).map(i => i[0]), asks()]).toEqual([['Pay', 'Approve'], []])
  progress(s, { overview: null, holder: 'you', next: 'Approve', needs_you: ['Pay'] })
  expect([asks(), asksNow().map(a => 'key' in a ? a.key : undefined)]).toEqual([['Approve', 'Pay'], [undefined, undefined]])
  progress(s, {})
  expect(asks()).toEqual([])
})

test('who holds an item: a builder under the session is followed, and any other name waits outside', () => {
  const s = session('a'); session('kid', { parentId: 's-a' }); session('peer')
  progress(s, { overview: { items: [
    { key: 'K', move: 'm', builder: 'kid' }, { key: 'P', move: 'm', builder: 'peer' }, { key: 'Q', move: 'm', not_started: true }, { key: 'O', move: 'm', holder: { external: 'kid' } }, { key: 'Y', move: 'm', builder: 'kid', holder: 'me' },
  ] } })
  expect(read(s).map(i => i.slice(0, 2))).toEqual([['K', 't-kid'], ['P', 'outside'], ['Q', 'queued'], ['O', 'outside'], ['Y', 'me']])
})

// Guards: a parent on items blind to what its `progress` child says of that very item, or the ask drawn on both their rows; Done there reaching nobody.
test('a parent on items draws a `progress` child\'s item of the same key, else the child\'s turn', async () => {
  const pm = session('pm'), kid = session('kid', { parentId: 's-pm' })
  items(pm, { key: 'refund', on: 'kid', text: 'the refund' })
  progress(kid, { next: 'run the tests', overview: { items: [{ key: 'Refund', move: 'Approve it', holder: 'you' }, { key: 'Docs', move: 'write', holder: 'me' }] } })
  expect((await home()).you).toEqual(['pm>kid refund: Approve it'])
  const ask = asksNow().find(a => a.text === 'Approve it')!
  expect([ask.kind, ask.sessionId, ask.canDone, ask.under]).toEqual(['said', 's-kid', true, { threadId: 't-pm', normKey: 'refund' }])
  expect(dismissAsks([ask], Date.now() - 5)).toBeUndefined()
  expect([asks(), (await home()).you]).toEqual([[], []])
  progress(kid, { next: 'Pay it', holder: 'you', overview: null })
  expect((await home()).you).toEqual(['pm>kid refund: Pay it'])
})

// Guards: a child's ask gone from every row because a parent that draws only its `progress` was taken to draw it.
test('a `progress` parent follows a child on items, and each row says its own', async () => {
  const pm = session('pm'), kid = session('kid', { parentId: 's-pm' })
  progress(pm, { overview: { items: [{ key: 'Refund', move: 'the refund', builder: 'kid' }] } })
  items(kid, { key: 'Refund', on: 'you', text: 'Approve it' })
  expect([asks(), await home()]).toEqual([['Approve it'], { you: ['kid Refund: Approve it'], me: ['pm>kid Refund: Approve it'] }])
  items(kid, { key: 'Refund', on: 'me', text: 'paying' })
  expect([asks(), await home()]).toEqual([[], { you: [], me: ['pm>kid Refund: paying'] }])
})

// Guards: a child's ask placed under the first item that follows the child, when another has its key.
test('an ask in a `progress` belongs to the parent\'s item of its key', () => {
  const pm = session('pm'), kid = session('kid', { parentId: 's-pm' })
  items(pm, { key: 'Docs', on: 'kid' }, { key: 'Refund', on: 'kid' })
  progress(kid, { overview: { items: [{ key: 'Refund', move: 'Approve it', holder: 'you' }] } })
  expect(asksNow().map(a => a.under?.normKey)).toEqual(['refund'])
})

// Guards: what only a `progress` item has (its name, its label) gone from its row once the session has an item too.
test('a session with both keeps its `progress` items as it sent them', () => {
  const s = session('a')
  items(s, { key: 'Wire', on: 'me', text: 'send' })
  progress(s, { overview: { items: [{ key: 'Tax', name: 'The tax', label: 'filed', move: 'pay', holder: 'me' }] } })
  expect(saidOf(s)!.overview!.items.map(i => [i.key, i.name, i.label])).toEqual([['Wire', undefined, undefined], ['Tax', 'The tax', 'filed']])
})

// Guards: one PR asked for twice on Home, or not at all once the session that asked with `progress` is gone.
test('a PR asked for in a `progress` and in an item is one ask, and the item\'s when that session ended', async () => {
  const url = 'https://github.com/o/r/pull/9', pm = session('pm'), kid = session('kid', { parentId: 's-pm' })
  items(pm, { key: 'PR', on: 'you', ask: 'merge', url, text: 'it' })
  progress(kid, { overview: { items: [{ key: 'API', move: 'the API', holder: 'you', act: { verb: 'merge', via: 'pr' }, move_url: 'https://github.com/O/r/pull/9/files' }] } })
  expect([asks(), (await home()).you, saidItems(kid, saidAsks(kid, false))[0]]).toMatchObject([['the API'], ['kid API: the API'], { on: { ask: 'merge', prUrl: url } }])
  expect(saidItems(kid, saidAsks(kid, false))[0]).not.toHaveProperty('url')
  kid.deadAt = 1; kid.adapter = fakeAdapter({ liveness: () => 'dead' }); has.mockImplementation(id => id !== 's-kid')
  threadRegistry.get('t-kid')!.sessionHistory[0]!.endedAt = 1
  expect([asks(), (await home()).you]).toEqual([['it', 'the API'], ['pm PR: it']])
})

// Guards: an ask with a link of its own (a page to pay on) losing it with the merge asks' second copy of theirs.
test('only a merge ask of a `progress` leaves its link to its PR', () => {
  const s = session('a')
  progress(s, { overview: { items: [{ key: 'Tax', move: 'pay', holder: 'you', move_url: 'https://x.test/tax' }] } })
  expect(saidItems(s, saidAsks(s, false))[0]!.url).toBe('https://x.test/tax')
})

// Guards: the one merge ask going to a child whose `progress` parent does not draw it, and off the row of the item that does.
test('of two asks for one PR, the one an item above draws stands', async () => {
  const url = 'https://github.com/o/r/pull/9', pm = session('pm'), kid = session('kid', { parentId: 's-pm' }), pm2 = session('pm2'), kid2 = session('kid2', { parentId: 's-pm2' })
  progress(pm, { overview: { items: [{ key: 'PR', move: 'it', builder: 'kid' }] } })
  items(kid, { key: 'PR', on: 'you', ask: 'merge', url, text: 'older' })
  sessionItemsOf(kid).forEach(i => { if (i.on.kind === 'operator') i.on.askedAt = 1 })
  items(pm2, { key: 'PR', on: 'kid2', text: 'it' })
  items(kid2, { key: 'PR', on: 'you', ask: 'merge', url, text: 'newer' })
  expect([asks(), (await home()).you]).toEqual([['newer'], ['pm2>kid2 PR: newer']])
})

// Guards: a session with no next step lending none, though it has an item open.
test('a `progress` with no next step lends the words of an open item', () => {
  const s = session('a')
  items(s, { key: 'Wire', on: 'me', text: 'send it' })
  progress(s, { next: '' })
  expect(lendersOf([s], [])[0]!.lastNext).toBe('send it')
})

// Guards: an ask placed under an item of a session the board leaves out.
test('a board of some sessions reads no other\'s `progress`', () => {
  const pm = session('pm'), kid = session('kid', { parentId: 's-pm' })
  progress(pm, { overview: { items: [{ key: 'K', move: 'it', builder: 'kid' }] } })
  items(kid, { key: 'K', on: 'you', text: 'Sign it' })
  expect([boardNow(), boardNow(id => id === 's-kid')].map(b => b.allAsks[0]!.under?.threadId)).toEqual(['t-pm', undefined])
})

test('an item follows down through a `progress` session between two on items', async () => {
  const top = session('top'), mid = session('mid', { parentId: 's-top' }), kid = session('kid', { parentId: 's-mid' })
  items(top, { key: 'K', on: 'mid', text: 'it' })
  progress(mid, { overview: { items: [{ key: 'K', move: 'it', builder: 'kid' }] } })
  items(kid, { key: 'K', on: 'you', text: 'Sign it' })
  expect((await home()).you).toEqual(['top>kid K: Sign it'])
})
