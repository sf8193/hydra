// A relaunch (app/relaunch.ts): a session ended and started again in its thread by resume, so it loads its engine's tools afresh.
// Asked by `hydra relaunch <name>` (the gates of a kill) or by a boot whose tool definitions changed (an engine that keeps the tools it loaded).
import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { fakeAdapter } from './test-harness.js'
import { _resetRecoveryDeps, _setRecoveryDeps } from '../../app/recovery.js'
import { relaunchInThread, toolsHash, toolsRelaunchDue, TOOLS_CHANGED } from '../../app/relaunch.js'
import { callerRefusal } from '../../app/destroy.js'
import { engines } from '../../sessions/engine-instances.js'

process.stderr.write = (() => true) as any

const sent: { to: string; text: string }[] = []
const saved = { send: gateway.send, rp: registry.persist, tp: threadRegistry.persist }
const made: SessionInfo[] = []
function mk(name: string, over: Record<string, unknown> = {}): SessionInfo {
  const info = {
    sessionId: `rl-${name}`, tmuxName: name, topic: 't', description: 't', threadId: `rl-thread-${name}`, createdAt: Date.now() - 60_000, lastActive: Date.now(),
    listening: false, engine: 'claude', sessionType: 'thread_owner', messageCount: 4,
    adapter: fakeAdapter({ liveness: () => 'alive', usage: () => null, stop: async () => ({ status: 'stopped' }) }), ...over,
  } as unknown as SessionInfo
  registry.set(info.sessionId, info); registry.setThread(info.threadId, info.sessionId); made.push(info)
  return info
}
beforeEach(() => {
  sent.length = 0
  ;(gateway as any).send = async (to: string, text: string) => { sent.push({ to, text }); return { id: `m${sent.length}`, channelId: to } }
  ;(registry as any).persist = () => {}
  ;(threadRegistry as any).persist = () => {}
})
afterEach(() => {
  Object.assign(gateway, { send: saved.send })
  ;(registry as any).persist = saved.rp; (threadRegistry as any).persist = saved.tp
  for (const s of made.splice(0)) { registry.delete(s.sessionId); registry.deleteThread(s.threadId) }
})

describe('which sessions a boot relaunches for its tools', () => {
  const live = [{ sessionId: 'a', fixed: true }, { sessionId: 'b', fixed: true }, { sessionId: 'c', fixed: false }]
  // Guards: a session that keeps the reply and set_progress schemas it loaded before a restart, never seeing a new field (act, phase).
  test('another hash relaunches every live session whose engine keeps the tools it loaded, and no other', () => {
    expect(toolsRelaunchDue({ hash: 'old', relaunch: [] }, 'new', live)).toEqual(['a', 'b'])
  })
  test('the same hash relaunches none, but those a change still had waiting when the daemon stopped', () => {
    expect(toolsRelaunchDue({ hash: 'new', relaunch: [] }, 'new', live)).toEqual([])
    expect(toolsRelaunchDue({ hash: 'new', relaunch: ['b', 'c', 'gone'] }, 'new', live)).toEqual(['b'])
  })
  // Guards: the sessions launched under a build before this one, whose tools may be old, left as they are on its first boot.
  test('a boot with no stored hash cannot tell what its sessions loaded: it relaunches every one whose engine keeps them', () => {
    expect(toolsRelaunchDue(undefined, 'new', live)).toEqual(['a', 'b'])
  })
  test('the hash is of the tool definitions served, and only Claude keeps the tools it loaded', () => {
    expect(toolsHash()).toMatch(/^[0-9a-f]{64}$/)
    expect(Object.entries(engines).filter(([, e]) => e.toolsFixedAtLaunch).map(([id]) => id)).toEqual(['claude'])
  })
})

describe('a relaunch', () => {
  // Guards: a relaunch read by the parent as a crash.
  test('ends the session and revives its thread; the parent hears killed by hydra, with why', async () => {
    const parent = mk('rl-par')
    const child = mk('rl-kid', { originType: 'spawn', parentId: parent.sessionId, initiator: 'rl-par' })
    threadRegistry.set(child.threadId, { threadId: child.threadId, topic: 't', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0,
      sessionHistory: [{ sessionId: child.sessionId, tmuxName: child.tmuxName, originType: 'spawn', engine: 'claude', startedAt: 1, messageCount: 0, claudeSessionId: 'cs-r' }] } as any)
    _setRecoveryDeps({ tryResume: (async () => null) as any, doSpawnSession: (async () => { throw new Error('no') }) as any, tryRespawn: (async () => null) as any })
    try { await relaunchInThread({ tmuxName: child.tmuxName, sessionId: child.sessionId, threadId: child.threadId }, TOOLS_CHANGED, false) }
    finally { _resetRecoveryDeps(); threadRegistry.delete(child.threadId) }
    expect(sent.filter(m => m.to === parent.threadId).map(m => m.text)[0]).toContain(`\`rl-kid\` killed by hydra — _${TOOLS_CHANGED}_`)
  })
  test('of a session that left its thread does nothing', async () => {
    expect(await relaunchInThread({ tmuxName: 'x', sessionId: 'no-such', threadId: 'no-thread' }, TOOLS_CHANGED, true)).toEqual({ ok: false, reason: 'the session was no longer in its thread' })
  })
  // Guards: a session relaunching one it did not spawn, which a kill would refuse.
  test('asked by a session answers to the gates of a kill: only one it spawned, never itself', () => {
    const parent = mk('rl-p2')
    const child = mk('rl-k2', { parentId: parent.sessionId })
    const other = mk('rl-o2')
    expect(callerRefusal(parent, child, 'relaunch')).toBeUndefined()
    expect(callerRefusal(other, child, 'relaunch')).toBe('cannot relaunch rl-k2 — you can only relaunch sessions you spawned')
    expect(callerRefusal(child, child, 'relaunch')).toBe('cannot relaunch rl-k2 — you can only relaunch sessions you spawned')
  })
})
