// Holds ("do not do X until Y"): thread-owned guardrails that outlive steps, handoffs, /clear, and cases.
// Pure Tier-0 primitives: types, validation, sanitization, identity matching, start-context reminders, and board attachment.

import type { OverviewHolder } from './home-board.js'
import { record } from './record.js'
import { caseOf, cutAtWord } from './text.js'

/** The tool a session sets, lists and lifts its thread's holds with. The one place its name is written. */
export const HOLD_TOOL = 'hold'

export const MAX_HOLDS_PER_THREAD = 12
export const HOLD_TEXT_MAX = 200
export const HOLD_KEY_MAX = 40
export const BOARD_HOLD_DONT_MAX = 80
export const BOARD_HOLD_UNTIL_MAX = 60
export const MAX_HOLDS_PER_CASE_ON_BOARD = 3

/** One active hold persisted on `ThreadMetadata.holds`. `dont` is prose for people and sessions, not an enforced gate. */
export type Hold = {
  id: string
  dont: string
  until: string
  by: OverviewHolder
  key?: string
  setAt: number
  setBy: string
}

/** A hold drawn on the Home board (`owner` is the owning thread's session name for rendering `by: "me"`; `threadUrl` links overflow; `session` is set for standalone / ended-thread holds in the `Holds` block). */
export type BoardHold = {
  id: string
  dont: string
  until: string
  by: OverviewHolder
  key?: string
  setAt: number
  owner?: string
  threadUrl?: string
  session?: { name: string; url: string; ended?: true }
}

export type AddHoldInput = { dont: string; until: string; by: OverviewHolder; key?: string }
export type LiftHoldInput = { id: string; reason: string }

/** Progress-log payload for setting or lifting a hold. Self-contained so `--since` reads cold without looking back days. */
export type HoldEvent =
  | { action: 'set'; id: string; dont: string; until: string; by: OverviewHolder; key?: string; of_session?: string; of_thread?: string }
  | { action: 'lift'; id: string; dont: string; until: string; by: OverviewHolder; key?: string; reason: string; of_session?: string; of_thread?: string }

const flatten = (v: unknown): string | undefined =>
  typeof v === 'string' ? v.replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, ' ').trim() : undefined

const charLen = (s: string): number => Array.from(s).length

function boundedString(v: unknown, max: number, label: string): { ok: true; value: string } | { ok: false; why: string } {
  const s = flatten(v)
  if (!s) return { ok: false, why: `${label} must be a non-empty string` }
  const len = charLen(s)
  if (len > max) return { ok: false, why: `${label} is ${len} characters (max ${max})` }
  return { ok: true, value: s }
}

/** `bare`: a name comes as a plain string, as the hold tool takes it, not as `{ external }`; "you" and "me" then also in any case, or as `promptByLabel` prints them. */
function parseBy(h: unknown, at: string, bare = false): { ok: true; by: OverviewHolder } | { ok: false; why: string } {
  if (h === 'you' || h === 'me') return { ok: true, by: h }
  const raw = bare ? h : record(h)?.external
  if (typeof raw !== 'string') return { ok: false, why: `${at}by must be "you", "me"${bare ? ', or a name' : ' or { external: name }'}` }
  const name = boundedString(raw, HOLD_KEY_MAX, bare ? `${at}by` : `${at}by.external`)
  if (!name.ok) return name
  const said = name.value.toLowerCase()
  const own = bare ? (['you', 'me'] as const).find(w => said === w || said === promptByLabel(w)) : undefined
  return { ok: true, by: own ?? { external: name.value } }
}

/** Reads the fields that make a hold. `at` leads each refusal. */
function readHoldFields(o: Record<string, unknown>, at: string, bareBy = false): { add: AddHoldInput } | { why: string } {
  const dont = boundedString(o.dont, HOLD_TEXT_MAX, `${at}dont`)
  if (!dont.ok) return { why: dont.why }
  const until = boundedString(o.until, HOLD_TEXT_MAX, `${at}until`)
  if (!until.ok) return { why: until.why }
  const by = parseBy(o.by, at, bareBy)
  if (!by.ok) return { why: by.why }
  const rawKey = o.key ?? undefined
  if (rawKey !== undefined && typeof rawKey !== 'string') return { why: `${at}key must be a string` }
  const key = flatten(rawKey)
  if (key && charLen(key) > HOLD_KEY_MAX) return { why: `${at}key is ${charLen(key)} characters (max ${HOLD_KEY_MAX})` }
  return { add: { dont: dont.value, until: until.value, by: by.by, ...(key ? { key } : {}) } }
}

/** Parses `progress.add_holds`: rejects the whole list if any entry is malformed or exceeds character bounds (never silently cuts). */
export function parseAddHolds(raw: unknown): { adds: AddHoldInput[] } | { why: string } {
  if (!Array.isArray(raw)) return { why: 'add_holds must be a list of { dont, until, by, key? }' }
  const adds: AddHoldInput[] = []
  for (const [i, item] of raw.entries()) {
    const prefix = `add_holds[${i}]`
    const o = record(item)
    if (!o) return { why: `${prefix}: each hold must be an object with dont, until, and by` }
    const read = readHoldFields(o, `${prefix}: `)
    if ('why' in read) return read
    adds.push(read.add)
  }
  return { adds }
}

/** Parses `progress.lift_holds`: rejects the whole list if any entry lacks an id/reason or exceeds character bounds. */
export function parseLiftHolds(raw: unknown): { lifts: LiftHoldInput[] } | { why: string } {
  if (!Array.isArray(raw)) return { why: 'lift_holds must be a list of { id, reason }' }
  const lifts: LiftHoldInput[] = []
  for (const [i, item] of raw.entries()) {
    const prefix = `lift_holds[${i}]`
    const o = record(item)
    if (!o) return { why: `${prefix}: each lift must be an object with id and reason` }
    const id = boundedString(o.id, HOLD_KEY_MAX, `${prefix}: id`)
    if (!id.ok) return { why: id.why }
    const reason = boundedString(o.reason, HOLD_TEXT_MAX, `${prefix}: reason`)
    if (!reason.ok) return { why: reason.why }
    lifts.push({ id: id.value, reason: reason.value })
  }
  return { lifts }
}

export type HoldCall =
  | { kind: 'list' }
  | ({ kind: 'lift' } & LiftHoldInput)
  | ({ kind: 'set' } & AddHoldInput)

/** What a call of the hold tool asks for, or why it is refused. */
export function readHoldCall(raw: unknown): HoldCall | { refused: string } {
  const o = record(raw) ?? {}
  const sent = (...fields: string[]) => fields.some(f => o[f] !== undefined && o[f] !== null)
  const sets = sent('dont', 'until', 'by', 'key')
  if (sent('lift', 'reason')) {
    if (sets) return { refused: 'lift goes alone, with its reason: lift one hold, then set the new one in another call' }
    const id = boundedString(o.lift, HOLD_KEY_MAX, 'lift')
    if (!id.ok) return { refused: id.why }
    const reason = boundedString(o.reason, HOLD_TEXT_MAX, 'reason')
    return reason.ok ? { kind: 'lift', id: id.value, reason: reason.value } : { refused: reason.why }
  }
  if (!sets) return { kind: 'list' }
  const read = readHoldFields(o, '', true)
  return 'why' in read ? { refused: read.why } : { kind: 'set', ...read.add }
}

/** Drops malformed hold entries when loading `threads.json` (keeping `key: null` as absent) and returns each dropped entry's id and text for logging. */
export function sanitizeStoredHolds(raw: unknown): { holds?: Hold[]; dropped: string[] } {
  if (raw === undefined) return { dropped: [] }
  if (!Array.isArray(raw)) return { dropped: [`non-array holds: ${JSON.stringify(raw).slice(0, 120)}`] }
  const valid: Hold[] = []
  const dropped: string[] = []
  for (const entry of raw) {
    const o = record(entry)
    const id = flatten(o?.id)
    const dont = flatten(o?.dont)
    const until = flatten(o?.until)
    const byRes = o ? parseBy(o.by, '') : { ok: false as const, why: '' }
    const setAt = o?.setAt
    const setBy = o?.setBy
    const keyOk = o?.key === undefined || o?.key === null || typeof o.key === 'string'
    if (!o || !id || !dont || !until || !byRes.ok || typeof setAt !== 'number' || !Number.isFinite(setAt) || typeof setBy !== 'string' || !keyOk) {
      const text = typeof o?.dont === 'string' ? o.dont : JSON.stringify(entry)
      dropped.push(`id=${typeof o?.id === 'string' ? o.id : '?'} text=${JSON.stringify(text).slice(0, 120)}`)
      continue
    }
    const key = typeof o.key === 'string' ? flatten(o.key) || undefined : undefined
    valid.push({ id, dont, until, by: byRes.by, ...(key ? { key } : {}), setAt, setBy })
  }
  return { ...(valid.length ? { holds: valid } : {}), dropped }
}

/** Whether a raw progress object attempted to set or lift holds (used when progress itself is refused so holds never vanish silently). */
export function hasHoldIntent(raw: unknown): { add: boolean; lift: boolean } {
  const o = record(raw)
  if (!o) return { add: false, lift: false }
  const has = (v: unknown) => v !== undefined && v !== null && (!Array.isArray(v) || v.length > 0)
  return { add: has(o.add_holds), lift: has(o.lift_holds) }
}

/** What makes two `dont`s the same words. */
export const dontKey = (dont: string): string => dont.toLowerCase().replace(/\s+/g, ' ').trim()

/** Normalized identity `(key, dont)` for deduplicating retries. */
export const holdIdentityKey = (h: { key?: string; dont: string }): string =>
  `${(h.key ?? '').trim().toLowerCase()}\0${dontKey(h.dont)}`

/** Human-facing `by` label on the Home board (resolves `"me"` to the owning session's name when known). */
export const holdByLabel = (by: OverviewHolder, sessionName?: string): string =>
  typeof by === 'string' ? (by === 'me' && sessionName ? sessionName : by) : by.external

/** Session-facing `by` label in start prompts and `/clear` reminders (never ambiguous "you"/"me"). */
export const promptByLabel = (by: OverviewHolder): string =>
  by === 'you' ? 'the operator' : by === 'me' ? "this thread's session" : by.external

/** Active holds formatted with ids, shown in refusals so the session can lift one. */
export const formatActiveHoldsList = (holds: readonly Hold[]): string =>
  holds.map(h => `${h.id} (${h.key ? `${h.key}: ` : ''}${h.dont})`).join('; ')

/** One hold in full: what a session reads of it in a notice, a reminder and the tool's list. */
const holdLine = (h: Hold): string =>
  `${h.id}${h.key ? ` [${h.key}]` : ''}: ${h.dont} — until ${h.until} (lifted by: ${promptByLabel(h.by)})`

/** The hold tool's answer to a list; `heading` says which holds these are when they are not all of the thread's. */
export const holdsText = (holds: readonly Hold[], heading = 'Active holds on this thread:'): string =>
  holds.length ? `${heading}\n${holds.map(h => `- ${holdLine(h)}`).join('\n')}` : 'No active holds on this thread.'

/** Start-context reminder injected after handoff, respawn, crash recovery, revive, or resume. */
export function formatHoldsNotice(holds: readonly Hold[]): string {
  return `[system] Active holds on this thread (persist across updates and restarts; lift explicitly with ${HOLD_TOOL}({ lift: id, reason }) when lifted):\n${holds.map(h => `- ${holdLine(h)}`).join('\n')}`
}

/** Single-line labelled reminder carried in notification `meta.active_holds` after `/clear` or silent relaunch, outside the operator's message body. */
export function formatHoldsMeta(holds: readonly Hold[]): string {
  return `${holds.map(holdLine).join('; ')} (persist across updates and restarts; lift explicitly with ${HOLD_TOOL}({ lift: id, reason }))`
}

/** Shortens a hold's `dont` and `until` for compact display on the Home board. */
export const compactHoldText = (h: Pick<BoardHold, 'dont' | 'until'>): { dont: string; until: string } => ({
  dont: cutAtWord(h.dont, BOARD_HOLD_DONT_MAX),
  until: cutAtWord(h.until, BOARD_HOLD_UNTIL_MAX),
})

/** Deduplicates holds by id, oldest first. */
export function dedupeHolds(holds: readonly BoardHold[]): BoardHold[] {
  const seen = new Map<string, BoardHold>()
  for (const h of holds) if (!seen.has(h.id)) seen.set(h.id, h)
  return [...seen.values()].sort((a, b) => a.setAt - b.setAt)
}

/** Holds that attach to an item keyed `itemKey`: own holds whose `key` matches `caseOf(itemKey)` plus unkeyed (or matching-key) holds from a followed builder. */
export function boardHoldsForItem(
  ownHolds: readonly BoardHold[] | undefined,
  builderHolds: readonly BoardHold[] | undefined,
  itemKey: string,
): BoardHold[] {
  const k = caseOf(itemKey).toLowerCase()
  const mine = (ownHolds ?? []).filter(h => h.key && caseOf(h.key).toLowerCase() === k)
  const fromBuilder = (builderHolds ?? []).filter(h => !h.key || caseOf(h.key).toLowerCase() === k)
  return dedupeHolds([...mine, ...fromBuilder])
}

/** Wire shape for active holds in `list_sessions` and `hydra list --json`. */
export type ListedHold = { id: string; dont: string; until: string; by: OverviewHolder; key?: string; set_at: string }

/** Formats active holds for `list_sessions` and `hydra list --json` (absent when none). */
export const listedHolds = (holds: readonly Hold[] | undefined): { holds?: ListedHold[] } =>
  holds?.length ? { holds: holds.map(h => ({ id: h.id, dont: h.dont, until: h.until, by: h.by, ...(h.key ? { key: h.key } : {}), set_at: new Date(h.setAt).toISOString() })) } : {}

/** Thread holds as board holds (carrying `owner` and `threadUrl` so `by: "me"` and overflow links always name the owning thread). */
export const toBoardHolds = (holds: readonly Hold[] | undefined, owner?: string, threadUrl?: string): BoardHold[] | undefined =>
  holds?.length ? holds.map(({ id, dont, until, by, key, setAt }) => ({ id, dont, until, by, ...(key ? { key } : {}), setAt, ...(owner ? { owner } : {}), ...(threadUrl ? { threadUrl } : {}) })) : undefined
