// A start that replaces a crashed session kills its record before the launch runs. A launch that fails must leave the crash on Home.
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import { fixSession } from '../../app/home-actions.js'
import { autoRecoverAfterBoot } from '../../app/recovery.js'
import { doSpawnSession, HEALTH_TIMEOUT_MS, killSession } from '../../app/session-lifecycle.js'
import { gateway } from '../../infra/config.js'
import { _resetBackoff } from '../../infra/recovery-backoff.js'
import { transport } from '../../sessions/bridge-transport.js'
import { engines } from '../../sessions/engine-instances.js'
import { registry, threadRegistry } from '../../sessions/registry.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'
import { fakeAdapter } from './test-harness.js'
import './arm-gate.js'

process.stderr.write = (() => true) as any

let launches = false, attempts = 0, resume: { kind: 'await-bridge'; resumeFrom: string } | null = null
const fakeClaude = {
  provider: 'claude', channel: 'bridge',
  launch: async () => { attempts++; if (!launches) throw new Error('no launch'); return { provider: 'claude', model: 'm', identity: { claudeSessionId: 'c2' } } },
  stop: async () => ({ status: 'stopped' }), liveness: () => 'dead', surface: () => null, isConnected: () => false,
  recoveryPlan: () => ({ generic: true, resume, fork: null }),
}
const orig: Record<string, any> = {}
const fakes = {
  send: async (c: string) => ({ id: 'm', channelId: c }), fetchChannel: async (id: string) => ({ isThread: true, isDM: false, parentId: '1563248896690626651', id }),
  getThreadUrl: async () => '', threadExists: async () => true, createThread: async () => ({ id: '1573000000000000199' }),
}
let fake: FakeTmux, n = 0

beforeAll(() => {
  fake = withFakeTmux()
  for (const k of Object.keys(fakes)) { orig[k] = (gateway as any)[k]; (gateway as any)[k] = (fakes as any)[k] }
  Object.assign(orig, { claude: engines.claude, has: transport.has, sendOrQueue: transport.sendOrQueue, persist: registry.persist, tpersist: threadRegistry.persist, cwd: process.env.SPAWN_CWD })
  engines.claude = fakeClaude as any
  ;(transport as any).has = () => false; (transport as any).sendOrQueue = () => {}
  ;(registry as any).persist = () => {}; (threadRegistry as any).persist = () => {}
  process.env.SPAWN_CWD = process.cwd()
})
afterAll(() => {
  for (const k of Object.keys(fakes)) (gateway as any)[k] = orig[k]
  engines.claude = orig.claude
  ;(transport as any).has = orig.has; (transport as any).sendOrQueue = orig.sendOrQueue
  ;(registry as any).persist = orig.persist; (threadRegistry as any).persist = orig.tpersist
  if (orig.cwd === undefined) delete process.env.SPAWN_CWD; else process.env.SPAWN_CWD = orig.cwd
  fake.restore()
})
afterEach(() => {
  launches = false; _resetBackoff()
  for (const s of [...registry.values()]) if (s.threadId.startsWith('15730000000000001')) { registry.delete(s.sessionId); registry.deleteThread(s.threadId); threadRegistry.threads.delete(s.threadId) }
})

/** A thread whose one session crashed: its record kept, dead. */
function crash() {
  const id = `rkc-${++n}`, threadId = `15730000000000001${String(n).padStart(2, '0')}`
  registry.set(id, { sessionId: id, tmuxName: id, topic: 't', threadId, createdAt: Date.now() - 600_000, deadAt: Date.now(), lastActive: Date.now(), listening: false,
    engine: 'claude', sessionType: 'thread_owner', adapter: fakeAdapter({ ...fakeClaude }) } as any)
  registry.setThread(threadId, id)
  threadRegistry.threads.set(threadId, { threadId, topic: 't', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0,
    sessionHistory: [{ sessionId: id, tmuxName: id, originType: 'spawn', startedAt: 1, endedAt: Date.now(), endedAs: 'died from crash', messageCount: 0, engine: 'claude' }] } as any)
  return { id, threadId }
}
const crashed = (threadId: string) => threadRegistry.unseenCrashes().filter(c => c.thread.threadId === threadId).map(c => c.last.sessionId)

// Guards: a failed Restart took the crash off Home, though nothing restarted.
test('a Restart whose launch fails leaves the crash on Home, and the next one can fix it', async () => {
  const { id, threadId } = crash()
  expect(await fixSession(id, 'crashed', 'sam')).toContain('no launch')
  expect(crashed(threadId)).toEqual([id])
  _resetBackoff()
  launches = true
  expect(await fixSession(id, 'crashed', 'sam')).toBeUndefined()
  expect(crashed(threadId)).toEqual([])
})

// Guards: the same loss when the resumed process dies before it connects, and the fresh start after it fails: the last end on record was hydra's own.
test('a resume that dies before it connects, with nothing started after it, leaves a crash on Home', async () => {
  const { id, threadId } = crash()
  resume = { kind: 'await-bridge', resumeFrom: 'c1' }
  threadRegistry.get(threadId)!.sessionHistory[0]!.claudeSessionId = 'c1'
  const launch = spyOn(fakeClaude, 'launch').mockImplementationOnce(async () => ({ provider: 'claude', model: 'm', identity: { claudeSessionId: 'c1' } }))
  const real = globalThis.setTimeout
  const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => real(fn, ms === HEALTH_TIMEOUT_MS ? 0 : ms)) as typeof setTimeout)
  try {
    expect(await fixSession(id, 'crashed', 'sam')).toContain('no launch')
    expect(launch).toHaveBeenCalledTimes(2)
    expect(crashed(threadId)).toHaveLength(1)
    // Ended on purpose, the restored record takes the later attempt's crash with it.
    await killSession(registry.get(id)!, 'killed', { ended: 'killed' })
    expect(crashed(threadId)).toEqual([])
  } finally { timers.mockRestore(); launch.mockRestore(); resume = null }
})

// Guards: the same loss from boot recovery, where nobody is watching.
test('a launch that fails during automatic recovery leaves the crash on Home', async () => {
  const { id, threadId } = crash()
  const before = attempts
  process.env.HYDRA_AUTO_RECOVER = '1'
  try { await autoRecoverAfterBoot(undefined, new Set([id])) } finally { delete process.env.HYDRA_AUTO_RECOVER }
  expect(attempts).toBeGreaterThan(before)
  expect(crashed(threadId)).toEqual([id])
})

// Guards: a start that moves to a new thread left the old thread's crash on Home.
test('a start that replaces a crashed session in a new thread takes the old crash off Home', async () => {
  const { id, threadId } = crash()
  const stored = '472d35be-061a-43d8-bd50-eba33b094694'   // not an address the platform knows, so the start makes a thread
  const record = registry.get(id)!
  registry.deleteThread(threadId); record.threadId = stored; registry.setThread(stored, id)
  threadRegistry.threads.set(stored, { ...threadRegistry.threads.get(threadId)!, threadId: stored }); threadRegistry.threads.delete(threadId)
  launches = true
  const started = await doSpawnSession('t', undefined, undefined, { existingThreadId: stored })
  expect(crashed(stored)).toEqual([])
  registry.delete(started.sessionId); registry.deleteThread(started.threadId); threadRegistry.threads.delete(started.threadId); threadRegistry.threads.delete(stored)
})
