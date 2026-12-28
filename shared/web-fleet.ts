// What Fleet and "Since you left" say, and how the progress log becomes it. Pure.

import type { CheckStatusType } from './board-links.js'
import type { HolderSide } from './feed.js'
import type { ProgressEntry } from './progress-log.js'

/** A session's turn, as it declared it: its own, the operator's, or someone else's. */
export type Turn = 'working' | 'you' | 'others'
export type Segment = { state: Turn; from: number; to: number }   // ms
export type Lane = { name: string; sessionId: string; thread: string; segments: Segment[]; waitedMs: number }

export const MAIN_EMOJI = '🐉'

/** `left`: percent of it not yet used. `resets`: an ISO time, or the terminal footer's own words. Absent when hydra was not told. */
export type Limit = { label: string; left: number; resets?: string; at: number; /** Why no session here draws on it; absent when they do. */ unused?: string }

export type Watching = { name: string; emoji: string; thread: string }

/** GET /api/fleet */
export type FleetResponse = {
  /** The day drawn, ms: from the hour of its first declared turn to now. */
  from: number; to: number
  lanes: (Lane & { emoji: string })[]
  prs: { number: number; repo: string; title?: string; url: string; check: CheckStatusType; /** The sessions watching it, each by the chat it is in. */ by: Watching[] }[]
  limits: Limit[]
  coming: { name: string; at: number }[]
}

/** GET /api/since?from=&to= (ms; no `to` is now): unread root-session changes and merged PRs after `from` and up to `to`, priority first then newest. */
export type SinceChange =
  | { kind: 'session'; name: string; thread: string; text: string; at: number }
  | { kind: 'pr'; name: string; url: string; text: string; at: number }
export type SinceResponse = { changes: SinceChange[]; more: number }

const turnOf = (h: HolderSide | undefined): Turn | undefined => h === 'me' ? 'working' : h === 'you' ? 'you' : typeof h === 'object' ? 'others' : undefined

const HOUR = 3_600_000
/** A session with less than this declared in the day has nothing to draw. */
const LEAST_MS = 60_000

/**
 * Each session's turns between `start` and `now`, the most waited-on first. `entries` may reach back before `start`, to say
 * whose turn it already was. `stoppedAt` says when a session stopped: undefined while it runs; `'unknown'` ends it at its last line.
 */
export function lanesOf(entries: readonly ProgressEntry[], start: number, now: number, stoppedAt: (e: ProgressEntry) => number | 'unknown' | undefined): { from: number; lanes: Lane[] } {
  const bySession = new Map<string, ProgressEntry[]>()
  for (const e of entries) {
    if (!e.turn) continue
    const list = bySession.get(e.session_id)
    if (list) list.push(e)
    else bySession.set(e.session_id, [e])
  }
  const lanes = [...bySession.values()].flatMap(list => {
    const lines = list.map(e => ({ e, at: Date.parse(e.ts) })).filter(l => l.at <= now).sort((a, b) => a.at - b.at)
    const last = lines.at(-1)
    if (!last) return []
    const stopped = stoppedAt(last.e)
    const end = Math.min(now, stopped === 'unknown' ? last.at : stopped ?? now)
    const segments: Segment[] = []
    let state: Turn | undefined, since = 0
    const close = (at: number) => {
      const from = Math.max(since, start), to = Math.min(at, end)
      if (state && to > from) segments.push({ state, from, to })
    }
    for (const { e, at } of lines) {
      // The turn this line ends, where no line began it.
      const left = e.askedAt === undefined ? undefined : turnOf(e.holder?.from)
      if (left && left !== state) {
        const began = Math.max(e.askedAt!, since)
        close(began)
        state = left
        since = began
      }
      // An answered question hands the turn back; a line with no holder changes only other things.
      const next = e.answered ? 'working' : !e.holder ? state : turnOf(e.holder.to)
      if (next === state) continue
      close(at)
      state = next
      since = at
    }
    close(end)
    if (segments.reduce((n, s) => n + s.to - s.from, 0) < LEAST_MS) return []
    const waitedMs = segments.reduce((n, s) => n + (s.state === 'you' ? s.to - s.from : 0), 0)
    return [{ name: last.e.session, sessionId: last.e.session_id, thread: last.e.thread_id, segments, waitedMs }]
  }).sort((a, b) => b.waitedMs - a.waitedMs || a.segments[0]!.from - b.segments[0]!.from)
  const first = Math.min(...lanes.map(l => l.segments[0]!.from))
  const hour = new Date(first)
  hour.setMinutes(0, 0, 0)
  return { from: lanes.length ? hour.getTime() : now - HOUR, lanes }
}

/** What a browser remembers: when the app was last on screen, and the stretch away it has not been told was read. */
export type Away = { seen: number; from?: number; to?: number }
/** Shorter than this is not having left: a reload, a quick break, or waiting for a reply. */
export const LEFT_MS = 60 * 60_000

/** The app came on screen at `now`. */
export function arrived(was: Away | null, now: number): Away {
  if (!was) return { seen: now }
  if (now - was.seen < LEFT_MS) return { ...was, seen: now }
  return { seen: now, from: was.from ?? was.seen, to: now }
}
