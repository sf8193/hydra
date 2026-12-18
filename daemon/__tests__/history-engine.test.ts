import { describe, test, expect } from 'bun:test'
import { registry, SessionRegistry, ThreadRegistry, type SessionInfo, type ThreadSessionEntry } from '../../sessions/registry.js'
import { recoveryEngine } from '../../engines/history.js'
import { nothingSaved } from './loaded-registry.js'

const threadsIn = (): ThreadRegistry => {
  const threads = new ThreadRegistry(nothingSaved)
  const t = threads as unknown as { persist: () => void; writes: number }
  t.writes = 0
  t.persist = () => { t.writes++ }
  return threads
}
const sessionOf = (sessionId: string, threadId: string, extra: Partial<SessionInfo>): SessionInfo =>
  ({ sessionId, tmuxName: sessionId, topic: 't', threadId, createdAt: 1, lastActive: 1, sessionType: 'thread_owner', ...extra }) as SessionInfo

describe('the engine a history entry carries', () => {
  test('recordSpawn writes it, so a session killed or dead across a restart resumes on its own engine', async () => {
    for (const engine of ['claude', 'codex', 'agy', 'omp'] as const) {
      const threads = threadsIn()
      threads.recordSpawn(`th-${engine}`, { topic: 't', respawnCount: 0, sessionId: `s-${engine}`, tmuxName: engine, originType: 'spawn', label: undefined, engine })
      // The daemon restarts and the session's record is gone (a kill deletes it): only the history entry is left to say what ran.
      await threads.boot({ values: () => [][Symbol.iterator]() } as unknown as SessionRegistry)
      const entry = threads.get(`th-${engine}`)!.sessionHistory[0]
      expect(entry.engine).toBe(engine)
      expect(recoveryEngine(entry, undefined)).toBe(engine)
    }
  })

  test('an entry from before it was recorded is given one at load, once, and written back', async () => {
    const threads = threadsIn()
    const old = (sessionId: string, extra: Partial<ThreadSessionEntry> = {}) =>
      ({ sessionId, tmuxName: sessionId, originType: 'spawn', startedAt: 1, endedAt: 2, messageCount: 0, ...extra }) as ThreadSessionEntry
    ;(threads as unknown as { threads: Map<string, unknown> }).threads.set('th-old', {
      threadId: 'th-old', topic: 't', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0, parentChannelId: 'p',
      sessionHistory: [
        old('o-rec', { model: 'claude-opus-5-5' }),                // its record says agy: the record outranks the model
        old('o-agy', { model: 'gemini-3-pro' }),                   // no record: the model names the engine
        old('o-gpt', { model: 'gpt-5.1' }),                        // Codex, with no thread id
        old('o-codex-id', { codexThreadId: 'cx' }),                // no model: the id
        old('o-plain'),                                            // no evidence: Claude
        old('o-kept', { engine: 'omp' }),                          // already recorded: untouched
      ],
    })
    const before = (threads as unknown as { writes: number }).writes
    await threads.boot({ values: () => [sessionOf('o-rec', 'th-elsewhere', { engine: 'agy' })][Symbol.iterator]() } as unknown as SessionRegistry)
    expect(threads.get('th-old')!.sessionHistory.map(h => h.engine)).toEqual(['agy', 'agy', 'codex', 'codex', 'claude', 'omp'])
    expect((threads as unknown as { writes: number }).writes, 'the migration is written back').toBeGreaterThan(before)
  })

  test('a session found dead at boot closes its entry as a kill would, with its engine, ids, label and parent, so a later kill leaves it whole', async () => {
    const threads = threadsIn()
    threads.recordSpawn('th-dead', { topic: 't', respawnCount: 0, sessionId: 's-dead', tmuxName: 'dead', originType: 'spawn', label: undefined, engine: 'codex' })
    await threads.boot({ values: () => [sessionOf('s-dead', 'th-dead', { engine: 'codex', deadAt: 9, codexThreadId: 'cx-9', codexHomeName: 'home-9', parentId: 's-pm', claudeSessionId: 'cl-9', label: 'build' })][Symbol.iterator]() } as unknown as SessionRegistry)
    expect(threads.get('th-dead')!.sessionHistory[0]).toMatchObject({ endedAt: 9, endedAs: 'died from crash', hostDown: true, engine: 'codex', codexThreadId: 'cx-9', codexHomeName: 'home-9', parentId: 's-pm', claudeSessionId: 'cl-9', label: 'build' })
  })

  test('a legacy session found dead at boot, its parent gone, keeps the parent its entry already holds', async () => {
    const threads = threadsIn()
    threads.recordSpawn('th-held', { topic: 't', respawnCount: 0, sessionId: 's-held', tmuxName: 'held', originType: 'spawn', label: undefined, engine: 'claude' })
    threads.get('th-held')!.sessionHistory[0].parentId = 's-pm-gone'
    await threads.boot({ values: () => [sessionOf('s-held', 'th-held', { deadAt: 9, initiator: 'nobody-left' })][Symbol.iterator]() } as unknown as SessionRegistry)
    expect(threads.get('th-held')!.sessionHistory[0].parentId).toBe('s-pm-gone')
  })

  test('a legacy session found dead at boot keeps its name-matched parent on its entry', async () => {
    const threads = threadsIn()
    threads.recordSpawn('th-legacy', { topic: 't', respawnCount: 0, sessionId: 's-legacy', tmuxName: 'legacy', originType: 'spawn', label: undefined, engine: 'claude' })
    const pm = sessionOf('s-pm-legacy', 'th-pm-legacy', { tmuxName: 'fox-legacy' })
    registry.set(pm.sessionId, pm)
    try {
      await threads.boot({ values: () => [sessionOf('s-legacy', 'th-legacy', { deadAt: 9, initiator: 'fox-legacy', createdAt: 2 })][Symbol.iterator]() } as unknown as SessionRegistry)
      expect(threads.get('th-legacy')!.sessionHistory[0].parentId).toBe(pm.sessionId)
    } finally { registry.delete(pm.sessionId) }
  })

  test('a session found dead at boot closes its entry with its counts, and an entry boot makes from a record carries them', async () => {
    const threads = threadsIn()
    const tally = { owned: true, fromOwner: 1, sent: 2, toOwner: 1, toPeople: 0 }
    threads.recordSpawn('th-cnt', { topic: 't', respawnCount: 0, sessionId: 's-cnt', tmuxName: 'cnt', originType: 'spawn', label: undefined, engine: 'claude' })
    await threads.boot({ values: () => [sessionOf('s-cnt', 'th-cnt', { deadAt: 9, messageCount: 4, messageTally: tally }), sessionOf('s-new', 'th-new', { messageCount: 3, messageTally: tally })][Symbol.iterator]() } as unknown as SessionRegistry)
    expect(threads.get('th-cnt')!.sessionHistory[0]).toMatchObject({ endedAt: 9, messageCount: 4, messageTally: tally })
    expect(threads.get('th-new')!.sessionHistory[0]).toMatchObject({ messageCount: 3, messageTally: tally })
    expect(threads.get('th-new')!.sessionHistory[0].messageTally).not.toBe(tally)   // a copy
  })

  test('recordSpawn writes the Codex ids the launch returned', () => {
    const threads = threadsIn()
    threads.recordSpawn('th-cx', { topic: 't', respawnCount: 0, sessionId: 's-cx', tmuxName: 'cx', originType: 'spawn', label: undefined, engine: 'codex', codexThreadId: 'cx-1', codexHomeName: 'h-1' })
    expect(threads.get('th-cx')!.sessionHistory[0]).toMatchObject({ engine: 'codex', codexThreadId: 'cx-1', codexHomeName: 'h-1' })
  })

  test('an entry boot makes from a live record carries that record\'s engine', async () => {
    const threads = threadsIn()
    await threads.boot({ values: () => [sessionOf('b-omp', 'th-b', { engine: 'omp' })][Symbol.iterator]() } as unknown as SessionRegistry)
    expect(threads.get('th-b')!.sessionHistory[0].engine).toBe('omp')
  })
})
