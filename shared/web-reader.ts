// What the operator has read, opened, and typed and not sent, as one hydra holds it for all of their devices. The rules two devices agree by. Pure.

import { DAY_MS, KEEP_DAYS_DEFAULT } from './day-files.js'
import { arrived, type Away } from './web-fleet.js'

/** A replaced text kept beside a draft, newest last; past this many the oldest goes. */
export const OTHERS_KEPT = 5
export const DRAFT_MAX_CHARS = 64_000
/** The writes of a draft remembered, so that one sent again after its answer was lost changes nothing. */
const IDS_KEPT = 20

/** An opening is worth half as much this much later: a chat used all last week fades over a weekend or two, not overnight. */
export const OPENED_HALF_LIFE_MS = 3 * DAY_MS
/** How long a chat is on a screen before that counts as opening it: stepping past one, or a wrong click, counts for nothing. */
export const OPENED_AFTER_MS = 2000
/** How often and how lately a chat was opened: `score` as it was `at`, when it was last opened, by hydra's clock. */
export type Opened = Record<string, { score: number; at: number }>

/** The last entry of a chat that was on a screen. */
export type Seen = { id: string; at: string }
/** `marked`: when hydra was told, by its own clock; the entry itself may be far older. */
export type Mark = Seen & { marked: number }
/** The latest moment a thread's mark covers (entry time or when hydra recorded it). */
export const readAt = (m?: Mark): number => m ? Math.max(Date.parse(m.at) || 0, Number.isFinite(m.marked) ? m.marked : 0) : 0
export type Draft = {
  text: string
  /** When it last changed, by hydra's clock. A write names the one it was made on. */
  rev: number
  /** The page that wrote it, whose earlier write is no other device; empty after a swap. */
  by: string
  others: string[]
  /** What each page's words are in `others`, offered with the draft gone: its next such words take their place. */
  offered?: Record<string, string>
  ids: string[]
  /** What the draft last held when it was sent or cleared, and when that was: an old copy of it stays gone. */
  was?: string
  wasAt?: number
}
export type Reader = { seen: Record<string, Mark>; away?: Away; drafts: Record<string, Draft>; /** By thread. */ opened?: Opened }
/** GET and POST /api/reader. `now`: hydra's clock, so that an answer that comes late is told from a newer one. */
export type ReaderResponse = Reader & { now: number }

export type ReaderWrite =
  | { kind: 'seen'; thread: string; seen: Seen }
  /** `base`: the `rev` the box started from, 0 for none. `id`: these words', the same when sent again. `was`: what an emptied box held. */
  | { kind: 'draft'; thread: string; text: string; base: number; by: string; id: string; was?: string }
  /** Takes `other` as the draft and keeps `text`, what the box held, in its place. */
  | { kind: 'swap'; thread: string; other: string; text: string }
  | { kind: 'discard'; thread: string; other: string }
  /** A page is visible. `had`: a stretch the device kept before hydra did. */
  | { kind: 'here'; had?: Away }
  | { kind: 'left' }
  /** "Since you left" was read. */
  | { kind: 'got' }
  | { kind: 'opened'; thread: string }

const kept = (others: readonly string[], add: string, without = add): string[] =>
  [...others.filter(o => o !== add && o !== without), ...add ? [add] : []].slice(-OTHERS_KEPT)

/** Nothing is merged: a text that loses its place is kept in `others`, the last `OTHERS_KEPT` of them. */
function written(draft: Draft | undefined, w: Extract<ReaderWrite, { kind: 'draft' }>, now: number): Draft | undefined {
  if (draft?.ids.includes(w.id)) return draft
  const rev = Math.max(now, (draft?.rev ?? 0) + 1), others = draft?.others ?? [], ids = [...draft?.ids ?? [], w.id].slice(-IDS_KEPT)
  const taken: Draft = { text: w.text, rev, by: w.by, others: kept(others, '', w.text), ids, was: w.text ? draft?.was : w.was ?? draft?.text, wasAt: w.text ? draft?.wasAt : rev }
  if (!draft || w.base === draft.rev || w.by === draft.by) return taken
  // Recorded all the same, so that its page knows hydra has these words if the answer is lost.
  if (w.text === draft.text) return { ...draft, ids }
  // Sent or cleared from an older draft than hydra's: the newer one stays, unless what went holds it from its start.
  if (!w.text) return draft.text && w.was?.startsWith(draft.text) ? taken : draft
  // A late copy of words already sent: never the draft again, but offered where another has taken their place, since it may be meant.
  if (w.text === draft.was) return draft.text ? { ...draft, ids, others: kept(others, w.text) } : draft
  if (!draft.text) return { ...draft, ids, others: kept(others, w.text, draft.offered?.[w.by]), offered: { ...draft.offered, [w.by]: w.text } }
  return { ...taken, others: kept(others, draft.text, w.text) }
}

/** Older than this, a draft or a read mark is forgotten. */
const old = (at: number, now: number) => now - at >= KEEP_DAYS_DEFAULT * DAY_MS

export const scoreAt = (o: Opened[string] | undefined, now: number): number => o ? o.score * 0.5 ** ((now - o.at) / OPENED_HALF_LIFE_MS) : 0

/** With `thread` opened. The chat opened last, shown again, is no new opening. */
export function withOpening(opened: Opened, thread: string, now: number): Opened {
  const was = opened[thread]
  if (was && Object.values(opened).every(o => o.at <= was.at)) return opened
  // After every other: a page with no signal stamps by its own clock, which may be behind hydra's.
  const at = Math.max(now, ...Object.values(opened).map(o => o.at + 1))
  return { ...opened, [thread]: { score: scoreAt(was, at) + 1, at } }
}

export function apply(reader: Reader, w: ReaderWrite, now: number): Reader {
  const seen = Object.fromEntries(Object.entries(reader.seen).filter(([, s]) => !old(s.marked, now)))
  const drafts = Object.fromEntries(Object.entries(reader.drafts).filter(([, d]) => !old(d.rev, now)))
  let opened: Opened = Object.fromEntries(Object.entries(reader.opened ?? {}).filter(([, o]) => !old(o.at, now)))
  let away = reader.away
  if (w.kind === 'seen') {
    // Only forward, so the order two devices say it in does not matter.
    if (!(seen[w.thread] && readPast(seen[w.thread]!, w.seen))) seen[w.thread] = { ...w.seen, marked: now }
  } else if (w.kind === 'draft') {
    const next = written(drafts[w.thread], w, now)
    if (next) drafts[w.thread] = next
  } else if (w.kind === 'swap' || w.kind === 'discard') {
    const draft = drafts[w.thread]
    if (draft?.others.includes(w.other)) drafts[w.thread] = w.kind === 'discard'
      ? { ...draft, others: draft.others.filter(o => o !== w.other) }
      : { ...draft, text: w.other, rev: Math.max(now, draft.rev + 1), by: '', others: kept(kept(draft.others, draft.text, w.other), w.text, w.other) }
  } else if (w.kind === 'opened') opened = withOpening(opened, w.thread, now)
  else if (w.kind === 'here') away = arrived(away ?? w.had ?? null, now)
  else if (away) away = w.kind === 'left' ? { ...away, seen: now } : { seen: away.seen }
  return { seen, drafts, ...(away && { away }), ...(Object.keys(opened).length && { opened }) }
}

/** Whether `a` was read further than `b`. */
export const readPast = (a: Seen, b: Seen | undefined): boolean => !b || a.at > b.at

/** Whether another page would draw anything else: the time the app was last on screen is drawn nowhere. */
export const differs = (a: Reader, b: Reader): boolean =>
  JSON.stringify([a.seen, a.drafts, a.opened, a.away?.from, a.away?.to]) !== JSON.stringify([b.seen, b.drafts, b.opened, b.away?.from, b.away?.to])
