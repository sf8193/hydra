import { describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { changesSince, fleetNow } from '../../app/web-fleet.js'
import { reportUsage, _setUsageAlertsIO, _resetUsageAlertsIO } from '../../app/usage-alerts.js'
import { resolveEngine } from '../../sessions/engine-instances.js'
import { STATE_DIR } from '../../infra/config.js'
import { progressDayFile, type ProgressEntry } from '../../shared/progress-log.js'
import { arrived, lanesOf, LEFT_MS } from '../../shared/web-fleet.js'

const at = (h: number) => Date.UTC(2026, 0, 1, h)
const line = (h: number, extra: Partial<ProgressEntry>, id = 'a'): ProgressEntry =>
  ({ ts: new Date(at(h)).toISOString(), session: id, session_id: id, thread_id: `t-${id}`, key: id, turn: true, ...extra })

describe('lanesOf', () => {
  // Guards: waiting time miscounted: a turn carried from yesterday, an answer, and a line that changes no holder.
  test('carries the turn into the day and ends the wait at the answer', () => {
    const { lanes } = lanesOf([
      line(1, { holder: { to: 'you' } }),
      line(4, { move: { to: 'still asking' } }),
      line(5, { answered: true, holder: { from: 'you' } }),
    ], at(3), at(8), () => undefined)
    expect(lanes[0]!.segments).toEqual([{ state: 'you', from: at(3), to: at(5) }, { state: 'working', from: at(5), to: at(8) }])
    expect(lanes[0]!.waitedMs).toBe(2 * 3_600_000)
  })
  // Guards: the wait vanishing for a successor that only repeated "on you", which logs no line until it is answered.
  test('draws the wait an answer ends where no line began it', () => {
    const { lanes } = lanesOf([line(5, { answered: true, askedAt: at(4), holder: { from: 'you' } })], at(3), at(8), () => undefined)
    expect(lanes[0]!.waitedMs).toBe(3_600_000)
  })
  // Guards: the same wait vanishing when the session moves on by itself.
  test('draws the wait a session leaves unanswered where no line began it', () => {
    const { lanes } = lanesOf([line(6, { askedAt: at(4), holder: { from: 'you', to: 'me' } })], at(3), at(8), () => undefined)
    expect(lanes[0]!.segments).toEqual([{ state: 'you', from: at(4), to: at(6) }, { state: 'working', from: at(6), to: at(8) }])
  })
  // Guards: a session that died holding "you" counting as waiting until now.
  test('stops where the session stopped, or at its last line when hydra does not know', () => {
    const lines = [line(4, { holder: { to: 'you' } }), line(4, { holder: { to: 'you' } }, 'b')]
    const { lanes } = lanesOf(lines, at(3), at(9), e => e.session_id === 'a' ? at(6) : 'unknown')
    expect(lanes.map(l => [l.name, l.waitedMs])).toEqual([['a', 2 * 3_600_000]])
  })
})

describe('arrived', () => {
  // Guards: a reload wiping the unread stretch, or a second absence moving its start forward.
  test('keeps the stretch from the first time away until it is read', () => {
    const left = arrived({ seen: 0 }, LEFT_MS)
    expect(left).toEqual({ seen: LEFT_MS, from: 0, to: LEFT_MS })
    expect(arrived(left, LEFT_MS + 1)).toEqual({ seen: LEFT_MS + 1, from: 0, to: LEFT_MS })
    expect(arrived(left, 3 * LEFT_MS)).toEqual({ seen: 3 * LEFT_MS, from: 0, to: 3 * LEFT_MS })
  })
})

// Guards: one session listed once per line, and a bare name with nothing said of it.
test('since lists each changed session once, with words or not at all', () => {
  const dir = join(STATE_DIR, 'progress')
  mkdirSync(dir, { recursive: true })
  const now = Date.now()
  const entry = (session: string, extra: Partial<ProgressEntry>) => JSON.stringify({ ts: new Date(now).toISOString(), session, session_id: session, thread_id: '1', key: 'PR 1', ...extra })
  writeFileSync(progressDayFile(STATE_DIR, now), `${entry('ash', { move: { to: 'Merge it' } })}\n${entry('ash', {})}\n${entry('elm', {})}\n${entry('oak', { answered: true })}\n`)
  try {
    expect(changesSince(now - 1000).changes.map(c => [c.name, c.text])).toEqual([['ash', 'Merge it'], ['oak', 'answered']])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// Guards: a browser's garbled time throwing, or reading days without end.
test('since takes any number', () => {
  for (const from of [NaN, -Infinity, 9e15]) expect(changesSince(from).changes).toEqual([])
  expect(() => changesSince(0)).not.toThrow()
})

// Guards: Claude's or an engine's quota read and never put on the page.
test('the limits drawn include what an engine reads of its own', () => {
  const agy = resolveEngine('agy'), line = { label: 'Antigravity subscription, weekly', left: 0, at: 0 }, real = agy.limits
  Object.assign(agy, { limits: () => [line] })
  _setUsageAlertsIO({ send: () => {}, log: () => {}, now: () => 1, relativeTime: () => undefined, load: () => ({}), save: () => {} })
  reportUsage({ kind: 'five_hour', percentUsed: 40, source: 'claude' })
  try { expect(fleetNow().limits).toEqual([{ label: 'Claude, 5-hour', left: 60, at: 1 }, line]) } finally { Object.assign(agy, { limits: real }); _resetUsageAlertsIO() }
})
