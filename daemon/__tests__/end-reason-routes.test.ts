// Each route that ends a session on purpose records how, and the sweep, the expiry and the stale-flag case that keep a crash from standing forever.
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { markDead, registry, threadRegistry, type SessionInfo, type ThreadMetadata } from '../../sessions/registry.js'
import { CRASH_EXPIRY_MS, endIsTrouble } from '../../sessions/session-end.js'
import { sweepGoneCrashes, startGoneCrashSweep, GONE_SWEEP_MS } from '../../app/gone-crashes.js'
import { killedByHydra, killSession } from '../../app/lifecycle/kill.js'
import { handleCLIRequest } from '../../app/cli-handler.js'
import { pollSessionsOnce } from '../../app/session-health.js'

const T0 = Date.now() - 3_600_000
const made: string[] = []
function thread(threadId: string, entry: Record<string, unknown> = {}): void {
  made.push(threadId)
  threadRegistry.set(threadId, {
    threadId, topic: 't', respawnCount: 0, createdAt: T0, lastActive: T0 + 1000, totalMessages: 1,
    sessionHistory: [{ sessionId: `${threadId}-s`, tmuxName: `${threadId}-name`, originType: 'spawn', engine: 'claude', startedAt: T0, messageCount: 1, ...entry }],
  } as ThreadMetadata)
}
const live = (id: string): SessionInfo => {
  thread(id)
  const info = { sessionId: `${id}-s`, tmuxName: `${id}-name`, threadId: id, topic: 't', createdAt: T0, lastActive: T0, listening: false, engine: 'claude', sessionType: 'thread_owner', adapter: { stop: async () => {}, liveness: (i: any) => (i.deadAt ? 'dead' : 'alive'), isConnected: () => false, usage: () => null } } as never as SessionInfo
  registry.set(info.sessionId, info); registry.threadToSession.set(id, info.sessionId)
  return info
}
const entryOf = (id: string) => threadRegistry.get(id)!.sessionHistory.at(-1)!
const spies: Array<{ mockRestore(): void }> = []
let onThreadDelete: (threadId: string) => void = () => {}
beforeAll(async () => {
  spies.push(spyOn(gateway, 'send').mockImplementation((async () => ({ id: 'm' })) as any))
  spies.push(spyOn(gateway, 'onThreadDelete').mockImplementation(((cb: any) => { onThreadDelete = cb }) as any))
  spies.push(spyOn(threadRegistry, 'persist').mockImplementation((() => {}) as any))
  ;(await import('../../app/router.js')).bindRouter()
})
afterEach(() => { for (const t of made.splice(0)) { threadRegistry.threads.delete(t); registry.threadToSession.delete(t); registry.delete(`${t}-s`) } })
afterAll(() => { for (const s of spies) s.mockRestore() })
const settle = () => new Promise(r => setTimeout(r, 50))

// Guards: each route losing the `ended` it passes (the record would say nothing, and a crash already on the board would stay).
test('the thread being deleted ends its session as killed & destroyed', async () => {
  const s = live('rt-del')
  onThreadDelete('rt-del'); await settle()
  expect(entryOf('rt-del').endedAs).toBe('killed & destroyed')
  expect(s.deadAt ?? entryOf('rt-del').endedAt).toBeDefined()
})

test('`hydra kill` ends its session as killed', async () => {
  live('rt-cli')
  await handleCLIRequest({ type: 'cli', command: 'kill', id: 'rt-1', params: { name: 'rt-cli-name' } } as any)
  expect(entryOf('rt-cli').endedAs).toBe('killed')
})

test('the daemon\'s reapers (phase budget, idle limit) end a session as killed by hydra', async () => {
  const s = live('rt-reap')
  await killedByHydra(s, 'idle')
  expect(entryOf('rt-reap').endedAs).toBe('killed by hydra')
})

// Guards: a kill that names no end still clears a crash, since the operator has dealt with it.
test('any close that is not itself a crash marks an already-closed crash seen, with or without an end named', async () => {
  const s = live('rt-plain'); markDead(s, 'died from crash')
  expect(endIsTrouble(entryOf('rt-plain'))).toBe(true)
  await killSession(s, 'operator kill')
  expect(entryOf('rt-plain').endSeen).toBe(true)
})

// Guards: closeEntry keeping an `endSeen` a build before this one left on a reopened entry, which would hide the new crash.
test('a crash recorded over a stale seen flag is trouble again', () => {
  const s = live('rt-stale'); entryOf('rt-stale').endSeen = true   // what an older build's reopen leaves: it deletes endedAt only
  markDead(s, 'died from crash')
  expect(endIsTrouble(entryOf('rt-stale'))).toBe(true)
})

test('an unseen crash expires after a week', () => {
  const e = { endedAt: 1_000_000, endedAs: 'died from crash' as const }
  expect(endIsTrouble(e, 1_000_000 + CRASH_EXPIRY_MS - 1)).toBe(true)
  expect(endIsTrouble(e, 1_000_000 + CRASH_EXPIRY_MS)).toBe(false)
})

// Guards: the sweep clearing a crash whose id is no thread at all (a home session's): threadExists says false for it.
test('the sweep leaves the crash of an id the platform cannot address, though threadExists says false for it', async () => {
  thread('sw-home', { endedAt: T0, endedAs: 'died from crash' }); thread('sw-thread', { endedAt: T0, endedAs: 'died from crash' })
  const cleared = await sweepGoneCrashes(async () => false, id => id !== 'sw-home')
  expect(cleared).toEqual(['sw-thread'])
  expect(endIsTrouble(entryOf('sw-home'))).toBe(true)
})

// Guards: the health poll calling a session whose kill is mid-cleanup a crash (the kill has stopped tmux and not yet closed the entry).
test('the health poll records nothing for a session being killed, and the kill closes the entry with its own reason', async () => {
  const s = live('rt-race'); s.adapter = { ...s.adapter, liveness: () => 'dead' } as never
  const kill = killSession(s, 'operator kill', { ended: 'killed' })
  pollSessionsOnce(Date.now())                       // inside the kill: killsInProgress holds it
  expect(entryOf('rt-race').endedAs).toBeUndefined()
  await kill
  expect(entryOf('rt-race').endedAs).toBe('killed')
})

// Guards: the sweep dropping a gone thread's crash, or dropping one the platform could not answer for.
test('the sweep clears the crash of a thread the platform says is gone, keeps one it says is there, from history entries alone', async () => {
  thread('sw-gone', { endedAt: T0, endedAs: 'died from crash' }); thread('sw-here', { endedAt: T0, endedAs: 'died from crash' })
  const cleared = await sweepGoneCrashes(async id => id !== 'sw-gone')
  expect(cleared).toEqual(['sw-gone'])
  expect(endIsTrouble(entryOf('sw-gone'))).toBe(false)
  expect(endIsTrouble(entryOf('sw-here'))).toBe(true)
})

// Guards: the sweep never starting (no first run, no hourly run), and the daemon not starting it.
test('the sweep runs at start and again each hour, until stopped', async () => {
  thread('st-1', { endedAt: T0, endedAs: 'died from crash' })
  const asked: string[] = []; let tick = () => {}; let every = 0; let stopped = false
  const stop = startGoneCrashSweep({ exists: async id => { asked.push(id); return true }, isThreadId: () => true, log: () => {}, every: (run, ms) => { tick = run; every = ms; return () => { stopped = true } } })
  await settle()
  expect(asked).toEqual(['st-1'])                  // at start
  expect(every).toBe(GONE_SWEEP_MS)
  tick(); await settle()
  expect(asked).toEqual(['st-1', 'st-1'])          // each hour
  stop(); expect(stopped).toBe(true)
})
