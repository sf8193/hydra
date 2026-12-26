import { describe, expect, test } from 'bun:test'
import { changesSince } from '../../app/web-fleet.js'
import type { ProgressEntry } from '../../shared/progress-log.js'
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

// Guards: a browser's garbled times throwing, or reading days without end.
test('since takes any numbers', () => {
  for (const [from, to] of [[NaN, NaN], [-Infinity, Infinity], [0, 1e300], [9e15, 0]]) expect(changesSince(from!, to!).changes).toEqual([])
})
