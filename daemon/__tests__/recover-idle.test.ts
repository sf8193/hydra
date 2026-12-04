import { expect, test } from 'bun:test'
import { noteHeard, RECOVER_IDLE_MAX_MS, seedHeard, splitIdle } from '../../app/recover-idle.js'
import { threadRegistry, type SessionInfo } from '../../sessions/registry.js'

const at = (name: string, lastActive: number) => ({ tmuxName: name, lastActive } as SessionInfo)

test("a specialist's session always comes back, however long idle; anyone else's only if used within the limit before hydra stopped", () => {
  const stop = 1_000 * RECOVER_IDLE_MAX_MS
  const s = splitIdle([at('recon', stop - RECOVER_IDLE_MAX_MS - 1), at('recon2', stop - RECOVER_IDLE_MAX_MS - 0.9 * 3_600_000), at('uae-pm', stop - 10 * RECOVER_IDLE_MAX_MS), at('busy', stop - 60_000), at('edge', stop - RECOVER_IDLE_MAX_MS)], stop, i => i.tmuxName === 'uae-pm', i => `https://t/${i.tmuxName}`)
  expect(s.revive.map(i => i.tmuxName)).toEqual(['uae-pm', 'busy', 'edge'])
  expect(s.leftIdle.map(l => [l.info.tmuxName, l.idleH, l.threadUrl])).toEqual([['recon', 24, 'https://t/recon'], ['recon2', 24, 'https://t/recon2']])
})

test("a thread is in use from when it is made and each time a message reaches its session; a start into it does not move that", () => {
  const T = 'th-ri-heard'
  try {
    threadRegistry.recordSpawn(T, { topic: 't', respawnCount: 0, sessionId: 'ri-1', tmuxName: 'ri-1' } as any)
    const made = threadRegistry.get(T)!.lastHeard!
    expect(made).toBeGreaterThan(0)
    threadRegistry.get(T)!.lastHeard = 5
    threadRegistry.recordSpawn(T, { topic: 't', respawnCount: 1, sessionId: 'ri-2', tmuxName: 'ri-2' } as any)   // a revive's start
    expect(threadRegistry.get(T)!.lastHeard).toBe(5)
    noteHeard(T, 77)
    expect(threadRegistry.get(T)!.lastHeard).toBe(77)
    noteHeard(undefined, 88)   // main: no thread, nothing to mark
  } finally { threadRegistry.delete(T) }
})

test("a revive of a thread recorded before lastHeard existed keeps the clock it was judged by; one that has a stamp keeps that", () => {
  const old = 'th-ri-old', stamped = 'th-ri-stamped'
  try {
    threadRegistry.set(old, { threadId: old, sessionHistory: [] } as any)
    threadRegistry.set(stamped, { threadId: stamped, sessionHistory: [], lastHeard: 9 } as any)
    seedHeard([{ threadId: old, lastActive: 123 } as SessionInfo, { threadId: stamped, lastActive: 456 } as SessionInfo])
    expect(threadRegistry.get(old)!.lastHeard).toBe(123)
    expect(threadRegistry.get(stamped)!.lastHeard).toBe(9)
  } finally { threadRegistry.delete(old); threadRegistry.delete(stamped) }
})
