// A start that replaces a crashed session kills its record before the launch runs. A launch that fails must leave the crash on Home.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { fixSession } from '../../app/home-actions.js'
import { autoRecoverAfterBoot } from '../../app/recovery.js'
import { doSpawnSession } from '../../app/session-lifecycle.js'
import { WebGateway } from '../../gateways/web.js'
import { gateway } from '../../infra/config.js'
import { _resetBackoff } from '../../infra/recovery-backoff.js'
import { transport } from '../../sessions/bridge-transport.js'
import { engines } from '../../sessions/engine-instances.js'
import { registry, threadRegistry } from '../../sessions/registry.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'
import { fakeAdapter } from './test-harness.js'
import './arm-gate.js'

process.stderr.write = (() => true) as any

let launches = false, attempts = 0
const fakeClaude = {
  provider: 'claude', channel: 'bridge',
  launch: async () => { attempts++; if (!launches) throw new Error('no launch'); return { provider: 'claude', model: 'm', identity: { claudeSessionId: 'c2' } } },
  stop: async () => ({ status: 'stopped' }), liveness: () => 'dead', surface: () => null, isConnected: () => false,
  recoveryPlan: () => ({ generic: true, resume: null, fork: null }),
}
const orig: Record<string, any> = {}
const fakes = {
  homeDrawing: new WebGateway('/dev/null').homeDrawing,   // web's own: each crash has its line to restart it from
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
