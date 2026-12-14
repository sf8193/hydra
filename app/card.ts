import type { SessionInfo } from '../sessions/registry.js'
import type { WatchEntry } from '../connectors/github/pr-watch.js'
import { homeStatusLabel, type HomeStatus } from '../infra/home-status.js'
import { formatDuration } from '../infra/util.js'

/** What a session last said it is doing, on a reply's `status`: its "where we at" card. */
export type Card = NonNullable<SessionInfo['card']>
/** A status with neither doing nor next: the mod's fallback reply, which knows neither. The old card stays. */
export const NO_UPDATE = 'no update'

const MAX_FIELD = 200
const MAX_NEEDS = 5

// One line each, so the session's words cannot fake hydra's own lines (State:, PR watches:) beneath them.
const clean = (v: unknown): string | undefined => typeof v === 'string' ? v.replace(/[\r\n\u2028\u2029]+/g, ' ').slice(0, MAX_FIELD) : undefined
const fromJson = (s: string): unknown => { try { return JSON.parse(s) } catch { return undefined } }

/** The card a reply's `status` carries, stamped `at`. Long fields are cut, not refused; undefined only for a shape with no doing/next strings. */
export function parseCard(raw: unknown, at: number): Card | typeof NO_UPDATE | undefined {
  const status = typeof raw === 'string' ? fromJson(raw) : raw
  if (typeof status !== 'object' || status === null) return undefined
  const { doing, next, needs_you } = status as Record<string, unknown>
  const [d, n] = [clean(doing), clean(next)]
  if (d === undefined || n === undefined) return undefined
  if (!d && !n) return NO_UPDATE
  const needsYou = (Array.isArray(needs_you) ? needs_you : []).map(clean).filter((x): x is string => !!x).slice(0, MAX_NEEDS)
  return { doing: d, next: n, needsYou, at }
}

/** The session's own words and how old they are. */
export const cardAge = (card: Card, now: number): string => now - card.at < 60_000 ? 'just now' : `${formatDuration(now - card.at)} ago`

export function statusLines(card: Card, now: number): string[] {
  const age = cardAge(card, now)
  return [
    `Doing: ${card.doing}`,
    `Next: ${card.next}`,
    ...(card.needsYou.length ? [`Needs you: ${card.needsYou.join('; ')}`] : []),
    `_updated ${age}_`,
  ]
}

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
