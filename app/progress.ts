import { registry, type SessionInfo, type SessionProgress } from '../sessions/registry.js'
import type { ReplyProgress } from '../shared/tool-args.js'
import type { ProgressOverview } from '../shared/home-board.js'
import { formatDuration } from '../infra/util.js'
import { firstChars } from '../shared/text.js'

/** What a reply's `progress` does to the session's: replaces it (`note`: what of its overview was dropped or cut), keeps it (`null`), or is ignored and the session told why. */
export type ProgressResult = { kind: 'set'; progress: SessionProgress; note?: string } | { kind: 'keep' } | { kind: 'invalid'; why: string }

const MAX_FIELD = 200
const MAX_NEEDS = 5
const OVERVIEW_GROUPS = 4
const OVERVIEW_ITEMS = 8
const MAX_LABEL = 40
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

/** The overview a reply carries: cut to the bounds and its bad links dropped (both said in `note`), or refused whole (`why`). */
function parseOverview(raw: unknown): { overview: ProgressOverview; note: string } | { why: string } {
  const o = record(raw)
  const headline = clean(o?.headline)
  if (!o || !headline) return { why: 'overview needs { headline, groups: [{ label, items: [{ text, url?, thread? }] }] }' }
  if (!Array.isArray(o.groups)) return { why: 'overview.groups must be a list' }
  const dropped = { n: 0 }
  const cuts: string[] = []
  const groups: ProgressOverview['groups'] = []
  for (const g of o.groups.slice(0, OVERVIEW_GROUPS)) {
    const label = clean(record(g)?.label)
    const items: unknown = record(g)?.items
    if (!label || !Array.isArray(items)) return { why: 'each overview group needs a label and a list of items' }
    const kept: ProgressOverview['groups'][number]['items'] = []
    for (const it of items.slice(0, OVERVIEW_ITEMS)) {
      const text = clean(record(it)?.text)
      if (!text) return { why: 'each overview item needs text' }
      const [url, thread] = [link(record(it)?.url, dropped), link(record(it)?.thread, dropped)]
      kept.push({ text, ...(url ? { url } : {}), ...(thread ? { thread } : {}) })
    }
    if (items.length > OVERVIEW_ITEMS) cuts.push(`${label}: ${items.length} items, kept ${OVERVIEW_ITEMS}`)
    groups.push({ label: firstChars(label, MAX_LABEL).trimEnd(), items: kept })
  }
  if (o.groups.length > OVERVIEW_GROUPS) cuts.push(`${o.groups.length} groups, kept ${OVERVIEW_GROUPS}`)
  const notes = [...(cuts.length ? [`overview cut: ${cuts.join('; ')}`] : []), ...(dropped.n ? [`overview dropped ${dropped.n} links that are not http(s) URLs`] : [])]
  return { overview: { headline, groups }, note: notes.join('; ') }
}

/**
 * The progress a reply carries, stamped `at`. Its overview: absent keeps `prior` (the session's last), null clears, an object replaces;
 * one that cannot be read leaves `prior` and the note says why. The schema asks for this shape; the model may still send another, so it is checked here.
 */
export function parseProgress(progress: ReplyProgress | null | undefined, at: number, prior?: ProgressOverview): ProgressResult {
  if (progress === null) return { kind: 'keep' }
  if (typeof progress !== 'object') return { kind: 'invalid', why: 'progress is required: { in_flight, next, needs_you }, or null to keep what you last said' }
  const [inFlight, next] = [clean(progress.in_flight), clean(progress.next)]
  if (inFlight === undefined || next === undefined) return { kind: 'invalid', why: 'in_flight and next must be strings' }
  if (!inFlight && !next) return { kind: 'invalid', why: 'in_flight and next are both empty; send null to keep what you last said' }
  const needs: unknown = progress.needs_you
  const needsYou = (Array.isArray(needs) ? needs : [needs]).map(clean).filter((x): x is string => !!x).slice(0, MAX_NEEDS)
  let overview = prior, note = ''
  if (progress.overview === null) overview = undefined
  else if (progress.overview !== undefined) {
    const r = parseOverview(progress.overview)
    if ('why' in r) note = `overview dropped: ${r.why}`
    else ({ overview, note } = r)
  }
  return { kind: 'set', progress: { inFlight, next, needsYou, at, ...(overview ? { overview } : {}) }, ...(note ? { note } : {}) }
}

/** Apply a posted reply's progress to the session. `changed`: it was replaced (the caller refreshes what shows it). `note`: a line for the reply's result when it was ignored. */
export function recordProgress(info: SessionInfo, progress: ReplyProgress | null | undefined): { changed: boolean; note: string } {
  const r = parseProgress(progress, Date.now(), info.progress?.overview)
  if (r.kind === 'set') { info.progress = r.progress; registry.debouncedPersist() }
  return { changed: r.kind === 'set', note: r.kind === 'invalid' ? `\nprogress ignored: ${r.why}` : r.kind === 'set' && r.note ? `\n${r.note}` : '' }
}

/** The progress fields in the order every surface shows them. */
export const progressFields = (p: SessionProgress): { label: 'In flight' | 'Next' | 'Needs you'; text: string }[] =>
  [{ label: 'In flight', text: p.inFlight }, { label: 'Next', text: p.next }, ...p.needsYou.map(text => ({ label: 'Needs you' as const, text }))]

/** How long ago `at` was, to the minute: "just now", "5m ago", "2d 3h ago". */
export const ago = (at: number, now: number): string => now - at < 60_000 ? 'just now' : `${formatDuration(now - at)} ago`

export const progressAge = (p: SessionProgress, now: number): string => ago(p.at, now)
