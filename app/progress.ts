import { registry, type SessionInfo, type SessionProgress } from '../sessions/registry.js'
import type { ReplyProgress } from '../shared/tool-args.js'
import { formatDuration } from '../infra/util.js'

/** What a reply's `progress` does to the session's: replaces it, keeps it (`null`), or is ignored and the session told why. */
export type ProgressResult = { kind: 'set'; progress: SessionProgress } | { kind: 'keep' } | { kind: 'invalid'; why: string }

const MAX_FIELD = 200
const MAX_NEEDS = 5

/** The first `n` characters of `t`, counted by code point, so a cut never splits an emoji or other surrogate pair. */
export const firstChars = (t: string, n: number): string => Array.from(t).slice(0, n).join('')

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

export const progressAge = (p: SessionProgress, now: number): string => now - p.at < 60_000 ? 'just now' : `${formatDuration(now - p.at)} ago`

const PR_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/
/**
 * Slack links for the PRs a progress line names (`owner/repo#12`, `repo#12`, `PR #12`, `#12`), resolved against PR URLs the session
 * is known to own (its watches and deliverables). A name it can't resolve to one of them is left as text, never guessed.
 */
export function linkPrs(text: string, knownUrls: readonly string[]): string {
  // One entry per PR: a PR both watched and a deliverable is still one match.
  const known = [...new Map(knownUrls.flatMap(u => { const m = PR_URL.exec(u); return m ? [[m[0], { owner: m[1], repo: m[2], n: m[3], url: m[0] }] as const] : [] })).values()]
  return text.replace(/(?:\b([\w.-]+)\/)?(?:\b([\w.-]+))?#(\d+)\b/g, (whole, owner: string | undefined, repo: string | undefined, n: string) => {
    const hits = known.filter(k => k.n === n && (!repo || k.repo === repo) && (!owner || k.owner === owner))
    return hits.length === 1 ? `<${hits[0].url}|${whole}>` : whole
  })
}
