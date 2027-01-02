// Waits: what a thread waits for, held by hydra, which wakes the thread's session when it is met. Today a wait is for a time.
// Pure Tier-0 primitives: the record, its limits, what a call asks for, and every text said of a wait.

import { waitClock } from './wait-text.js'
import { formatDuration } from './duration.js'

/** The tool a session sets, lists and cancels its waits with. The one place its name is written: the definition, the tool sets and the instructions read it. */
export const WAIT_TOOL = 'wait_for'
/** What a wait's delivery says it is, in the message's `source`. */
export const WAIT_SOURCE = 'wait'
/** What the operator types in a session's thread to list its waits, and before a wait's id to cancel it. */
export const WAITS_COMMAND = 'waits'
export const CANCEL_WAIT_COMMAND = 'cancel wait'

export const MIN_WAIT_MS = 60_000
export const MAX_WAIT_MS = 60 * 86_400_000
export const MAX_WAITS_PER_THREAD = 20
/** How long `hydra move` may hold a thread's waits still: past the longest move, and short enough that one whose command died is only a little late. */
export const WAITS_PAUSE_MS = 10 * 60_000
export const WAIT_WHY_MAX = 200
export const WAIT_NOTE_MAX = 1000
/** A wait delivered later than this says how late: the clock's own step is under it. */
const LATE_AFTER_MS = 2 * 60_000

/** One wait on `ThreadMetadata.waits`. It is there until its delivery is accepted, it is cancelled, or its session is ended on purpose or its thread deleted. */
export type Wait = {
  id: string
  /** When it is due (epoch ms). */
  at: number
  /** One line for the operator. */
  why: string
  /** What the session is told when it wakes. */
  note?: string
  setAt: number
  /** The name of the session that set it: a successor may be the one woken. */
  setBy: string
  /** When the thread was told it is due and cannot be delivered: said once. */
  toldAt?: number
  /** When a message last reached its session while it waited. */
  wokenAt?: number
}

export type WaitCall =
  | { kind: 'set'; at: number; why: string; note?: string }
  | { kind: 'cancel'; id: string }
  | { kind: 'list' }

const line = (v: unknown): string | undefined => typeof v === 'string' ? v.replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, ' ').trim() || undefined : undefined
const lengthOf = (s: string): number => Array.from(s).length
/** A date and a time with its zone: a time without one means another hour on another machine. */
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i

/** Whether the calendar has the day as written: Date.parse reads 2027-02-31 as March 3. The written digits, so its zone does not matter. */
const isCalendarDay = (iso: string): boolean => {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number) as [number, number, number]
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate()
}

/** What a call of the tool asks for, or why it is refused. `held`: how many waits the thread has. */
export function readWaitCall(a: { in_minutes?: number; at?: string; why?: string; note?: string; cancel?: string }, held: number, now: number): WaitCall | { refused: string } {
  // A field sent empty is a field not sent.
  const when = line(a.at), cancel = line(a.cancel), why = line(a.why), note = a.note?.trim() || undefined
  const sets = a.in_minutes !== undefined || when !== undefined
  if (cancel) return sets ? { refused: 'cancel goes alone: cancel one wait, then set the new one in another call.' } : { kind: 'cancel', id: cancel }
  if (!sets) return why || note ? { refused: 'say when: in_minutes, or at (ISO 8601 with its zone).' } : { kind: 'list' }
  if (a.in_minutes !== undefined && when !== undefined) return { refused: 'give in_minutes or at, not both.' }
  if (when !== undefined && !(ISO_WITH_ZONE.test(when) && !Number.isNaN(Date.parse(when)))) return { refused: `at "${when}" is not a date and time with its zone, such as 2027-01-15T17:00:00-08:00.` }
  if (when !== undefined && !isCalendarDay(when)) return { refused: `at "${when}": there is no such date.` }
  const at = when !== undefined ? Date.parse(when) : now + a.in_minutes! * 60_000
  if (at - now < MIN_WAIT_MS) return { refused: 'a wait is at least 1 minute ahead.' }
  if (at - now > MAX_WAIT_MS) return { refused: `a wait is at most ${MAX_WAIT_MS / 86_400_000} days ahead.` }
  if (!why) return { refused: 'why is required: one line for the operator on what you are waiting for.' }
  if (lengthOf(why) > WAIT_WHY_MAX) return { refused: `why is ${lengthOf(why)} characters (at most ${WAIT_WHY_MAX}); put the detail in note.` }
  if (note && lengthOf(note) > WAIT_NOTE_MAX) return { refused: `note is ${lengthOf(note)} characters (at most ${WAIT_NOTE_MAX}).` }
  if (held >= MAX_WAITS_PER_THREAD) return { refused: `this thread already has ${held} waits (at most ${MAX_WAITS_PER_THREAD}); cancel one first.` }
  return { kind: 'set', at: Math.round(at), why, ...(note ? { note } : {}) }
}

/** Waits as loaded from threads.json: each malformed entry is dropped and named, the rest are kept. A malformed `toldAt` or `wokenAt` only is removed:
 *  the wait stands, and at worst the thread is told once more. */
export function sanitizeStoredWaits(raw: unknown): { waits?: Wait[]; dropped: string[] } {
  if (raw === undefined) return { dropped: [] }
  if (!Array.isArray(raw)) return { dropped: [`not a list: ${JSON.stringify(raw).slice(0, 120)}`] }
  const dropped: string[] = []
  const waits = raw.filter((w): w is Wait => {
    const ok = !!w && typeof w === 'object' && typeof w.id === 'string' && Number.isFinite(w.at) && typeof w.why === 'string' && Number.isFinite(w.setAt) && typeof w.setBy === 'string' && (w.note === undefined || typeof w.note === 'string')
    if (!ok) dropped.push(JSON.stringify(w)?.slice(0, 120) ?? 'undefined')
    return ok
  })
  const kept = waits.map(({ toldAt, wokenAt, ...w }): Wait => ({ ...w, ...(Number.isFinite(toldAt) && { toldAt }), ...(Number.isFinite(wokenAt) && { wokenAt }) }))
  return { ...(kept.length ? { waits: kept } : {}), dropped }
}

/** Waits as another thread takes them over: `toldAt` stays behind, because that thread has been told nothing. */
export const forNewThread = (waits: readonly Wait[]): Wait[] => waits.map(({ toldAt: _, ...w }) => w)

/** The soonest of these waits, which is the time the board and `wait_until` show. */
export const nextWait = (waits: readonly Wait[] | undefined): Wait | undefined =>
  waits?.reduce<Wait | undefined>((a, b) => a && a.at <= b.at ? a : b, undefined)

/** What to do after setting a wait: said in the tool's description and in its answer. */
export const WAIT_THEN = 'Finish what you can do now, answer anyone waiting on you, then end your turn: it arrives once you are idle.'

/** The tool's answer to a set. The mod reads its first words (mod/hooks/register.ts waitSet). */
export const waitSetText = (w: Wait, now: number): string =>
  `Wait ${w.id} set: hydra wakes you in ${formatDuration(w.at - now)} (${waitClock(w.at, now)}). ${WAIT_THEN} It survives a restart and a handoff, and fires once; to go on repeating, set the next one when it wakes you.`

/** The waits a session no longer remembers (after `/clear`), in one line of a message's `pending_waits`. */
export const formatWaitsMeta = (waits: readonly Wait[], now: number): string =>
  `${bySoonest(waits).map(w => `${w.id} ${waitClock(w.at, now)}: ${w.why}`).join('; ')} (hydra wakes you at each; cancel with ${WAIT_TOOL})`

/** The list when there is none. */
export const NO_WAITS = 'No waits set.'

const listed = (w: Wait, now: number): string => `- \`${w.id}\` ${w.at <= now ? `due since ${waitClock(w.at, now)}` : waitClock(w.at, now)}: ${w.why}`
const bySoonest = (waits: readonly Wait[]): Wait[] => [...waits].sort((a, b) => a.at - b.at)

/** The list as the session reads it. */
export const waitsText = (waits: readonly Wait[], now: number): string => waits.length ? bySoonest(waits).map(w => listed(w, now)).join('\n') : NO_WAITS

/** The list as the operator reads it, in the session's thread. */
export const waitsForOperator = (name: string, waits: readonly Wait[], now: number): string =>
  waits.length
    ? `⏰ **${name} has ${waits.length} ${waits.length === 1 ? 'wait' : 'waits'} set**\n${bySoonest(waits).map(w => listed(w, now)).join('\n')}\nTo cancel one, type \`${CANCEL_WAIT_COMMAND} ${bySoonest(waits)[0]!.id}\`.`
    : `⏰ ${name} has no waits set.`

export const waitCancelledForOperator = (name: string, w: Wait, now: number): string =>
  `⏰ **Cancelled: ${name}'s ${waitClock(w.at, now)} wait** (${w.why}).`

/** Why nothing is set or cancelled while `hydra move` holds a thread's waits still. */
export const WAITS_PAUSED = 'being moved to another hydra; try again once that is over'

/** What the session is told when its waits are due. Hydra's own notice (`[hydra]`), so it is no one's message and no new work. */
export function wakeText(waits: readonly Wait[], now: number): string {
  const items = bySoonest(waits).map(w => {
    const late = now - w.at > LATE_AFTER_MS ? `, ${formatDuration(now - w.at)} late` : ''
    return `- ${w.why} (due ${waitClock(w.at, now)}${late}; set ${waitClock(w.setAt, now)} by ${w.setBy})${w.note ? `\n  Note: ${w.note.replace(/\n/g, '\n  ')}` : ''}`
  })
  return `[hydra] ${waits.length === 1 ? 'A wait of this thread is' : `${waits.length} waits of this thread are`} due:\n${items.join('\n')}\nThis is this thread's own reminder, not the operator's words. ${waits.length === 1 ? 'It is' : 'They are'} done now: to be woken again, set a new wait with ${WAIT_TOOL}.`
}

/** Whether a text a session was sent is `wakeText`: the engines' log readers tell a turn a wait started by it (its closing words are not shown). */
export const isWakeText = (text: string): boolean => /^\[hydra\] (?:A wait of this thread is|\d+ waits of this thread are) due:\n/.test(text)

/** Told once in the thread when a due wait cannot reach its session. */
export const waitStuckForOperator = (name: string, waits: readonly Wait[], reason: string, now: number): string =>
  waits.length === 1
    ? `⚠️ **Can't wake ${name}** for its ${waitClock(waits[0]!.at, now)} wait (${waits[0]!.why}): ${reason}. Hydra keeps trying. To stop it, type \`${CANCEL_WAIT_COMMAND} ${waits[0]!.id}\`.`
    : `⚠️ **Can't wake ${name}** for ${waits.length} waits: ${reason}. Hydra keeps trying.\n${bySoonest(waits).map(w => listed(w, now)).join('\n')}\nTo stop one, type \`${CANCEL_WAIT_COMMAND} ${bySoonest(waits)[0]!.id}\`.`

/** Told in the thread when a wait's delivery may have landed: it is not sent again. */
export const waitsUncertainForOperator = (name: string, waits: readonly Wait[], reason: string, now: number): string =>
  `⚠️ **${name} may have missed ${waits.length === 1 ? `its ${waitClock(waits[0]!.at, now)} wait** (${waits[0]!.why})` : `${waits.length} waits** (${bySoonest(waits).map(w => w.why).join('; ')})`}: ${reason}. Hydra won't send it again, because it may have arrived.`

/** A session's start notice: the waits still to come, so a successor knows of them; undefined with none. A due one comes to it as its own message. */
export function formatWaitsNotice(waits: readonly Wait[] | undefined, now: number): string | undefined {
  const toCome = bySoonest((waits ?? []).filter(w => w.at > now))
  if (!toCome.length) return undefined
  return `[system] Waits already set on this thread (hydra wakes you at each; cancel with ${WAIT_TOOL}):\n${toCome.map(w => `${listed(w, now)}${w.note ? ` (note: ${w.note.replace(/\s+/g, ' ')})` : ''}`).join('\n')}`
}

export function withWaitsNotice(prompt: string, waits: readonly Wait[] | undefined, now: number): string {
  const notice = formatWaitsNotice(waits, now)
  return notice ? `${prompt}\n\n${notice}` : prompt
}
