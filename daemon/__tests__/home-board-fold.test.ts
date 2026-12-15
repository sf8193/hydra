// The board's order and its fold (app/dashboard.ts buildBoard): what wants the operator first, then working, then idle, each by last
// activity; a session idle past LONG_IDLE_MS named on one line instead of a row.
import { describe, expect, test } from 'bun:test'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { LONG_IDLE_MS, type HomeStatus } from '../../shared/home-board.js'

type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
const NOW = 10 * LONG_IDLE_MS
const row = (name: string, status: HomeStatus, idleFor: number): Row => ({
  name, sessionId: name, emoji: '🦬', desc: name, lastActive: NOW - idleFor, status, actionable: false, url: `https://x.test/${name}`,
  oauthUrl: null, watches: [], contextLinks: [], artifacts: [], sessionType: 'thread_owner', openNeed: false, now: NOW,
})
const build = (rows: Row[], first?: string) => dashboardTest!.buildBoard(rows, 0, [], { at: NOW, first })

describe('the board fold', () => {
  test('idle a day exactly keeps its row; a minute more is named in the line instead', () => {
    const board = build([row('day', 'idle', LONG_IDLE_MS), row('dayplus', 'idle', LONG_IDLE_MS + 60_000)])
    expect(board.sessions.map(s => s.name)).toEqual(['day'])
    expect(board.longIdle).toEqual([{ name: 'dayplus', url: 'https://x.test/dayplus' }])
  })

  // Guards: a quiet board hiding the sessions that do want the operator: only idle, nothing asked, folds.
  test('a session that wants the operator, or is working, keeps its row however long since it was active', () => {
    const old = 9 * LONG_IDLE_MS
    const board = build([row('asks', 'needs_you', old), row('dead', 'disconnected', old), row('busy', 'working', old), row('dialog', 'plan_mode', old)])
    expect(board.sessions).toHaveLength(4)
    expect(board.longIdle).toEqual([])
  })

  test('folded sessions are named most recently active first', () => {
    const board = build([row('nine', 'idle', 9 * LONG_IDLE_MS), row('two', 'idle', 2 * LONG_IDLE_MS), row('five', 'idle', 5 * LONG_IDLE_MS)])
    expect(board.longIdle.map(s => s.name)).toEqual(['two', 'five', 'nine'])
  })

  test("a scoped board's own session stays first with its row, whatever its status and however long idle", () => {
    const board = build([row('asks', 'needs_you', 60_000), row('lead', 'idle', 3 * LONG_IDLE_MS), row('busy', 'working', 0)], 'lead')
    expect(board.sessions.map(s => s.name)).toEqual(['lead', 'asks', 'busy'])
    expect(board.longIdle).toEqual([])
  })
})

describe('the board order', () => {
  test('what wants the operator, then working, then idle; within each, most recently active first', () => {
    const board = build([
      row('idle-new', 'idle', 60_000), row('work-old', 'working', 3_600_000), row('asks', 'needs_you', 7_200_000),
      row('work-new', 'working', 0), row('login', 'login_required', 60_000), row('idle-old', 'idle', 3_600_000),
    ])
    expect(board.sessions.map(s => s.name)).toEqual(['login', 'asks', 'work-new', 'work-old', 'idle-new', 'idle-old'])
  })

  test('each row is aged from its last activity', () => {
    const board = build([row('a', 'idle', 30_000), row('b', 'idle', 2 * 3_600_000 + 5 * 60_000)])
    expect(board.sessions.map(s => s.age)).toEqual(['just now', '2h 5m ago'])
  })

  // Guards: a row that contradicts itself, an Idle chip beside a "Needs you" line the operator already answered.
  test('a need the operator answered leaves the row; an open one stays', () => {
    const progress = { inFlight: 'build', next: 'ship', needsYou: ['pick a name'], at: NOW - 60_000 }
    const labels = (openNeed: boolean) => build([{ ...row('s', openNeed ? 'needs_you' : 'idle', 0), progress, openNeed }])
      .sessions[0].progress!.fields.map(f => f.label)
    expect(labels(true)).toContain('Needs you')
    expect(labels(false)).not.toContain('Needs you')
    expect(labels(false).length).toBeGreaterThan(0)
  })
})
