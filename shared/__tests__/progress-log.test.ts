// Pure progress-log logic: diffing two progresses, stamping followed items, single-line JSON serialization, query matching and formatting.
import { describe, test, expect } from 'bun:test'
import {
  answeredChange,
  followedItemsFor,
  formatProgressTable,
  matchesProgress,
  parseProgressEntry,
  parseSince,
  progressChanges,
  progressEntryLine,
  type ProgressEntry,
} from '../progress-log.js'

const NOW = Date.UTC(2026, 11, 25, 19, 10, 0)
const META = { session: 'alpha', sessionId: 'sid-1', threadId: 'tid-1' }

describe('progressChanges', () => {
  test('first progress emits the session turn and any overview items', () => {
    const out = progressChanges('alpha', undefined, {
      holder: 'me',
      next: 'Run unit tests',
      nextUrl: 'https://example.com/pr/1',
      phase: ['fixing'],
      overview: {
        items: [{ key: 'CASE-1', name: 'Checkout', label: 'PR #1', phase: ['fixing'], builder: 'beta', move: 'Patch retry', holder: 'me', seen: NOW }],
      },
    })
    expect(out).toEqual([
      { key: 'alpha', turn: true, holder: { to: 'me' }, phase: { to: ['fixing'] }, move: { to: 'Run unit tests' }, move_url: 'https://example.com/pr/1' },
      { key: 'CASE-1', name: 'Checkout', builder: 'beta', holder: { from: 'new', to: 'me' }, phase: { to: ['fixing'] }, label: { to: 'PR #1' }, move: { to: 'Patch retry' } },
    ])
  })

  test('an identical update or one changing only unlogged fields writes nothing', () => {
    const state = {
      holder: 'me' as const,
      next: 'Watch CI',
      phase: ['fixing' as const],
      overview: {
        items: [{ key: 'CASE-1', name: 'Checkout', label: 'PR #1', phase: ['fixing' as const], move: 'Wait for checks', holder: 'me' as const, seen: NOW }],
      },
    }
    expect(progressChanges('alpha', state, state)).toEqual([])
  })

  test('phase and label change independently, including two-track phases', () => {
    const was = {
      holder: 'me' as const,
      next: 'Verify fix',
      phase: ['fixing' as const, 'deciding' as const],
      overview: {
        items: [{ key: 'CASE-1', label: 'PR #1', phase: ['fixing' as const], move: 'Verify fix', holder: 'me' as const, seen: NOW }],
      },
    }
    const now = {
      holder: 'me' as const,
      next: 'Verify fix',
      phase: ['fixed' as const, 'deciding' as const],
      overview: {
        items: [{ key: 'CASE-1', label: 'PR #2', phase: ['fixing' as const], move: 'Verify fix', holder: 'me' as const, seen: NOW }],
      },
    }
    expect(progressChanges('alpha', was, now)).toEqual([
      { key: 'alpha', turn: true, phase: { from: ['fixing', 'deciding'], to: ['fixed', 'deciding'] } },
      { key: 'CASE-1', label: { from: 'PR #1', to: 'PR #2' } },
    ])
  })

  test('a renamed item key is one removed and one new', () => {
    const was = { holder: 'me' as const, next: 'Track cases', overview: { items: [{ key: 'OLD-1', move: 'Check logs', holder: 'you' as const, seen: NOW }] } }
    const now = { holder: 'me' as const, next: 'Track cases', overview: { items: [{ key: 'NEW-1', move: 'Check logs', holder: 'you' as const, seen: NOW }] } }
    expect(progressChanges('lead', was, now)).toEqual([
      { key: 'NEW-1', holder: { from: 'new', to: 'you' }, move: { to: 'Check logs' } },
      { key: 'OLD-1', holder: { from: 'you', to: 'removed' } },
    ])
  })

  test('an item with a builder and no holder uses { external: builder } and carries builder', () => {
    const now = { holder: 'me' as const, next: 'Coordinate', overview: { items: [{ key: 'CASE-42', builder: 'alpha', move: 'Investigate', seen: NOW }] } }
    expect(progressChanges('lead', { holder: 'me', next: 'Coordinate' }, now)).toEqual([
      { key: 'CASE-42', builder: 'alpha', holder: { from: 'new', to: { external: 'alpha' } }, move: { to: 'Investigate' } },
    ])
  })
})

describe('followedItemsFor', () => {
  test('matches the board rule: first following item on sessions above by authority only', () => {
    const sessions = [
      {
        sessionId: 'gp', name: 'grand',
        items: [{ key: 'CASE-GP', builder: 'alpha', move: 'Track', seen: NOW }],
      },
      {
        sessionId: 'lead', name: 'lead', parentId: 'gp',
        items: [
          { key: 'CASE-TYPED', builder: 'alpha', holder: 'you' as const, move: 'Approve', seen: NOW },
          { key: 'CASE-42', builder: 'alpha', move: 'Fix bug', seen: NOW },
          { key: 'CASE-43', builder: 'alpha', move: 'Second item on alpha', seen: NOW },
        ],
      },
      {
        sessionId: 'sib', name: 'sibling', parentId: 'gp',
        items: [{ key: 'CASE-SIB', builder: 'alpha', move: 'Not an ancestor', seen: NOW }],
      },
      { sessionId: 'alpha', name: 'alpha', parentId: 'lead' },
    ]
    expect(followedItemsFor({ sessionId: 'alpha', name: 'alpha' }, sessions)).toEqual([
      { session: 'grand', key: 'CASE-GP' },
      { session: 'lead', key: 'CASE-42' },
    ])
  })

  test('an explicit holder naming the builder itself also follows, as on the board; a disowned builder has none', () => {
    const sessions = [
      { sessionId: 'lead', name: 'lead', items: [{ key: 'CASE-42', builder: 'alpha', holder: { external: 'alpha' }, move: 'Fix', seen: NOW }] },
      { sessionId: 'alpha', name: 'alpha', parentId: 'lead' },
      { sessionId: 'disowned', name: 'beta' },
    ]
    expect(followedItemsFor({ sessionId: 'alpha', name: 'alpha' }, sessions)).toEqual([{ session: 'lead', key: 'CASE-42' }])
    expect(followedItemsFor({ sessionId: 'disowned', name: 'beta' }, [
      { sessionId: 'lead', name: 'lead', items: [{ key: 'CASE-9', builder: 'beta', move: 'Fix', seen: NOW }] },
      { sessionId: 'disowned', name: 'beta' },
    ])).toEqual([])
  })
})

describe('serialization, parsing and matching', () => {
  test('newlines, unicode line separators and very long names still produce one valid JSON line', () => {
    const line = progressEntryLine(
      { session: 'a'.repeat(120), sessionId: 'sid-1', threadId: 'tid-1' },
      { key: 'CASE-1', name: 'n'.repeat(200), move: { from: 'line1\nline2\u2028line3', to: 'next\r\nline\u2029end' } },
      NOW,
    )
    expect(line).not.toMatch(/[\r\n\u2028\u2029]/)
    const parsed = parseProgressEntry(line)
    expect(parsed).toMatchObject({
      ts: '2026-12-25T19:10:00.000Z',
      session: 'a'.repeat(120),
      key: 'CASE-1',
      move: { from: 'line1\nline2\u2028line3', to: 'next\r\nline\u2029end' },
    })
  })

  test('parseProgressEntry skips torn or invalid JSON', () => {
    expect(parseProgressEntry('')).toBeUndefined()
    expect(parseProgressEntry('{torn')).toBeUndefined()
    expect(parseProgressEntry('{"ts":123}')).toBeUndefined()
  })

  test('parseSince handles relative durations and ISO timestamps, rejecting date-only or bogus strings', () => {
    expect(parseSince('90m', NOW)).toBe(NOW - 90 * 60_000)
    expect(parseSince('2d', NOW)).toBe(NOW - 2 * 86_400_000)
    expect(parseSince('2026-12-25T18:00:00Z', NOW)).toBe(Date.UTC(2026, 11, 25, 18, 0, 0))
    expect(parseSince('2026-12-25', NOW)).toBeNull()
    expect(parseSince('soon', NOW)).toBeNull()
  })

  test('matchesProgress matches --key against key, case prefix and for[].key, and --holder against from/to including answered', () => {
    const entry: ProgressEntry = JSON.parse(progressEntryLine(META, { ...answeredChange('alpha'), for: [{ session: 'lead', key: 'CASE-42·2' }] }, NOW))
    expect(matchesProgress(entry, { key: 'CASE-42' })).toBe(true)
    expect(matchesProgress(entry, { key: 'case-42·2' })).toBe(true)
    expect(matchesProgress(entry, { key: 'CASE-42·1' })).toBe(false)
    expect(matchesProgress(entry, { holder: 'you' })).toBe(true)
    expect(matchesProgress(entry, { holder: 'me' })).toBe(false)
    expect(matchesProgress(entry, { session: 'ALPHA' })).toBe(true)
    expect(matchesProgress(entry, { session: 'lead' })).toBe(false)
  })

  test('formatProgressTable renders turn, for refs, answered and field deltas cleanly', () => {
    const lines = formatProgressTable([
      JSON.parse(progressEntryLine(META, { key: 'alpha', turn: true, for: [{ session: 'lead', key: 'CASE-42' }], phase: { from: ['fixing'], to: ['fixed'] }, holder: { from: 'me', to: 'you' }, move: { from: 'Patch', to: 'Approve PR #42' } }, NOW)),
      JSON.parse(progressEntryLine(META, { ...answeredChange('alpha'), for: [{ session: 'lead', key: 'CASE-42' }] }, NOW + 60_000)),
    ])
    expect(lines[0]).toContain('2026-12-25 19:10:00Z')
    expect(lines[0]).toContain('(turn) [for lead:CASE-42]')
    expect(lines[0]).toContain('holder: me → you')
    expect(lines[0]).toContain('phase: fixing → fixed')
    expect(lines[1]).toContain('holder: you (answered)')
  })
})
