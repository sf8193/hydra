// What `hydra deliver --at` may hold, decided before anything is asked of Slack (connectors/slack/held.ts does the holding): who the caller is
// and where its alerts go, its times, and its cap. One function returns the decision; app/cli-handler.ts carries it out.
import type { HeldPost, HeldRequest, HeldState } from '../connectors/slack/held.js'
import type { HeldEntry } from '../shared/cli-protocol.js'

/** The furthest ahead a post is held (Slack takes 120 days; a reminder past two months is a calendar's). */
export const HELD_MAX_AHEAD_MS = 60 * 24 * 60 * 60_000
/** The most held posts one caller has waiting (scheduling or scheduled) at once. */
export const HELD_PER_CALLER = 50

/** An ISO time with its zone: `2026-12-06T09:00:00+04:00`, `2026-12-06T05:00Z`. A time with no zone is refused: whose morning would it be? */
const ISO_ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})$/

/** Whether a time's date and clock exist as written: Date.parse rolls `2026-02-30` on to March 2, and `T24:00` to the next day. */
function realDate(value: string): boolean {
  const [y, mo, d, h, mi] = value.slice(0, 16).split(/[-T:]/).map(Number) as [number, number, number, number, number]
  const day = new Date(Date.UTC(y, mo - 1, d))
  return day.getUTCFullYear() === y && day.getUTCMonth() === mo - 1 && day.getUTCDate() === d && h < 24 && mi < 60
}

/** `flag`'s time in ms, or why not. */
export function zonedTime(flag: string, value: string): number | string {
  const ms = ISO_ZONED.test(value) && realDate(value) ? Date.parse(value) : NaN
  return Number.isFinite(ms) ? ms : `${flag} "${value}" must be an ISO time with its zone, e.g. 2026-12-06T09:00:00+04:00 or 2026-12-06T05:00Z`
}

/**
 * Who holds a post, and where its alerts go. `by` is `operator`, or a session as what it answers to, tagged with its kind: `specialist:<name>`,
 * else `session:<thread id>` (a thread id is never reused; a session's name is). The tag keeps the kinds apart: a session or specialist named
 * `operator` is not the operator.
 */
export type Holder = { by: 'operator' | `specialist:${string}` | `session:${string}`; owner: string }

/** Whether a holder may see and cancel a held post: their own, and the operator every one. */
export const mayManage = (who: Holder, h: Pick<HeldPost, 'by'>): boolean => who.by === 'operator' || h.by === who.by

/**
 * The request to hold, or why not: `--at` in the future and at most HELD_MAX_AHEAD_MS ahead, `--not-after` at or after it, a key not another
 * caller's, and under HELD_PER_CALLER waiting. A key already held by this caller is passed on as it is: holdPost returns the held one.
 */
export function heldTerms(p: { key: string; text: string; at: string; notAfter?: string }, who: Holder, held: readonly HeldPost[], now: number): { ok: true; request: Omit<HeldRequest, 'app' | 'channel' | 'root'> } | { ok: false; error: string } {
  const no = (why: string) => ({ ok: false as const, error: `nothing was scheduled: ${why}` })
  const existing = held.find(h => h.key === p.key)
  if (existing && !mayManage(who, existing)) return no(`the key ${p.key} is held by ${existing.by}; use your own key`)
  const at = zonedTime('--at', p.at)
  if (typeof at === 'string') return no(at)
  const notAfter = p.notAfter === undefined ? undefined : zonedTime('--not-after', p.notAfter)
  if (typeof notAfter === 'string') return no(notAfter)
  if (!existing) {
    if (at <= now) return no(`--at ${p.at} has passed`)
    if (at - now > HELD_MAX_AHEAD_MS) return no(`--at ${p.at} is more than ${HELD_MAX_AHEAD_MS / 86_400_000} days ahead`)
    if (notAfter !== undefined && notAfter < at) return no(`--not-after ${p.notAfter} is before --at ${p.at}`)
    const waiting = held.filter(h => h.by === who.by && (h.state === 'scheduling' || h.state === 'scheduled')).length
    if (waiting >= HELD_PER_CALLER) return no(`${who.by} has ${waiting} held posts waiting, the most one caller may (${HELD_PER_CALLER}); cancel one, or wait for one to post`)
  }
  return { ok: true, request: { key: p.key, text: p.text, postAt: at, ...(notAfter !== undefined && { notAfter }), by: who.by, owner: who.owner } }
}

/** The states a caller sees: `scheduling` and `cancelling` are hydra's own, and show as `scheduled` (Slack holds it, or may). */
const SHOWN: Readonly<Record<HeldState, HeldEntry['state']>> = { scheduling: 'scheduled', scheduled: 'scheduled', cancelling: 'scheduled', posted: 'posted', cancelled: 'cancelled', expired: 'expired', failed: 'failed' }

/** A held post as the `held` command shows it (`HeldEntry`). */
export function heldView(h: HeldPost): HeldEntry {
  return {
    key: h.key, state: SHOWN[h.state], held_by: 'slack', channel: h.channel, thread_ts: h.root, post_at: new Date(h.postAt).toISOString(),
    ...(h.ts && { ts: h.ts }), ...(h.lateMin !== undefined && { late_by: h.lateMin }), ...(h.why && { reason: h.why }),
  }
}
