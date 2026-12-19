// The Home board on demand reads a status only for the rows it will show, and asks that arrive while one board is being built share it.
import { afterAll, expect, test } from 'bun:test'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { SESSIONS_LAYOUT } from '../../shared/home-layout.js'
import { registry } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { fakeAdapter } from './test-harness.js'

const ids = Array.from({ length: 200 }, (_, i) => `board-${i}`)
for (const [i, id] of ids.entries()) {
  registry.set(id, {
    sessionId: id, tmuxName: `board${i}`, threadId: `${id}-thread`, topic: 't', createdAt: Date.now(), lastActive: Date.now() - i,
    listening: false, engine: 'claude', sessionType: 'thread_owner', adapter: fakeAdapter({ liveness: () => 'alive', usage: () => null }),
  } as never)
}
afterAll(() => { for (const id of ids) registry.delete(id) })

// Guards: a status probe (a pane read, a liveness check) for every live session on each /home, and one burst of /home reading each of them again.
test('200 live sessions: 40 rows read once for two asks at the same time, the other 160 counted unread', async () => {
  let probes = 0
  const boardFor = dashboardTest!.homeBoards(async () => { probes++; await Bun.sleep(5); return { status: 'idle', actionable: false, oauthUrl: null } })
  const [a, b] = await Promise.all([boardFor('C-general', false, 40, SESSIONS_LAYOUT), boardFor('C-general', false, 40, SESSIONS_LAYOUT)])
  expect(probes).toBe(40)
  expect(b).toBe(a)
  expect(a.sessions.map(s => s.sessionId)).toEqual(ids.slice(0, 40))
  expect(a.more).toBe(160)
  // Once built, the next ask reads afresh.
  await boardFor('C-general', false, 40, SESSIONS_LAYOUT)
  expect(probes).toBe(80)
})

// Guards: a session waiting on the operator, least recently active of all, left past the 40 rows a /home reads and so never shown.
test('a session whose Progress waits on the operator is read first, however long since it was active', async () => {
  const last = registry.get(ids.at(-1)!)!
  last.progress = { inFlight: 'x', next: 'y', needsYou: ['pick one'], at: Date.now() }
  try {
    const boardFor = dashboardTest!.homeBoards(async s => ({ status: s.progress?.needsYou.length ? 'needs_you' : 'idle', actionable: false, oauthUrl: null }))
    const board = await boardFor('C-general', false, 40, SESSIONS_LAYOUT)
    expect(board.sessions[0]!.sessionId).toBe(ids.at(-1)!)
    expect(board.sessions[0]!.status.state).toBe('needs_you')
    expect(board.sessions).toHaveLength(40)
    expect(board.more).toBe(160)
  } finally { last.progress = undefined }
})

// Guards: a board asked for in one session's thread listing what other sessions wait on the operator for.
test('a board asked for in a thread lists the needs of that thread\'s tree only; /home all lists every session\'s', async () => {
  const mk = (id: string, threadId: string, needs: string[], parentId?: string) => { registry.setThread(threadId, id); registry.set(id, {
    sessionId: id, tmuxName: id, threadId, topic: 't', createdAt: Date.now(), lastActive: Date.now(), listening: false, engine: 'claude', sessionType: 'thread_owner',
    ...(parentId ? { parentId } : {}), progress: { inFlight: 'x', next: 'y', needsYou: needs, at: Date.now() }, adapter: fakeAdapter({ liveness: () => 'alive', usage: () => null }),
  } as never) }
  mk('tree-root', 'tree-root-thread', ['root asks'])
  mk('tree-kid', 'tree-kid-thread', ['kid asks'], 'tree-root')
  mk('tree-outsider', 'tree-outsider-thread', ['outsider asks'])
  try {
    const boardFor = dashboardTest!.homeBoards(async () => ({ status: 'needs_you', actionable: false, oauthUrl: null }))
    const scoped = await boardFor('tree-root-thread', false, 40)
    expect(scoped.onYou!.needs.map(n => [n.session?.name, n.text])).toEqual([[undefined, 'root asks'], ['tree-kid', 'kid asks']])
    const all = await boardFor('tree-root-thread', true, 40)
    expect(all.onYou!.needs.map(n => n.text).sort()).toEqual(['kid asks', 'outsider asks', 'root asks'])
  } finally { for (const id of ['tree-root', 'tree-kid', 'tree-outsider']) { registry.delete(id); registry.deleteThread(`${id}-thread`) } }
})

// Guards: `uncut` dropped between the gateway's drawing and the board it builds (the live /action_items path), which cuts On you at 10 lines and counts the rest.
test('the board a command asks for is the gateway\'s drawing: 14 sessions waiting on the operator are 14 needs in On you, none only counted', async () => {
  const mk = (i: number) => { const id = `uncut-${i}`; registry.setThread(`${id}-thread`, id); registry.set(id, {
    sessionId: id, tmuxName: id, threadId: `${id}-thread`, topic: 't', createdAt: Date.now(), lastActive: Date.now() - i, listening: false, engine: 'claude', sessionType: 'thread_owner',
    progress: { inFlight: 'x', next: 'y', needsYou: [`ask ${i}`], at: Date.now() }, adapter: fakeAdapter({ liveness: () => 'alive', usage: () => null }),
  } as never) }
  const names = Array.from({ length: 14 }, (_, i) => `uncut-${i}`)
  names.forEach((_, i) => mk(i))
  try {
    const board = await dashboardTest!.homeBoards(async () => ({ status: 'needs_you', actionable: false, oauthUrl: null }))('uncut-0-thread', true, 40)
    expect(board.onYou!.needs.filter(n => /^ask \d+$/.test(n.text))).toHaveLength(14)
    expect(board.onYou!.more).toBe(0)
  } finally { for (const id of names) { registry.delete(id); registry.deleteThread(`${id}-thread`) } }
})

// Guards: a session in trouble that hydra already knows of without a probe (no bridge connected) ranked past the rows a board reads, so it is only counted (pattern 11: trouble is never cut).
test('a session with no bridge, least recently active of 200, is read among the first 40 rows, ahead of the recent', async () => {
  const live = ids.slice(0, 199)
  for (const id of live) transport.set(id, { sessionId: id, buf: '', socket: { write: () => true, end() {}, destroyed: false } } as never)
  try {
    const boardFor = dashboardTest!.homeBoards(async s => ({ status: transport.has(s.sessionId) ? 'idle' : 'disconnected', actionable: false, oauthUrl: null }))
    const board = await boardFor('C-general', false, 40, SESSIONS_LAYOUT)
    expect(board.sessions[0]!.sessionId).toBe(ids.at(-1)!)
    expect(board.sessions[0]!.status.state).toBe('disconnected')
    expect(board.sessions).toHaveLength(40)
  } finally { for (const id of live) transport.delete(id) }
})
