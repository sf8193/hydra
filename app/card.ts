import { registry, type SessionCard, type SessionInfo } from '../sessions/registry.js'
import type { WatchEntry } from '../connectors/github/pr-watch.js'
import type { ReplyStatus } from '../shared/tool-args.js'
import { homeStatusLabel, type HomeStatus } from '../infra/home-status.js'
import { formatDuration } from '../infra/util.js'

export type Card = SessionCard
/** What a reply's `status` does to the card: replaces it, keeps it (`null`), or is ignored and the session told why. */
export type CardResult = { kind: 'set'; card: Card } | { kind: 'keep' } | { kind: 'invalid'; why: string }

const MAX_FIELD = 200
const MAX_NEEDS = 5

// One line each, so the session's words cannot fake hydra's own lines (State:, PR watches:) beneath them.
const clean = (v: unknown): string | undefined => typeof v === 'string' ? v.replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, ' ').slice(0, MAX_FIELD) : undefined

/** The card a reply's `status` carries, stamped `at`. The schema asks for this shape; the model may still send another, so it is checked here. */
export function parseCard(status: ReplyStatus | null | undefined, at: number): CardResult {
  if (status === null) return { kind: 'keep' }
  if (typeof status !== 'object') return { kind: 'invalid', why: 'status is required: { doing, next, needs_you }, or null to keep your card' }
  const [doing, next] = [clean(status.doing), clean(status.next)]
  if (doing === undefined || next === undefined) return { kind: 'invalid', why: 'doing and next must be strings' }
  if (!doing && !next) return { kind: 'invalid', why: 'doing and next are both empty; send null to keep your card' }
  const needsYou = (Array.isArray(status.needs_you) ? status.needs_you : []).map(clean).filter((x): x is string => !!x).slice(0, MAX_NEEDS)
  return { kind: 'set', card: { doing, next, needsYou, at } }
}

/** Apply a posted reply's status to the session's card. `changed`: the card was replaced (the caller refreshes what shows it). `note`: a line for the reply's result when the status was ignored. */
export function recordCard(info: SessionInfo, status: ReplyStatus | null | undefined): { changed: boolean; note: string } {
  const r = parseCard(status, Date.now())
  if (r.kind === 'set') { info.card = r.card; registry.debouncedPersist() }
  return { changed: r.kind === 'set', note: r.kind === 'invalid' ? `\nstatus ignored: ${r.why}` : '' }
}

/** The card's fields in the order every surface shows them. */
export const cardFields = (c: Card): { label: 'Doing' | 'Next' | 'Needs you'; text: string }[] =>
  [{ label: 'Doing', text: c.doing }, { label: 'Next', text: c.next }, ...c.needsYou.map(text => ({ label: 'Needs you' as const, text }))]

export const cardAge = (card: Card, now: number): string => now - card.at < 60_000 ? 'just now' : `${formatDuration(now - card.at)} ago`

/** The session's own words and how old they are, for `where`. */
export const statusLines = (card: Card, now: number): string[] => [...cardFields(card).map(f => `${f.label}: ${f.text}`), `_updated ${cardAge(card, now)}_`]

/** The whole card: the session's words, then what hydra itself knows now (its state, its PR watches), so the card is never stale. */
export function formatCard(card: Card | undefined, facts: { state: HomeStatus; watches: WatchEntry[] }, now: number): string {
  return [
    ...(card ? statusLines(card, now) : ['_no status from the session yet_']),
    `State: ${homeStatusLabel(facts.state)}`,
    ...(facts.watches.length ? [`PR watches: ${facts.watches.map(w => `[#${w.prNumber}](${w.prUrl})`).join(', ')}`] : []),
  ].join('\n')
}

const PR_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/
/**
 * Slack links for the PRs a card's text names (`owner/repo#12`, `repo#12`, `PR #12`, `#12`), resolved against PR URLs the session
 * is known to own (its watches and deliverables). A name it can't resolve to one of them is left as text, never guessed.
 */
export function linkPrs(text: string, knownUrls: readonly string[]): string {
  const known = knownUrls.flatMap(u => { const m = PR_URL.exec(u); return m ? [{ owner: m[1], repo: m[2], n: m[3], url: m[0] }] : [] })
  return text.replace(/(?:\b([\w.-]+)\/)?(?:\b([\w.-]+))?#(\d+)\b/g, (whole, owner: string | undefined, repo: string | undefined, n: string) => {
    const hits = known.filter(k => k.n === n && (!repo || k.repo === repo) && (!owner || k.owner === owner))
    return hits.length === 1 ? `<${hits[0].url}|${whole}>` : whole
  })
}
