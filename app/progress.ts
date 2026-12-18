import { registry, type SessionInfo, type SessionProgress } from '../sessions/registry.js'
import type { ReplyProgress } from '../shared/tool-args.js'
import { ITEM_NAME_MAX, type OverviewHolder, type OverviewItem, type ProgressOverview } from '../shared/home-board.js'
import { formatDuration } from '../infra/util.js'
import { firstChars } from '../shared/text.js'

/** What a reply's `progress` does to the session's: replaces it (`note`: what of its overview was dropped or cut), keeps it (`null`), or is ignored and the session told why. */
export type ProgressResult = { kind: 'set'; progress: SessionProgress; note?: string } | { kind: 'keep' } | { kind: 'invalid'; why: string }

const MAX_FIELD = 200
const MAX_NEEDS = 5
const OVERVIEW_ITEMS = 24
const OVERVIEW_LINKS = 3
const MAX_KEY = 40
const MAX_URL = 500

// One line each, so the session's words cannot fake hydra's own lines (State:, PR watches:) beneath them.
const clean = (v: unknown): string | undefined => typeof v === 'string' ? firstChars(v.replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, ' ').trim(), MAX_FIELD).trimEnd() : undefined

/** A link as the URL it names, or undefined for anything but a short http(s) one. Counted in `dropped` when given and refused. */
function link(v: unknown, dropped: { n: number }): string | undefined {
  if (v === undefined || v === null) return undefined
  try {
    const u = new URL(String(v))
    if ((u.protocol === 'http:' || u.protocol === 'https:') && u.href.length <= MAX_URL) return u.href
  } catch { /* not a URL */ }
  dropped.n++
  return undefined
}

const record = (v: unknown): Record<string, unknown> | undefined => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined

/** The overview a reply carries: cut to the bounds and its bad links and times dropped (both said in `note`), or refused whole (`why`). */
function parseOverview(raw: unknown, at: number, prior?: ProgressOverview): { overview: ProgressOverview; note: string } | { why: string } {
  const o = record(raw)
  if (!o || !Array.isArray(o.items)) return { why: 'overview needs { lead?, items: [{ key, name?, builder?, url?, move, holder, since?, links? }] }' }
  const dropped = { n: 0 }
  let badTimes = 0, cutLinks = 0, badLists = 0
  const items: OverviewItem[] = []
  for (const raw of o.items.slice(0, OVERVIEW_ITEMS)) {
    const it = record(raw)
    const [key, move] = [clean(it?.key), clean(it?.move)]
    const h = it?.holder
    const ext = clean(record(h)?.external)
    const holder: OverviewHolder | undefined = h === 'you' || h === 'me' ? h : ext ? { external: firstChars(ext, MAX_KEY).trimEnd() } : undefined
    if (!it || !key || !move || !holder) return { why: 'each overview item needs a key, a move and a holder ("you", "me" or { external: name })' }
    const url = link(it.url, dropped)
    const rawLinks = it.links === undefined || it.links === null ? [] : Array.isArray(it.links) ? it.links : (badLists++, [])
    if (rawLinks.length > OVERVIEW_LINKS) cutLinks++
    const links = rawLinks.slice(0, OVERVIEW_LINKS).map(l => link(l, dropped)).filter((l): l is string => !!l)
    const since = it.since === undefined || it.since === null ? NaN : typeof it.since === 'string' ? Date.parse(it.since) : (badTimes++, NaN)
    if (it.since !== undefined && it.since !== null && Number.isNaN(since) && typeof it.since === 'string') badTimes++
    const itemKey = firstChars(key, MAX_KEY).trimEnd()
    // A name past ITEM_NAME_MAX refuses the overview, like a missing key: a name is never cut mid-word, and the session is told why.
    const short = clean(it.name)
    if (short && [...short].length > ITEM_NAME_MAX) return { why: `item ${itemKey} has a name of more than ${ITEM_NAME_MAX} characters: a name is 2 to 4 words` }
    const builder = clean(it.builder) ? firstChars(clean(it.builder)!, MAX_KEY).trimEnd() : undefined
    // The same key with the same holder, sent again, is the same item: it keeps the time hydra first saw it.
    const before = prior?.items.find(p => p.key.toLowerCase() === itemKey.toLowerCase() && JSON.stringify(p.holder) === JSON.stringify(holder))
    items.push({ key: itemKey, seen: before?.seen ?? at, ...(short ? { name: short } : {}), ...(builder ? { builder } : {}), ...(url ? { url } : {}), move, holder, ...(Number.isNaN(since) ? {} : { since }), ...(links.length ? { links } : {}) })
  }
  const lead = clean(o.lead)
  const notes = [
    ...(o.items.length > OVERVIEW_ITEMS ? [`overview cut: ${o.items.length} items, kept ${OVERVIEW_ITEMS}`] : []),
    ...(cutLinks ? [`overview cut: ${cutLinks} items had more than ${OVERVIEW_LINKS} links, kept ${OVERVIEW_LINKS}`] : []),
    ...(badLists ? [`overview dropped the links of ${badLists} items: links must be a list`] : []),
    ...(dropped.n ? [`overview dropped ${dropped.n} links that are not http(s) URLs`] : []),
    ...(badTimes ? [`overview dropped ${badTimes} times that are not ISO 8601`] : []),
  ]
  return { overview: { ...(lead ? { lead } : {}), items, at }, note: notes.join('; ') }
}

/**
 * The progress a reply carries, stamped `at`. Its overview: absent keeps `prior` (the session's last), null clears, an object replaces;
 * one that cannot be read leaves `prior` and the note says why. The schema asks for this shape; the model may still send another, so it is checked here.
 */
export function parseProgress(progress: ReplyProgress | null | undefined, at: number, prior?: SessionProgress): ProgressResult {
  if (progress === null) return { kind: 'keep' }
  if (typeof progress !== 'object') return { kind: 'invalid', why: 'progress is required: { in_flight, next, needs_you }, or null to keep what you last said' }
  const [inFlight, next] = [clean(progress.in_flight), clean(progress.next)]
  if (inFlight === undefined || next === undefined) return { kind: 'invalid', why: 'in_flight and next must be strings' }
  if (!inFlight && !next) return { kind: 'invalid', why: 'in_flight and next are both empty; send null to keep what you last said' }
  const needs: unknown = progress.needs_you
  const needsYou = (Array.isArray(needs) ? needs : [needs]).map(clean).filter((x): x is string => !!x).slice(0, MAX_NEEDS)
  let overview = prior?.overview, note = ''
  if (progress.overview === null) overview = undefined
  else if (progress.overview !== undefined) {
    const r = parseOverview(progress.overview, at, prior?.overview)
    if ('why' in r) note = `overview dropped: ${r.why}`
    else ({ overview, note } = r)
  }
  // The overview speaks for the operator's needs in the reply that sends it (linesAreNeeds): a line beside it is not shown, and the session is told.
  if (needsYou.length && overview && overview.at >= at) note = [note, 'needs_you is not shown beside an overview sent in the same reply; put it in the overview as an item held by "you"'].filter(Boolean).join('; ')
  // A line sent again keeps the time it was first seen; one the session stopped sending is forgotten.
  const needsSeen = Object.fromEntries(needsYou.map(t => [t.toLowerCase(), prior?.needsSeen?.[t.toLowerCase()] ?? (prior?.needsYou.some(p => p.toLowerCase() === t.toLowerCase()) ? prior.at : at)]))
  return { kind: 'set', progress: { inFlight, next, needsYou, at, needsSeen, ...(overview ? { overview } : {}) }, ...(note ? { note } : {}) }
}

/** Apply a posted reply's progress to the session. `changed`: it was replaced (the caller refreshes what shows it). `note`: a line for the reply's result when it was ignored. */
export function recordProgress(info: SessionInfo, progress: ReplyProgress | null | undefined): { changed: boolean; note: string } {
  const r = parseProgress(progress, Date.now(), info.progress)
  if (r.kind === 'set') { info.progress = r.progress; registry.debouncedPersist() }
  return { changed: r.kind === 'set', note: r.kind === 'invalid' ? `\nprogress ignored: ${r.why}` : r.kind === 'set' && r.note ? `\n${r.note}` : '' }
}

/** The progress fields in the order every surface shows them. */
export const progressFields = (p: SessionProgress): { label: 'In flight' | 'Next' | 'Needs you'; text: string }[] =>
  [{ label: 'In flight', text: p.inFlight }, { label: 'Next', text: p.next }, ...p.needsYou.map(text => ({ label: 'Needs you' as const, text }))]

/** How long ago `at` was, to the minute: "just now", "5m ago", "2d 3h ago". */
export const ago = (at: number, now: number): string => now - at < 60_000 ? 'just now' : `${formatDuration(now - at)} ago`
