// How a session ended is recorded with when (endedAs), and an end that was a crash is trouble on the board until the operator has written in the thread.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { DEFAULT_LAYOUT } from '../../shared/home-layout.js'
import { endIsTrouble } from '../../sessions/session-end.js'
import { markDead, registry, threadRegistry, type SessionInfo, type ThreadMetadata } from '../../sessions/registry.js'
import { fakeAdapter } from './test-harness.js'
import { gateway } from '../../infra/config.js'
import { killSession } from '../../app/lifecycle/kill.js'

const T0 = Date.now() - 3_600_000
const made: string[] = []
function thread(threadId: string, entry: Record<string, unknown>): void {
  made.push(threadId)
  threadRegistry.set(threadId, {
    threadId, topic: 't', respawnCount: 0, createdAt: T0, lastActive: T0 + 1000, totalMessages: 1, threadUrl: `https://x.test/${threadId}`,
    sessionHistory: [{ sessionId: `${threadId}-s`, tmuxName: `${threadId}-name`, originType: 'spawn', engine: 'claude', startedAt: T0, messageCount: 1, ...entry }],
  } as ThreadMetadata)
}
afterEach(() => { for (const t of made.splice(0)) { threadRegistry.threads.delete(t); registry.threadToSession.delete(t); registry.delete(`${t}-s`) } })
afterAll(() => { for (const t of made) threadRegistry.threads.delete(t); registry.threadToSession.delete('er-live-thread'); registry.delete('er-live') })
const probe = async () => ({ status: 'idle' as const, actionable: false, oauthUrl: null })
const info = (id: string): SessionInfo => ({ sessionId: `${id}-s`, tmuxName: `${id}-name`, threadId: id, topic: 't', createdAt: T0, lastActive: T0, listening: false, engine: 'claude', sessionType: 'thread_owner', adapter: { stop: async () => {}, liveness: (i: any) => (i.deadAt ? 'dead' : 'alive'), isConnected: () => false, usage: () => null } } as never)

test('endIsTrouble: only an unseen crash', () => {
  expect(endIsTrouble({ endedAt: T0, endedAs: 'died from crash' })).toBe(true)
  expect(endIsTrouble({ endedAt: T0, endedAs: 'died from crash', endSeen: true })).toBe(false)
  for (const e of ['killed', 'killed & destroyed', 'killed by hydra', 'finished', 'handed off'] as const) expect(endIsTrouble({ endedAt: T0, endedAs: e })).toBe(false)
  expect(endIsTrouble({ endedAt: 1 })).toBe(false)                          // an entry from before the end was recorded
  expect(endIsTrouble({ endedAs: 'died from crash' })).toBe(false)          // still open
})

test('markDead records the end it is told; a reopen forgets it, and every close writes its own', () => {
  thread('er-crash', {})
  const crashed = info('er-crash')
  registry.set(crashed.sessionId, crashed)
  markDead(crashed, 'died from crash')
  expect(threadRegistry.get('er-crash')!.sessionHistory[0]!.endedAs).toBe('died from crash')
  thread('er-idle', {})
  const idle = info('er-idle'); registry.set(idle.sessionId, idle)
  markDead(idle, 'killed by hydra')
  expect(threadRegistry.get('er-idle')!.sessionHistory[0]!.endedAs).toBe('killed by hydra')
  expect(threadRegistry.get('er-idle')!.sessionHistory[0]!.endedAt).toBeDefined()
  threadRegistry.markEndSeen('er-crash')
  expect(threadRegistry.reopenHistoryEntry('er-crash', 'er-crash-s')).toBe(true)
  const e = threadRegistry.get('er-crash')!.sessionHistory[0]!
  expect([e.endedAt, e.endedAs, e.endSeen]).toEqual([undefined, undefined, undefined])
  registry.delete('er-crash-s'); registry.delete('er-idle-s')
})

test('an unseen crash is a need on On you until the operator writes in its thread; other ends are not', async () => {
  thread('er-boom', { endedAt: T0 + 60_000, endedAs: 'died from crash' })
  thread('er-killed', { endedAt: T0 + 60_000, endedAs: 'killed' })
  thread('er-old', { endedAt: T0 + 60_000 })
  const build = () => dashboardTest!.homeBoards(probe)('C-elsewhere', true, 40, DEFAULT_LAYOUT)
  const needs = async () => (await build()).onYou?.needs.map(n => n.text) ?? []
  expect(await needs()).toEqual(['resume it (it crashed)'])
  expect(threadRegistry.markEndSeen('er-boom')).toBe(true)
  expect(await needs()).toEqual([])
  expect(threadRegistry.markEndSeen('er-boom')).toBe(false)       // nothing left to see
  expect(threadRegistry.markEndSeen('er-killed')).toBe(false)
})

// What the operator can no longer be asked: every way a crash on the board clears.
const quietly = async (run: () => Promise<void>) => {
  const orig = { send: gateway.send, visual: (gateway as any).updateSessionVisual, archive: (gateway as any).archiveThread, rp: registry.persist, tp: threadRegistry.persist, isThreadId: gateway.isThreadId }
  ;(gateway as any).send = async () => ({ id: 'm' }); (gateway as any).isThreadId = () => true; (gateway as any).updateSessionVisual = async () => {}; (gateway as any).archiveThread = async () => {}
  ;(registry as any).persist = () => {}; (threadRegistry as any).persist = () => {}
  try { await run() } finally {
    ;(gateway as any).send = orig.send; (gateway as any).updateSessionVisual = orig.visual; (gateway as any).archiveThread = orig.archive; (gateway as any).isThreadId = orig.isThreadId
    ;(registry as any).persist = orig.rp; (threadRegistry as any).persist = orig.tp
  }
}
const live = (id: string): SessionInfo => { thread(id, {}); const s = info(id); registry.set(s.sessionId, s); registry.setThread(id, s.sessionId); return s }
const entryOf = (id: string) => threadRegistry.get(id)!.sessionHistory[0]!

// Guards: killSession no longer handing its end to the history entry, on a plain kill and on a kept-record one (the idle reaper's).
test('a kill records the end it was given, plain and with the record kept', async () => {
  await quietly(async () => {
    const plain = live('er-k1'); await killSession(plain, 'x', { ended: 'killed' })
    expect(entryOf('er-k1').endedAs).toBe('killed')
    const kept = live('er-k2'); await killSession(kept, 'idle', { keepRecord: true, ended: 'killed by hydra' })
    expect(entryOf('er-k2').endedAs).toBe('killed by hydra')
    registry.delete('er-k2-s')
  })
})

// Guards: a crash left on the board after its record is killed or destroyed by any route, or after a name reuse's stamp.
test('killing or destroying a record whose crash is on the board marks it seen', async () => {
  await quietly(async () => {
    for (const ended of ['killed', 'killed & destroyed', 'killed by hydra'] as const) {
      const id = `er-c-${ended.length}`
      const s = live(id); markDead(s, 'died from crash')
      expect(endIsTrouble(entryOf(id))).toBe(true)
      await killSession(s, 'x', { ended })
      expect(endIsTrouble(entryOf(id))).toBe(false)
      expect(entryOf(id).endedAs).toBe('died from crash')    // what happened is kept; only the need is gone
    }
  })
})

test('a crash is not marked seen by another crash being recorded', () => {
  const s = live('er-c2'); markDead(s, 'died from crash'); markDead(s, 'died from crash')
  expect(endIsTrouble(entryOf('er-c2'))).toBe(true)
})

// Guards: a new session in the thread leaving the old crash on the board.
test('a new session started in the thread clears the crash: only the thread\'s last session is read', async () => {
  thread('er-n', { endedAt: T0 + 60_000, endedAs: 'died from crash' })
  const build = async () => (await dashboardTest!.homeBoards(probe)('C-elsewhere', true, 40, DEFAULT_LAYOUT)).onYou?.needs.map(n => n.text) ?? []
  expect(await build()).toEqual(['resume it (it crashed)'])
  threadRegistry.get('er-n')!.sessionHistory.push({ sessionId: 'er-n-s2', tmuxName: 'er-n-next', originType: 'resurrect', engine: 'claude', startedAt: T0 + 120_000, messageCount: 0 } as never)
  expect(await build()).toEqual([])
})

test('a thread that is gone has no crash to show', async () => {
  thread('er-g', { endedAt: T0 + 60_000, endedAs: 'died from crash' })
  const build = async () => (await dashboardTest!.homeBoards(probe)('C-elsewhere', true, 40, DEFAULT_LAYOUT)).onYou?.needs.map(n => n.text) ?? []
  expect(await build()).toEqual(['resume it (it crashed)'])
  threadRegistry.threads.delete('er-g')
  expect(await build()).toEqual([])
})

// Guards: a host that went down becoming a need per session.
test('crashes a boot close recorded are one item; a runtime crash stays its own', async () => {
  const stale = (id: string, extra = {}) => thread(id, { endedAt: T0 + 60_000, endedAs: 'died from crash', ...extra })
  stale('er-h1', { hostDown: true }); stale('er-h2', { hostDown: true, endedAt: T0 + 30_000 }); stale('er-h3', { hostDown: true }); stale('er-r1')
  const build = async () => (await dashboardTest!.homeBoards(probe)('C-elsewhere', true, 40, DEFAULT_LAYOUT)).onYou?.needs.map(n => n.text) ?? []
  expect((await build()).sort()).toEqual(['resume each from its thread (the host went down)', 'resume it (it crashed)'].sort())
  threadRegistry.markEndSeen('er-h1'); threadRegistry.markEndSeen('er-h3')
  expect((await build()).sort()).toEqual(['resume it (it crashed)', 'resume it (it crashed)'].sort())
})
