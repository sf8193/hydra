// Where items are kept: a thread's on its record, a guest's on its own; who may write them, and what closes them.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from '../../infra/config.js'
import { on, type EventMap } from '../../infra/event-bus.js'
import { applySessionItems, closeAnswerItems, closeItemsByPr, dismissItem, moveItems, stampMergeSha, withdrawItems } from '../items.js'
import { killsInProgress } from '../kills.js'
import { sessionItemsOf, registry, SessionRegistry, threadRegistry, type SessionInfo, type ThreadMetadata } from '../registry.js'
import { isPushedSince, TOMBSTONE_TTL_MS, type ThreadItem } from '../../shared/items.js'

const NOW = 1_800_000_000_000
const PR = 'https://github.com/o/r/pull/42'
const merge = { key: 'PR #42', on: 'you', ask: 'merge', text: 'Merge it', url: PR }
const question = { key: 'Wire', on: 'you', ask: 'answer', text: 'Resend it?' }
let closed: EventMap['items:closed'][] = []
let asked: EventMap['items:merge-asked'][] = []
let changed = 0
let offs: Array<() => void> = []

function clear(): void {
  for (const id of [...registry.sessions.keys()]) registry.delete(id)
  for (const id of [...registry.threadToSession.keys()]) registry.deleteThread(id)
  threadRegistry.threads.clear()
}
function session(name: string, over: Partial<SessionInfo> = {}): SessionInfo {
  const info = { sessionId: `s-${name}`, tmuxName: name, threadId: `t-${name}`, topic: '', createdAt: 1, lastActive: 1, listening: false, engine: 'claude', adapter: { liveness: (i: SessionInfo) => i.deadAt ? 'dead' : 'alive', isConnected: (i: SessionInfo) => !i.deadAt }, sessionType: 'thread_owner', parentId: null, ...over } as SessionInfo
  registry.set(info.sessionId, info)
  if (info.sessionType !== 'thread_guest') {
    registry.setThread(info.threadId, info.sessionId)
    threadRegistry.threads.set(info.threadId, { threadId: info.threadId, topic: '', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0, sessionHistory: [] } as ThreadMetadata)
  }
  return info
}
const say = (info: SessionInfo, ...deltas: unknown[]): readonly ThreadItem[] => { applySessionItems(info, null, deltas); return sessionItemsOf(info) }
const ask = (i: ThreadItem | undefined) => i?.on.kind === 'operator' ? i.on : undefined
const lives = (info: SessionInfo) => sessionItemsOf(info).map(i => i.life.state === 'closed' ? i.life.how : i.life.state)

beforeEach(() => {
  setSystemTime(NOW); clear(); closed = []; asked = []; changed = 0
  offs = [on('items:closed', e => { closed.push(e) }, 'test'), on('items:merge-asked', e => { asked.push(e) }, 'test'), on('items:changed', () => { changed++ }, 'test')]
})
afterEach(() => { for (const off of offs) off(); setSystemTime(); killsInProgress.clear(); clear() })

test('a guest keeps its items on its own record: its host\'s are neither read, changed, withdrawn nor answered', () => {
  const host = session('host'), guest = session('critic', { sessionType: 'thread_guest', threadId: 't-host' })
  say(host, question)
  const before = JSON.stringify(threadRegistry.get('t-host'))
  say(guest, question, { key: 'with host', on: 'host' })
  expect([guest.guestItems!.map(i => i.key), guest.guestItems![1]!.on]).toEqual([['Wire', 'with host'], { kind: 'outside', name: 'host' }])
  closeAnswerItems(guest, NOW)
  expect(withdrawItems(guest, NOW).map(i => i.key)).toEqual(['with host'])
  expect(lives(guest)).toEqual(['answered', 'withdrawn'])
  expect(JSON.stringify(threadRegistry.get('t-host'))).toBe(before)
  expect(closed.every(e => e.sessionId === 's-critic')).toBe(true)
})

test('a name is followed only when it is the session itself or a live one under it', () => {
  const pm = session('pm')
  session('kid', { parentId: 's-pm' }); session('grandkid', { parentId: 's-kid' }); session('stranger'); session('dead', { parentId: 's-pm', deadAt: 1 })
  session('critic', { sessionType: 'thread_guest', threadId: 't-pm', parentId: 's-pm' })
  const held = say(pm, ...['PM', 'kid', 'grandkid', 'stranger', 'dead', 'critic'].map(on => ({ key: on, on }))).map(i => i.on)
  expect(held).toEqual([{ kind: 'me' }, { kind: 'session', threadId: 't-kid', name: 'kid' }, { kind: 'session', threadId: 't-grandkid', name: 'grandkid' }, ...['stranger', 'dead', 'critic'].map(name => ({ kind: 'outside' as const, name }))])
})

test('what it is doing keeps its age until the words change, and null clears both', () => {
  const s = session('a')
  applySessionItems(s, 'Testing', [])
  setSystemTime(NOW + 1000)
  applySessionItems(s, 'Testing', [])
  expect([s.now, s.nowSeen, changed]).toEqual(['Testing', NOW, 1])
  applySessionItems(s, 'Shipping', [])
  expect([s.now, s.nowSeen]).toEqual(['Shipping', NOW + 1000])
  applySessionItems(s, null, [])
  expect([s.now, s.nowSeen]).toEqual([undefined, undefined])
})

test('a session being killed changes nothing', () => {
  const s = session('a')
  killsInProgress.add(s.sessionId)
  expect(applySessionItems(s, 'late', [question])).toEqual({ refused: expect.stringContaining('being ended') })
  expect([sessionItemsOf(s), s.now]).toEqual([[], undefined])
})

test('a merge ask is announced for its head, and a head is written only on the ask it was read for', () => {
  const s = session('a')
  const a = ask(say(s, merge)[0])!
  expect(asked).toEqual([{ threadId: 't-a', asks: [{ askId: a.askId, rev: 1, prUrl: PR }] }])
  say(s, { ...merge, text: 'Merge it now' })
  expect(stampMergeSha(a.askId, 1, 'old', false)).toBe(false)
  expect(stampMergeSha(a.askId, 2, 'aaa', false)).toBe(true)
  expect(ask(sessionItemsOf(s)[0])).toMatchObject({ askedSha: 'aaa', headSha: 'aaa' })
  expect(stampMergeSha(a.askId, 2, 'bbb', true)).toBe(true)
  changed = 0
  expect([stampMergeSha(a.askId, 2, 'bbb', true), changed]).toEqual([true, 0])
  expect([ask(sessionItemsOf(s)[0]), isPushedSince(sessionItemsOf(s)[0]!)]).toMatchObject([{ askedSha: 'aaa', headSha: 'bbb' }, true])
  closeItemsByPr(PR, 'merged', NOW)
  expect(stampMergeSha(a.askId, 2, 'ccc', true)).toBe(false)
})

test('a PR that ended closes its asks in every thread and guest, and no other item', () => {
  const a = session('a'), b = session('b'), guest = session('g', { sessionType: 'thread_guest', threadId: 't-b' })
  say(a, merge, question); say(b, { ...merge, url: 'https://github.com/o/r/pull/43' }); say(guest, merge)
  expect(closeItemsByPr(PR, 'merged', NOW).map(c => [c.threadId, c.sessionId, c.item.key])).toEqual([['t-a', undefined, 'PR #42'], ['t-b', 's-g', 'PR #42']])
  expect([lives(a), lives(b), lives(guest)]).toEqual([['merged', 'open'], ['open'], ['merged']])
})

test('a reply answers the questions asked by then, and nothing else', () => {
  const s = session('a')
  say(s, question, merge, { key: 'Card', on: 'you', ask: 'do' })
  setSystemTime(NOW + 10)
  say(s, { ...question, key: 'Later' })
  expect(closeAnswerItems(s, NOW).map(i => i.key)).toEqual(['Wire'])
  expect(lives(s)).toEqual(['answered', 'open', 'open', 'open'])
})

test('Done needs the words the operator saw, is never for a merge or a question, and is safe to repeat; it reaches a guest\'s ask', () => {
  const s = session('a'), guest = session('g', { sessionType: 'thread_guest', threadId: 't-a' })
  const todo = { ...question, key: 'Key', ask: 'do' }
  const [q, m, asked] = say(s, todo, merge, question)
  const id = ask(q)!.askId
  say(s, { ...todo, text: 'Resend it today?' })
  expect([dismissItem('a-none', 1, NOW), dismissItem(ask(m)!.askId, 1, NOW), dismissItem(ask(asked)!.askId, 1, NOW), dismissItem(id, 1, NOW)]).toEqual(['not_found', 'not_dismissible', 'not_dismissible', 'stale_rev'])
  expect([dismissItem(id, 2, NOW), dismissItem(id, 2, NOW)]).toEqual(['ok', 'already_closed'])
  expect(closed.map(e => e.items[0]!.life)).toEqual([{ state: 'dismissed', at: NOW }])
  expect(dismissItem(ask(say(guest, todo)[0])!.askId, 1, NOW)).toBe('ok')
})

test('moved items keep their ask; one key stays one item, an open ask before any other, and none follows its own thread', () => {
  const from = session('from'), to = session('to', { parentId: 's-from' })
  const q = ask(say(from, question, { key: 'both', on: 'you', ask: 'do' }, { key: 'kid', on: 'to' }, { key: 'old', on: 'me' }, { key: 'old', on: 'done' })[0])!
  say(to, { key: 'BOTH', on: 'me' }, { key: 'own', on: 'me' })
  closed = []
  moveItems('t-from', 't-to')
  expect(sessionItemsOf(from)).toEqual([])
  expect(sessionItemsOf(to).map(i => [i.normKey, i.on.kind])).toEqual([['both', 'operator'], ['own', 'me'], ['wire', 'operator'], ['kid', 'me']])
  expect([ask(sessionItemsOf(to)[2])!.askId, sessionItemsOf(to)[3]!.rev]).toEqual([q.askId, 2])
  expect(closed.flatMap(e => e.items.map(i => [i.key, i.life]))).toEqual([['BOTH', { state: 'closed', how: 'withdrawn', at: NOW }]])
  const kept = sessionItemsOf(to)
  closed = []; changed = 0
  say(from, { key: 'own', on: 'Ops' })
  moveItems('t-from', 't-to')
  expect(closed.map(e => [e.threadId, e.items[0]!.key])).toEqual([['t-from', 'own']])
  say(from, { key: 'x', on: 'me' }, { key: 'x', on: 'done' }); changed = 0
  moveItems('t-from', 't-to')
  expect(changed).toBe(0)
  moveItems('t-to', 't-gone'); moveItems('t-to', 't-to')
  expect(sessionItemsOf(to)).toEqual(kept)
})

test('a thread that takes over the work does not ask again for a PR merged in the old one', () => {
  const from = session('from'), to = session('to')
  say(from, merge)
  closeItemsByPr(PR, 'merged', NOW)
  moveItems('t-from', 't-to')
  expect(say(to, { ...merge, key: 'again' }).map(i => [i.key, i.life.state])).toEqual([['PR #42', 'closed']])
})

test('a guest\'s malformed item is dropped at load, and the rest of its items are kept', () => {
  // Kept at boot: on another host, with a run file nobody can read.
  const guest = session('g', { sessionType: 'thread_guest', threadId: 't-a', host: 'mini' as SessionInfo['host'] }), run = join(STATE_DIR, 'runs', 'bad.json')
  const good = [...say(guest, question)]
  guest.guestItems = [...good, { key: 'broken' } as ThreadItem]
  const file = join(STATE_DIR, 'sessions.json'), was = existsSync(file) ? readFileSync(file) : undefined
  try {
    mkdirSync(join(STATE_DIR, 'runs'), { recursive: true }); writeFileSync(run, '{')
    writeFileSync(file, JSON.stringify([{ ...guest, adapter: undefined }]))
    expect(new SessionRegistry().get('s-g')).toMatchObject({ sessionType: 'thread_guest', guestItems: good })
  } finally { rmSync(run, { force: true }); if (was) writeFileSync(file, was); else rmSync(file) }
})

test('a guest\'s item is on disk as soon as it changes, and a move leaves old tombstones behind', () => {
  const persist = spyOn(registry, 'persist')
  try {
    say(session('g', { sessionType: 'thread_guest', threadId: 't-a' }), question)
    expect(persist).toHaveBeenCalled()
  } finally { persist.mockRestore() }
  const from = session('from'), to = session('to')
  say(to, { key: 'old', on: 'me' }, { key: 'old', on: 'done' })
  setSystemTime(NOW + TOMBSTONE_TTL_MS)
  say(from, question)
  moveItems('t-from', 't-to')
  expect(sessionItemsOf(to).map(i => i.key)).toEqual(['Wire'])
})

test('a head read while its ask moved to another thread is still written', () => {
  const from = session('from'), to = session('to')
  const { askId } = ask(say(from, merge)[0])!
  moveItems('t-from', 't-to')
  expect([stampMergeSha(askId, 1, 'aaa', false), ask(sessionItemsOf(to)[0])]).toMatchObject([true, { askedSha: 'aaa' }])
})

test('a PR merged in one of two threads is asked for in neither once they are one, whichever way they fold', () => {
  for (const [name, mergedIn, openIn] of [['x', 'from', 'to'], ['y', 'to', 'from']] as const) {
    const s = { from: session(`from${name}`), to: session(`to${name}`) }
    say(s[mergedIn], merge)
    closeItemsByPr(PR, 'merged', NOW)
    say(s[openIn], merge)
    const bystander = session(`other${name}`)
    say(bystander, merge)
    closed = []
    moveItems(s.from.threadId, s.to.threadId)
    expect([lives(s.to), lives(bystander)]).toEqual([['merged'], ['open']])
    expect(closed.map(e => [e.threadId, e.items[0]!.life])).toEqual([[s[openIn].threadId, { state: 'closed', how: 'merged', at: NOW }]])
  }
})

test('an ask the session takes back is told as ended, and a head read before a merge was asked again is not written', () => {
  const s = session('a')
  const [q, m] = say(s, question, merge)
  say(s, { key: 'Wire', on: 'me' }, merge)
  expect(closed.flatMap(e => e.items.map(i => ask(i)!.askId))).toEqual([ask(q)!.askId])
  expect([stampMergeSha(ask(m)!.askId, 1, 'old', false), stampMergeSha(ask(m)!.askId, 2, 'new', false)]).toEqual([false, true])
})

// Guards: an upgrade, or a rollback of one release, losing the mark that a session is still to be told what its thread keeps.
test('stateUntold is saved under its old name too, and either name is read back as stateUntold alone', () => {
  const told = session('told'), untold = session('untold', { stateUntold: true })
  const file = join(STATE_DIR, 'sessions.json'), was = existsSync(file) ? readFileSync(file) : undefined
  const saved = () => JSON.parse(readFileSync(file, 'utf8')) as Array<Record<string, unknown>>
  const marks = (id: string, from: Iterable<object>) => { const s = [...from].find(r => (r as SessionInfo).sessionId === id) as Record<string, unknown>; return [s.stateUntold, s.holdsUntold] }
  try {
    registry.persist()
    expect([marks('s-untold', saved()), marks('s-told', saved())]).toEqual([[true, true], [undefined, undefined]])
    writeFileSync(file, JSON.stringify([{ ...told, adapter: undefined, holdsUntold: true }]))
    expect(marks('s-told', new SessionRegistry().values())).toEqual([true, undefined])
    delete untold.stateUntold
    registry.persist()
    expect(marks('s-untold', saved())).toEqual([undefined, undefined])
  } finally { if (was) writeFileSync(file, was); else rmSync(file) }
})
