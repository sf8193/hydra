import { registry, type SessionInfo, type SessionProgress } from '../sessions/registry.js'
import type { ReplyProgress } from '../shared/tool-args.js'
import { formatDuration } from '../infra/util.js'
import { firstChars } from '../shared/text.js'

/** What a reply's `progress` does to the session's: replaces it, keeps it (`null`), or is ignored and the session told why. */
export type ProgressResult = { kind: 'set'; progress: SessionProgress } | { kind: 'keep' } | { kind: 'invalid'; why: string }

const MAX_FIELD = 200
const MAX_NEEDS = 5

// One line each, so the session's words cannot fake hydra's own lines (State:, PR watches:) beneath them.
const clean = (v: unknown): string | undefined => typeof v === 'string' ? firstChars(v.replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, ' ').trim(), MAX_FIELD).trimEnd() : undefined

/** The progress a reply carries, stamped `at`. The schema asks for this shape; the model may still send another, so it is checked here. */
export function parseProgress(progress: ReplyProgress | null | undefined, at: number): ProgressResult {
  if (progress === null) return { kind: 'keep' }
  if (typeof progress !== 'object') return { kind: 'invalid', why: 'progress is required: { in_flight, next, needs_you }, or null to keep what you last said' }
  const [inFlight, next] = [clean(progress.in_flight), clean(progress.next)]
  if (inFlight === undefined || next === undefined) return { kind: 'invalid', why: 'in_flight and next must be strings' }
  if (!inFlight && !next) return { kind: 'invalid', why: 'in_flight and next are both empty; send null to keep what you last said' }
  const needs: unknown = progress.needs_you
  const needsYou = (Array.isArray(needs) ? needs : [needs]).map(clean).filter((x): x is string => !!x).slice(0, MAX_NEEDS)
  return { kind: 'set', progress: { inFlight, next, needsYou, at } }
}

/** Apply a posted reply's progress to the session. `changed`: it was replaced (the caller refreshes what shows it). `note`: a line for the reply's result when it was ignored. */
export function recordProgress(info: SessionInfo, progress: ReplyProgress | null | undefined): { changed: boolean; note: string } {
  const r = parseProgress(progress, Date.now())
  if (r.kind === 'set') { info.progress = r.progress; registry.debouncedPersist() }
  return { changed: r.kind === 'set', note: r.kind === 'invalid' ? `\nprogress ignored: ${r.why}` : '' }
}

/** The progress fields in the order every surface shows them. */
export const progressFields = (p: SessionProgress): { label: 'In flight' | 'Next' | 'Needs you'; text: string }[] =>
  [{ label: 'In flight', text: p.inFlight }, { label: 'Next', text: p.next }, ...p.needsYou.map(text => ({ label: 'Needs you' as const, text }))]

/** How long ago `at` was, to the minute: "just now", "5m ago", "2d 3h ago". */
export const ago = (at: number, now: number): string => now - at < 60_000 ? 'just now' : `${formatDuration(now - at)} ago`

export const progressAge = (p: SessionProgress, now: number): string => ago(p.at, now)
