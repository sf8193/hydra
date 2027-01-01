// "Ended" is written by two functions that pair: markDead stamps `deadAt` on the record and `endedAt` on its history entry;
// markRevived clears both. A boot that finds a session alive does the same for its entry.
import { describe, expect, test } from 'bun:test'
import { SessionRegistry, ThreadRegistry, markDead, markRevived, registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'

const threadsIn = (): ThreadRegistry => {
  const threads = new ThreadRegistry()
  const t = threads as unknown as { persist: () => void; threadsFile: string }
  t.persist = () => {}
  t.threadsFile = '/nonexistent/threads.json'
  return threads
}
const recordOf = (sessionId: string, threadId: string, extra: Partial<SessionInfo> = {}): SessionInfo =>
  ({ sessionId, tmuxName: sessionId, topic: 't', threadId, createdAt: 1, lastActive: 1, sessionType: 'thread_owner', engine: 'claude', ...extra }) as SessionInfo

describe('a session found alive at boot has an open history entry', () => {
  test('an entry a death closed is reopened when its session is alive again', () => {
    const threads = threadsIn()
    threads.recordSpawn('th-1', { topic: 't', respawnCount: 0, sessionId: 's-1', tmuxName: 'one', originType: 'spawn', label: undefined, engine: 'claude' })
    threads.closeHistoryEntry('th-1', { sessionId: 's-1', messageCount: 4 } as SessionInfo)
    expect(threads.get('th-1')!.sessionHistory[0].endedAt).toBeNumber()
    threads.boot({ values: () => [recordOf('s-1', 'th-1')][Symbol.iterator]() } as unknown as SessionRegistry)
    expect(threads.get('th-1')!.sessionHistory[0].endedAt).toBeUndefined()
  })

  test('a session dead at boot keeps its entry closed, at the stamp', () => {
    const threads = threadsIn()
    threads.recordSpawn('th-2', { topic: 't', respawnCount: 0, sessionId: 's-2', tmuxName: 'two', originType: 'spawn', label: undefined, engine: 'claude' })
    threads.boot({ values: () => [recordOf('s-2', 'th-2', { deadAt: 7 })][Symbol.iterator]() } as unknown as SessionRegistry)
    expect(threads.get('th-2')!.sessionHistory[0].endedAt).toBe(7)
  })

  // Guards: Home's Recent blank for a session that died across a restart, where only the runtime close copied what it said it did.
  test('a session dead at boot leaves what it said it did on its thread', () => {
    const threads = threadsIn()
    threads.recordSpawn('th-3', { topic: 't', respawnCount: 0, sessionId: 's-3', tmuxName: 'three', originType: 'spawn', label: undefined, engine: 'claude' })
    threads.boot({ values: () => [recordOf('s-3', 'th-3', { deadAt: 9, description: 'Fixed the retry loop' })][Symbol.iterator]() } as unknown as SessionRegistry)
    expect(threads.get('th-3')!.description).toBe('Fixed the retry loop')
  })
})

describe('markRevived', () => {
  test('clears the death on the record and on its entry, so a later kill closes the entry whole', () => {
    threadRegistry.recordSpawn('th-r', { topic: 't', respawnCount: 0, sessionId: 's-r', tmuxName: 'revive-r', originType: 'spawn', label: undefined, engine: 'codex' })
    const info = recordOf('s-r', 'th-r', { engine: 'codex' })
    registry.set(info.sessionId, info)
    markDead(info, 'died from crash')
    const entry = () => threadRegistry.get('th-r')!.sessionHistory[0]
    expect(info.deadAt).toBeNumber()
    expect(entry().endedAt).toBeNumber()

    markRevived(info)
    expect(info.deadAt).toBeUndefined()
    expect(entry().endedAt).toBeUndefined()

    threadRegistry.closeHistoryEntry('th-r', { sessionId: 's-r', messageCount: 9 } as SessionInfo)
    expect(entry()).toMatchObject({ messageCount: 9 })
    expect(entry().endedAt).toBeNumber()
  })
})
