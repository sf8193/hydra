// End-to-end progress-log writer: permissions (0700/0600), `for` stamping, operator answers, no-op silence, error swallowing and retention.
import type { ThreadMetadata } from '../../sessions/registry.js'
import { describe, test, expect, beforeEach, afterEach, setSystemTime } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from '../../infra/config.js'
import * as hydraConfig from '../../infra/hydra-config.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { _resetProgressLogForTesting, pruneProgressLog } from '../../infra/progress-log.js'
import { markOperatorWrote } from '../../infra/home-status.js'
import { applyProgress } from '../../app/progress.js'
import { _unbindProgressLogForTesting, bindProgressLog } from '../../app/progress-log.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { keepEndedProgress } from '../../sessions/ended-progress.js'
import { keepThreadLinks } from '../../sessions/thread-links.js'
import { progressLogDir, type ProgressEntry } from '../../shared/progress-log.js'
import { EMPTY_CONFIG } from '../../config/load.js'

const DIR = progressLogDir(STATE_DIR)
const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 25, 19, 0, 0)
const day = (n: number) => new Date(NOW - n * DAY).toISOString().slice(0, 10)
const names = () => (existsSync(DIR) ? readdirSync(DIR).sort() : [])
const keep = (days?: number) => _setHydraConfigForTesting({ ...EMPTY_CONFIG, ...(days && { events: { keepDays: days } }) })

function makeSession(id: string, name: string, over: Partial<SessionInfo> = {}): SessionInfo {
  const s = {
    sessionId: id,
    tmuxName: name,
    threadId: `thread-${id}`,
    topic: 'work',
    createdAt: NOW,
    lastActive: NOW,
    listening: false,
    engine: 'claude' as const,
    sessionType: 'thread_owner' as const,
    lastOperatorMessageAt: 0,
    adapter: { isConnected: () => true, liveness: () => 'alive' } as any,
    ...over,
  } as SessionInfo
  registry.set(id, s)
  return s
}

const apply = (s: SessionInfo, progress: Record<string, unknown> | null) => applyProgress(s, progress as Parameters<typeof applyProgress>[1])

function readEntries(at = NOW): ProgressEntry[] {
  const file = join(DIR, `${new Date(at).toISOString().slice(0, 10)}.jsonl`)
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as ProgressEntry)
}

beforeEach(() => {
  setSystemTime(NOW)
  rmSync(DIR, { recursive: true, force: true })
  _resetProgressLogForTesting()
  _unbindProgressLogForTesting()
  keep()
  for (const id of [...registry.sessions.keys()]) registry.delete(id)
  for (const id of [...threadRegistry.threads.keys()]) threadRegistry.threads.delete(id)
  bindProgressLog()
})

afterEach(() => {
  setSystemTime()
  _unbindProgressLogForTesting()
  rmSync(DIR, { recursive: true, force: true })
  _setHydraConfigForTesting(undefined)
  for (const id of [...registry.sessions.keys()]) registry.delete(id)
  for (const id of [...threadRegistry.threads.keys()]) threadRegistry.threads.delete(id)
})

describe('recording progress changes', () => {
  test('writes 0700 directory and 0600 day files with one JSON line per change', () => {
    const s = makeSession('s1', 'alpha')
    applyProgress(s, { in_flight: 'coding', next: 'Fix parser', needs_you: [], holder: 'me', phase: 'fixing' })
    const file = join(DIR, `${day(0)}.jsonl`)
    expect(statSync(DIR).mode & 0o777).toBe(0o700)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readEntries()).toMatchObject([
      { ts: '2026-12-25T19:00:00.000Z', session: 'alpha', session_id: 's1', thread_id: 'thread-s1', key: 'alpha', turn: true, holder: { to: 'me' }, phase: { to: ['fixing'] }, move: { to: 'Fix parser' } },
    ])
  })

  test('stamps `for` on a builder turn from live ancestor overviews under authority, ignoring second items, dead ancestors and non-ancestors', () => {
    const lead = makeSession('lead', 'lead')
    const dead = makeSession('dead', 'dead', { deadAt: NOW - 1000, adapter: { isConnected: () => false, liveness: () => 'dead' } as any })
    const other = makeSession('other', 'other')
    const alpha = makeSession('alpha', 'alpha', { parentId: 'lead' })

    apply(lead, {
      in_flight: 'coordinating', next: 'Watch builders', needs_you: [], holder: 'me',
      overview: {
        items: [
          { key: 'CASE-42', name: 'Checkout', builder: 'alpha', move: 'Investigate' },
          { key: 'CASE-43', name: 'Second', builder: 'alpha', move: 'Also on alpha' },
        ],
      },
    })
    apply(dead, {
      in_flight: 'old', next: 'Old', needs_you: [], holder: 'me',
      overview: { items: [{ key: 'CASE-DEAD', builder: 'alpha', move: 'Old' }] },
    })
    apply(other, {
      in_flight: 'unrelated', next: 'Other', needs_you: [], holder: 'me',
      overview: { items: [{ key: 'CASE-OTHER', builder: 'alpha', move: 'Not ancestor' }] },
    })

    setSystemTime(NOW + 60_000)
    applyProgress(alpha, { in_flight: 'patching', next: 'Review PR #42', needs_you: [], holder: 'you', phase: 'fixed' })

    const alphaLines = readEntries().filter(e => e.session === 'alpha')
    expect(alphaLines).toHaveLength(1)
    expect(alphaLines[0]).toMatchObject({
      session: 'alpha',
      key: 'alpha',
      turn: true,
      for: [{ session: 'lead', key: 'CASE-42' }],
      holder: { to: 'you' },
      phase: { to: ['fixed'] },
      move: { to: 'Review PR #42' },
    })
  })

  // Guards: a merge writing the web page's extra fields into the files of a hydra that has no page.
  test('where hydra draws no chat, the records keep no question, message, link or start time', () => {
    const a = makeSession('alpha', 'alpha')
    applyProgress(a, { in_flight: 'ready', next: 'Merge it?', needs_you: [], holder: 'you' })
    setSystemTime(NOW + 60_000)
    markOperatorWrote(a, Date.now(), { id: 'm1', sentAt: Date.now() })
    applyProgress(a, { in_flight: 'merging', next: 'Watch', needs_you: [], holder: 'me' })
    const thread = {} as ThreadMetadata
    keepEndedProgress([], thread, a, Date.now())
    keepThreadLinks(thread, { artifacts: ['https://github.com/o/r/pull/1'] })
    const kept = JSON.stringify([readEntries(), a.progress, thread])
    expect(kept).toContain('"answered":true')
    expect(kept).not.toMatch(/"(asks|askedAt|message|links|inFlightSeen)"/)
  })

  test('operator answer logs answered: true once per "you" turn with `for`, and resets standing holder for the next update', () => {
    const lead = makeSession('lead', 'lead')
    const alpha = makeSession('alpha', 'alpha', { parentId: 'lead' })
    apply(lead, {
      in_flight: 'coordinating', next: 'Watch', needs_you: [], holder: 'me',
      overview: { items: [{ key: 'CASE-42', builder: 'alpha', move: 'Wait' }] },
    })

    applyProgress(alpha, { in_flight: 'ready', next: 'Approve PR #42', needs_you: [], holder: 'you', phase: 'fixed' })
    setSystemTime(NOW + 120_000)
    markOperatorWrote(alpha)
    // A second operator message before the next progress writes nothing.
    setSystemTime(NOW + 180_000)
    markOperatorWrote(alpha)

    // Next progress asking the operator AGAIN emits holder: { to: 'you' } cleanly.
    setSystemTime(NOW + 240_000)
    applyProgress(alpha, { in_flight: 'follow-up', next: 'Confirm deploy', needs_you: [], holder: 'you', phase: 'fixed' })

    setSystemTime(NOW + 300_000)
    markOperatorWrote(alpha)

    // Moving back to "me" after an answer emits holder: { to: 'me' } (no duplicate from: 'you').
    setSystemTime(NOW + 360_000)
    applyProgress(alpha, { in_flight: 'deploying', next: 'Watch rollout', needs_you: [], holder: 'me', phase: 'fixed' })

    const alphaLines = readEntries().filter(e => e.session === 'alpha')
    expect(alphaLines).toEqual([
      expect.objectContaining({ ts: '2026-12-25T19:00:00.000Z', turn: true, for: [{ session: 'lead', key: 'CASE-42' }], holder: { to: 'you' }, move: { to: 'Approve PR #42' } }),
      expect.objectContaining({ ts: '2026-12-25T19:02:00.000Z', turn: true, answered: true, for: [{ session: 'lead', key: 'CASE-42' }], holder: { from: 'you' } }),
      expect.objectContaining({ ts: '2026-12-25T19:04:00.000Z', turn: true, for: [{ session: 'lead', key: 'CASE-42' }], holder: { to: 'you' }, move: { from: 'Approve PR #42', to: 'Confirm deploy' } }),
      expect.objectContaining({ ts: '2026-12-25T19:05:00.000Z', turn: true, answered: true, for: [{ session: 'lead', key: 'CASE-42' }], holder: { from: 'you' } }),
      expect.objectContaining({ ts: '2026-12-25T19:06:00.000Z', turn: true, for: [{ session: 'lead', key: 'CASE-42' }], holder: { to: 'me' }, move: { from: 'Confirm deploy', to: 'Watch rollout' } }),
    ])
  })

  test('markOperatorWrote writes nothing when holder is not "you" or there is no progress', () => {
    const s = makeSession('s1', 'alpha')
    markOperatorWrote(s)
    applyProgress(s, { in_flight: 'working', next: 'Finish', needs_you: [], holder: 'me' })
    const countBefore = readEntries().length
    setSystemTime(NOW + 60_000)
    markOperatorWrote(s)
    expect(readEntries()).toHaveLength(countBefore)
  })

  test('progress: null, identical re-send, restart prune, /clear, and handoff repeating prior state write nothing', () => {
    const thread = { threadId: 'thread-h', topic: 'handoff', respawnCount: 0, createdAt: NOW, lastActive: NOW, totalMessages: 0, sessionHistory: [] }
    threadRegistry.threads.set('thread-h', thread)

    const s1 = makeSession('s1', 'alpha', { threadId: 'thread-h' })
    apply(s1, {
      in_flight: 'working', next: 'Run tests', needs_you: [], holder: 'me', phase: 'fixing',
      overview: { items: [{ key: 'CASE-1', move: 'Fix bug', holder: 'me', phase: 'fixing' }] },
    })
    const initialCount = readEntries().length
    expect(initialCount).toBe(2)

    // progress: null keeps prior state and writes nothing
    expect(apply(s1, null).kind).toBe('keep')
    expect(readEntries()).toHaveLength(initialCount)

    // Re-sending identical item and turn (even with new in_flight) writes nothing
    setSystemTime(NOW + 60_000)
    apply(s1, {
      in_flight: 'still working on tests', next: 'Run tests', needs_you: [], holder: 'me', phase: 'fixing',
      overview: { items: [{ key: 'CASE-1', move: 'Fix bug', holder: 'me', phase: 'fixing' }] },
    })
    expect(readEntries()).toHaveLength(initialCount)

    // Daemon restart prune writes nothing
    pruneProgressLog(NOW + 120_000)
    expect(readEntries()).toHaveLength(initialCount)

    // /clear resets conversation state without calling applyProgress -> writes nothing
    s1.claudeSessionId = undefined
    expect(readEntries()).toHaveLength(initialCount)

    // Handoff: endedProgress saved on thread, successor starts and repeats same turn + overview -> writes nothing
    keepEndedProgress(threadRegistry.threads.values(), thread, s1, NOW + 180_000)
    registry.delete('s1')
    const s2 = makeSession('s2', 'alpha', { threadId: 'thread-h' })
    expect(readEntries()).toHaveLength(initialCount)

    setSystemTime(NOW + 240_000)
    apply(s2, { in_flight: 'resumed', next: 'Run tests', needs_you: [], holder: 'me', phase: 'fixing' })
    expect(readEntries()).toHaveLength(initialCount)

    setSystemTime(NOW + 300_000)
    apply(s2, {
      in_flight: 'resumed', next: 'Run tests', needs_you: [], holder: 'me', phase: 'fixing',
      overview: { items: [{ key: 'CASE-1', move: 'Fix bug', holder: 'me', phase: 'fixing' }] },
    })
    expect(readEntries()).toHaveLength(initialCount)
  })

  test('renamed key writes one removed and one new; newlines in move text stay one valid JSON line', () => {
    const s = makeSession('s1', 'lead')
    apply(s, {
      in_flight: 'tracking', next: 'Track', needs_you: [], holder: 'me',
      overview: { items: [{ key: 'CASE-A', move: 'First\nline', holder: 'you' }] },
    })
    setSystemTime(NOW + 60_000)
    apply(s, {
      in_flight: 'tracking', next: 'Track', needs_you: [], holder: 'me',
      overview: { items: [{ key: 'CASE-B', move: 'First\nline', holder: 'you' }] },
    })
    const raw = readFileSync(join(DIR, `${day(0)}.jsonl`), 'utf8').trim().split('\n')
    expect(raw).toHaveLength(4) // turn + CASE-A new, then CASE-B new + CASE-A removed
    const entries = raw.map(l => JSON.parse(l) as ProgressEntry)
    expect(entries.slice(2)).toMatchObject([
      { key: 'CASE-B', holder: { from: 'new', to: 'you' }, move: { to: 'First line' } },
      { key: 'CASE-A', holder: { from: 'you', to: 'removed' } },
    ])
  })

  test('handoff after an answered "you" turn does not carry stale holder "you" into the successor', () => {
    const thread = { threadId: 'thread-ans', topic: 'handoff', respawnCount: 0, createdAt: NOW, lastActive: NOW, totalMessages: 0, sessionHistory: [] }
    threadRegistry.threads.set('thread-ans', thread)

    const s1 = makeSession('s1', 'alpha', { threadId: 'thread-ans' })
    apply(s1, { in_flight: 'waiting', next: 'Approve PR', needs_you: [], holder: 'you', phase: 'fixed' })
    setSystemTime(NOW + 60_000)
    markOperatorWrote(s1)

    // Predecessor ends after operator answered; keepEndedProgress stores standing progress (no holder: 'you').
    keepEndedProgress(threadRegistry.threads.values(), thread, s1, NOW + 120_000)
    registry.delete('s1')
    const s2 = makeSession('s2', 'alpha', { threadId: 'thread-ans' })

    setSystemTime(NOW + 180_000)
    apply(s2, { in_flight: 'continuing', next: 'Merge PR', needs_you: [], holder: 'me', phase: 'fixed' })

    expect(readEntries().map(e => ({ sid: e.session_id, answered: e.answered, holder: e.holder }))).toEqual([
      { sid: 's1', answered: undefined, holder: { to: 'you' } },
      { sid: 's1', answered: true, holder: { from: 'you' } },
      { sid: 's2', answered: undefined, holder: { to: 'me' } },
    ])
  })

  test('clock step-back in markOperatorWrote never re-opens an answered "you" turn', () => {
    const s = makeSession('s1', 'alpha')
    apply(s, { in_flight: 'waiting', next: 'Approve PR', needs_you: [], holder: 'you' })
    setSystemTime(NOW + 60_000)
    markOperatorWrote(s)
    // Clock steps back before the progress timestamp; lastOperatorMessageAt stays monotonic.
    setSystemTime(NOW - 60_000)
    markOperatorWrote(s)
    setSystemTime(NOW + 120_000)
    markOperatorWrote(s)
    expect(readEntries().filter(e => e.answered)).toHaveLength(1)
  })

  test('a failed write is swallowed, logged once, and never blocks applyProgress', () => {
    mkdirSync(join(DIR, '..'), { recursive: true })
    writeFileSync(DIR, 'blocking file where progress dir should be')
    const s = makeSession('s1', 'alpha')
    const errs: string[] = []
    const real = process.stderr.write
    process.stderr.write = ((msg: string) => { errs.push(msg); return true }) as any
    try {
      const r1 = applyProgress(s, { in_flight: 'a', next: 'Step 1', needs_you: [], holder: 'me' })
      const r2 = applyProgress(s, { in_flight: 'b', next: 'Step 2', needs_you: [], holder: 'you' })
      expect(r1.kind).toBe('set')
      expect(r2.kind).toBe('set')
      expect(s.progress?.next).toBe('Step 2')
    } finally {
      process.stderr.write = real
      rmSync(DIR, { force: true })
    }
    expect(errs.filter(l => l.includes('progress log'))).toHaveLength(1)
  })
})

describe('retention via [events] keep_days', () => {
  const seed = () => {
    mkdirSync(DIR, { recursive: true, mode: 0o700 })
    for (const n of [0, 1, 29, 30, 31, 90]) writeFileSync(join(DIR, `${day(n)}.jsonl`), '{}\n', { mode: 0o600 })
    writeFileSync(join(DIR, 'notes.txt'), 'keep me')
  }

  test('defaults to 30 days and respects [events] keep_days', () => {
    seed()
    pruneProgressLog(NOW)
    expect(names()).toEqual([`${day(30)}.jsonl`, `${day(29)}.jsonl`, `${day(1)}.jsonl`, `${day(0)}.jsonl`, 'notes.txt'].sort())

    keep(2)
    pruneProgressLog(NOW)
    expect(names().filter(n => n.endsWith('.jsonl'))).toEqual([`${day(1)}.jsonl`, `${day(0)}.jsonl`].sort())
    expect(names()).toContain('notes.txt')
  })

  test('nothing is deleted while hydra.toml has not loaded', () => {
    seed()
    _setHydraConfigForTesting(undefined)
    writeFileSync(join(STATE_DIR, 'hydra.toml'), 'not = = valid toml')
    const real = process.stderr.write
    process.stderr.write = (() => true) as any
    try {
      hydraConfig.startHydraConfig({ alert: async () => true })
      expect(hydraConfig.hydraConfigLoadedOk()).toBe(false)
      pruneProgressLog(NOW)
      expect(names()).toContain(`${day(90)}.jsonl`)
    } finally {
      hydraConfig.stopHydraConfig()
      process.stderr.write = real
      rmSync(join(STATE_DIR, 'hydra.toml'), { force: true })
    }
  })

  test('sweeps on UTC day rollover, not on clock step-back', () => {
    seed()
    const s = makeSession('s1', 'alpha')
    applyProgress(s, { in_flight: 'a', next: 'Step 1', needs_you: [], holder: 'me' })
    expect(names()).not.toContain(`${day(31)}.jsonl`)

    writeFileSync(join(DIR, `${day(60)}.jsonl`), '{}\n')
    setSystemTime(NOW - 2 * DAY)
    applyProgress(s, { in_flight: 'b', next: 'Step 2', needs_you: [], holder: 'me' })
    expect(names()).toContain(`${day(60)}.jsonl`)

    setSystemTime(NOW + DAY)
    applyProgress(s, { in_flight: 'c', next: 'Step 3', needs_you: [], holder: 'me' })
    expect(names()).not.toContain(`${day(60)}.jsonl`)
  })
})
