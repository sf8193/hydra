// The progress log's pure half: diffing two progresses, finding which ancestor items follow a builder's turn,
// single-line JSON serialization/parsing, query matching and human-readable table formatting.
// One JSON line per change in `<state dir>/progress/YYYY-MM-DD.jsonl` (UTC day, mode 0600).

import { join } from 'path'
import { parseDuration } from './constants.js'
import { dayFileIn, KEEP_DAYS_MAX, DAY_MS } from './day-files.js'
import { arrow, caseOf, delta, holderSideWords, itemHolder, matchItems, OLD_MOVE_MAX, type Delta, type FeedState, type HolderSide } from './feed.js'
import { itemsFollowing, turnsUnder, type OverviewHolder, type SentItem, type TurnLender } from './home-board.js'
import type { HoldEvent } from './holds.js'
import type { CloseReason, ThreadItem } from './items.js'
import type { Phase } from './phases.js'
import { cutAtWord } from './text.js'
import { oneLine } from './untrusted-text.js'

/** An overview item on an ancestor session that follows this builder's turn at the moment it moved. */
export type FollowedRef = { session: string; key: string }

/** One change in a session's progress: the session's own turn (`turn: true`) or an overview item. */
export type ProgressChange = {
  key: string
  turn?: true
  answered?: true
  /** On a turn line that leaves a holder: when that turn began, ms. A successor that only repeated it logged no line of its own. */
  askedAt?: number
  /** On an answered line: what was asked. */
  asks?: string[]
  /** The answering message's id, never its words: the chat's log holds those. */
  message?: string
  for?: FollowedRef[]
  name?: string
  builder?: string
  holder?: Delta<HolderSide>
  phase?: Delta<Phase[]>
  label?: Delta<string>
  move?: Delta<string>
  move_url?: string
  hold?: HoldEvent
  /** How an item ended, on its `removed` line. */
  how?: CloseReason | 'dismissed'
}

/** Identity of the session whose progress changed. */
export type ProgressSessionMeta = { session: string; sessionId: string; threadId: string }

/** One recorded line in `<state dir>/progress/YYYY-MM-DD.jsonl`. */
export type ProgressEntry = ProgressChange & {
  ts: string
  session: string
  session_id: string
  thread_id: string
}

export const progressLogDir = (stateDir: string): string => join(stateDir, 'progress')
export const progressDayFile = (stateDir: string, ms: number): string => dayFileIn(progressLogDir(stateDir), ms)

/**
 * The overview items on sessions above `builder` by authority that follow `builder`'s turn under the board's own rule
 * (`turnsUnder` + `itemsFollowing`: the first following item on each ancestor). One owner with the board.
 */
export function followedItemsFor(
  builder: { sessionId: string; name: string },
  sessions: readonly { sessionId: string; name: string; parentId?: string; items?: readonly SentItem[] }[],
): FollowedRef[] {
  const lenders: TurnLender[] = sessions.map(s => ({
    sessionId: s.sessionId,
    name: s.name,
    ...(s.parentId ? { parentId: s.parentId } : {}),
    ...(s.sessionId === builder.sessionId ? { turn: { holder: 'me' } } : {}),
  }))
  const out: FollowedRef[] = []
  for (const s of sessions) {
    if (s.sessionId === builder.sessionId || !s.items?.length) continue
    const turns = turnsUnder(s.sessionId, lenders)
    if (!turns.has(builder.name.toLowerCase())) continue
    const hit = itemsFollowing(s.items, { sessionId: s.sessionId, name: s.name, turns }).find(f => f.took?.sessionId === builder.sessionId)
    if (hit) out.push({ session: s.name, key: hit.item.key })
  }
  return out
}

function itemProgressChange(was: SentItem | undefined, now: SentItem | undefined): ProgressChange | undefined {
  const i = (now ?? was)!
  const holder = delta<HolderSide>(was ? itemHolder(was) : 'new', now ? itemHolder(now) : 'removed')
  // A removed item records only its removal: its prior phase, label and move are no longer true.
  const phase = now ? delta<Phase[]>(was?.phase, now.phase) : undefined
  const label = now ? delta<string>(was?.label, now.label) : undefined
  const move = now ? delta<string>(was?.move, now.move) : undefined
  if (!holder && !phase && !label && !move) return undefined
  return {
    key: i.key,
    ...(i.name ? { name: i.name } : {}),
    ...(i.builder ? { builder: i.builder } : {}),
    ...(holder ? { holder } : {}),
    ...(phase ? { phase } : {}),
    ...(label ? { label } : {}),
    ...(move ? { move } : {}),
    ...(move && now?.moveUrl ? { move_url: now.moveUrl } : {}),
  }
}

/**
 * What changed between `was` and `now`: the session's own turn first, then overview items matched by `matchItems`.
 * Empty when none of holder, phase, label or move changed.
 */
export function progressChanges(sessionName: string, was: FeedState | undefined, now: FeedState): ProgressChange[] {
  const holder = delta<HolderSide>(was?.holder, now.holder)
  const phase = delta<Phase[]>(was?.phase, now.phase)
  const next = delta<string>(was?.next || undefined, now.next || undefined)
  const turn: ProgressChange[] = holder || phase || next
    ? [{
        key: sessionName,
        turn: true,
        ...(holder ? { holder } : {}),
        ...(phase ? { phase } : {}),
        ...(next ? { move: next } : {}),
        ...(next && now.nextUrl ? { move_url: now.nextUrl } : {}),
      }]
    : []
  const items = matchItems(was?.overview, now.overview)
    .map(({ was: w, now: n }) => itemProgressChange(w, n))
    .filter((c): c is ProgressChange => !!c)
  return [...turn, ...items]
}

/** The turn-ending change recorded when the operator answers a session whose standing holder was "you", or dismisses it: then not "answered", and nobody has the turn. */
export const answeredChange = (sessionName: string, { asks, message, askedAt, dismissed }: { askedAt?: number } & ({ asks?: string[]; message?: string; dismissed?: never } | { dismissed: true; asks?: never; message?: never }) = {}): ProgressChange => ({
  ...(askedAt !== undefined && { askedAt }),
  key: sessionName,
  turn: true,
  ...(!dismissed && { answered: true }),
  holder: { from: 'you' },
  ...(asks?.length && { asks, ...(message && { message }) }),
})

/** An item that ended: how, and for a question answered what was asked and by which message. `words`: whether what the operator was asked may be kept. */
export function endedChange({ key, on, text, life }: ThreadItem, words: boolean, message?: string): ProgressChange {
  const how = life.state === 'closed' ? life.how : 'dismissed'
  return {
    key, how, holder: { from: on.kind === 'operator' ? 'you' : 'name' in on ? { external: on.name } : on.kind === 'me' ? 'me' : 'not_started', to: 'removed' },
    ...(words && on.kind === 'operator' && { askedAt: on.askedAt }),
    ...(how === 'answered' && { answered: true, ...(words && { asks: [text || key], ...(message && { message }) }) }),
  }
}

/** A hold set or lift recorded in the progress log. */
export const holdChange = (key: string, turn: boolean, hold: HoldEvent, forRefs?: FollowedRef[]): ProgressChange => ({
  key,
  ...(turn ? { turn: true as const } : {}),
  ...(forRefs?.length ? { for: forRefs } : {}),
  hold,
})

/** Serializes one change as a single valid JSON line (also escaping U+2028/U+2029 so every tool reads one line). */
export function progressEntryLine(meta: ProgressSessionMeta, change: ProgressChange, now: number): string {
  const entry: ProgressEntry = {
    ts: new Date(now).toISOString(),
    session: meta.session,
    session_id: meta.sessionId,
    thread_id: meta.threadId,
    ...change,
  }
  return JSON.stringify(entry).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
}

/** Parses one JSONL line; torn or malformed lines are skipped, never fatal. */
export function parseProgressEntry(line: string): ProgressEntry | undefined {
  if (!line.trim()) return undefined
  try {
    const v = JSON.parse(line) as ProgressEntry
    return v && typeof v.ts === 'string' && typeof v.session === 'string' && typeof v.key === 'string' ? v : undefined
  } catch { return undefined }
}

/** ISO 8601 timestamp with a time component (rejects date-only strings like "2026-12-25"). */
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/i

/** Parses `--since <dur|ISO>`: relative duration (`90m`, `12h`, `7d`) or ISO 8601 date-time. Returns epoch ms or null. */
export function parseSince(raw: string, now: number): number | null {
  const dur = parseDuration(raw, KEEP_DAYS_MAX * DAY_MS)
  if (dur !== null) return now - dur
  const s = raw.trim()
  if (!ISO_DATETIME.test(s)) return null
  const ms = Date.parse(s)
  return Number.isNaN(ms) ? null : ms
}

export type ProgressLogQuery = {
  sinceMs?: number
  session?: string
  key?: string
  holder?: string
  limit?: number
}

const keyMatches = (stored: string, query: string): boolean => {
  const s = stored.toLowerCase(), q = query.toLowerCase()
  return s === q || (!q.includes('·') && caseOf(stored).toLowerCase() === q)
}

const holderSideMatches = (side: HolderSide | undefined, query: string): boolean => {
  if (side === undefined) return false
  const q = query.toLowerCase()
  return typeof side === 'string' ? side.toLowerCase() === q : side.external.toLowerCase() === q
}

/** Whether `entry` answers `q`. `--key` matches both the line's own `key` and any followed item in `for`; `--holder` matches either side of `holder`. */
export const matchesProgress = (e: ProgressEntry, q: ProgressLogQuery): boolean =>
  (q.sinceMs === undefined || Date.parse(e.ts) >= q.sinceMs)
  && (!q.session || e.session.toLowerCase() === q.session.toLowerCase())
  && (!q.key || keyMatches(e.key, q.key) || !!e.for?.some(f => keyMatches(f.key, q.key!)))
  && (!q.holder || (!!e.holder && (holderSideMatches(e.holder.from, q.holder) || holderSideMatches(e.holder.to, q.holder))) || (!!e.hold && holderSideMatches(e.hold.by, q.holder)))

const holderText = (h: OverviewHolder): string => typeof h === 'string' ? h : h.external

function entryDetail(e: ProgressEntry): string {
  if (e.hold) {
    const h = e.hold
    const ofTag = h.of_session ? ` [of ${h.of_session}]` : ''
    return h.action === 'set'
      ? `hold set [${h.id}]: ${oneLine(h.dont, 200)} · until ${oneLine(h.until, 200)} (${holderText(h.by)})${ofTag}`
      : `hold lifted [${h.id}]: ${oneLine(h.dont, 200)} (reason: ${oneLine(h.reason, 200)})${ofTag}`
  }
  if (e.answered) return 'holder: you (answered)'
  const parts: string[] = []
  if (e.holder) parts.push(`holder: ${arrow(e.holder, h => holderSideWords(h, holderText))}${e.how ? ` (${e.how})` : ''}`)
  if (e.phase) parts.push(`phase: ${arrow(e.phase, p => p.join(', '))}`)
  if (e.label) parts.push(`label: ${arrow(e.label, l => oneLine(l, OLD_MOVE_MAX))}`)
  if (e.move) parts.push(`move: ${arrow(e.move, (m, side) => oneLine(side === 'from' ? cutAtWord(m, OLD_MOVE_MAX) : m, 200))}`)
  return parts.join(' · ')
}

function entrySubject(e: ProgressEntry): string {
  const base = e.turn ? '(turn)' : e.key
  if (!e.for?.length) return base
  return `${base} [for ${e.for.map(f => `${f.session}:${f.key}`).join(', ')}]`
}

/** Formats entries as an aligned plain-text table, matching `hydra events`'s timestamp and column layout. */
export function formatProgressTable(entries: readonly ProgressEntry[]): string[] {
  if (!entries.length) return []
  const rows = entries.map(e => [e.ts.slice(0, 19).replace('T', ' ') + 'Z', e.session, entrySubject(e), entryDetail(e)])
  const w = [0, 1, 2].map(c => Math.max(...rows.map(r => r[c].length)))
  return rows.map(r => `${r[0].padEnd(w[0])}  ${r[1].padEnd(w[1])}  ${r[2].padEnd(w[2])}  ${r[3]}`)
}
