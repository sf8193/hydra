/**
 * Artifacts and context links, as the Home board lists them.
 *
 * Pure module (no config/gateway/registry imports) so it stays test-importable.
 *
 * An *artifact* is a deliverable a session produces — captured from its own
 * outbound replies (GitHub PRs, Arti design docs, Claude artifacts). This is
 * distinct from a session's *context links*, which are reference URLs extracted
 * from inbound messages routed to it (see router.ts).
 */

import type { CheckStatusType } from '../shared/board-links.js'
import { parseArchiveUrl } from '../shared/slack-conversation.js'
import type { BoardLink } from '../shared/home-board.js'
import { cutAtWord } from '../shared/text.js'

export const MAX_ARTIFACTS = 10

// Cache capacity — 2K entries per cache keeps peak RSS negligible even on
// long-lived daemons (20d+). Each entry is a short string pair; 2K × ~200B ≈ 400KB.
const CACHE_MAX = 2_000

/** Insert into a Map, evicting the oldest entry when the cap is reached. */
function boundedSet<V>(map: Map<string, V>, key: string, value: V, max: number = CACHE_MAX): void {
  if (!map.has(key) && map.size >= max) {
    map.delete(map.keys().next().value!)
  }
  map.set(key, value)
}

// In-memory PR title cache — populated at artifact capture time, used for rendering.
const prTitleCache = new Map<string, string>()
export function cachePrTitle(url: string, title: string): void { boundedSet(prTitleCache, url, title) }

// In-memory Slack channel name cache — keyed by channel ID (e.g. "C01NJ09D6UW").
const slackChannelNames = new Map<string, string>()
export function cacheSlackChannel(id: string, name: string): void { boundedSet(slackChannelNames, id, name) }
export const cachedSlackChannel = (id: string): string | undefined => slackChannelNames.get(id)

// In-memory Slack thread summary cache — keyed by archive URL.
const slackThreadSummaries = new Map<string, string>()
export function cacheSlackThread(url: string, summary: string): void { boundedSet(slackThreadSummaries, url, summary) }
export const cachedPrTitle = (url: string): string | undefined => prTitleCache.get(url)
export const cachedSlackThread = (url: string): string | undefined => slackThreadSummaries.get(url)

// Strict per-type matchers. Each captures the pieces needed to build a *canonical*
// URL — so trailing markdown (`*`, `**`), quotes/brackets (["url"]), HTML entities
// (…/&lt;id), comment/review anchors (#discussion_r…), query strings, `http` vs
// `https`, and Arti version suffixes all normalize away. This keeps storage clean
// and makes plain-string dedup reliable (no need to grab-a-blob then trim).
// Domains are deliberately disjoint from the inbound context-link domains.
const ARTIFACT_MATCHERS: Array<{ re: RegExp; canonical: (m: RegExpExecArray) => string }> = [
  { re: /https?:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)/g,
    canonical: m => `https://github.com/${m[1]}/${m[2]}/pull/${m[3]}` },
  { re: /https?:\/\/arti\.(?:internal\.)?angellist\.com\/s\/([A-Za-z0-9._-]+)/g,
    canonical: m => `https://arti.internal.angellist.com/s/${m[1]}` },  // drop version → link to latest
  { re: /https?:\/\/claude\.ai\/public\/artifacts\/([A-Za-z0-9._-]+)/g,
    canonical: m => `https://claude.ai/public/artifacts/${m[1]}` },
]

/** Extract canonical artifact URLs from text. Dedupes; grouped by type. */
export function extractArtifactLinks(text: string): string[] {
  const links: string[] = []
  for (const { re, canonical } of ARTIFACT_MATCHERS) {
    re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) links.push(canonical(m))
  }
  return [...new Set(links)]
}

/** Re-canonicalize an already-stored list, dropping entries that no longer parse. */
export function sanitizeArtifacts(list: string[]): string[] {
  const out: string[] = []
  for (const u of list) out.push(...extractArtifactLinks(u))
  return [...new Set(out)]
}

/** What a link points at, where two URLs can name the same thing: a PR (owner/repo#N), a Linear issue (its key), a Slack thread (channel and root). */
function linkIdentity(url: string): string | null {
  const pr = url.match(/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/)
  if (pr) return `pr:${pr[1]}/${pr[2]}#${pr[3]}`.toLowerCase()
  const issue = linearIssue(url)
  if (issue) return `linear:${issue.workspace}/${issue.key}`
  const archive = parseArchiveUrl(url, true)
  return archive ? `slack:${archive.channel}:${archive.threadTs ?? archive.ts}` : null
}

const LINEAR_TITLE_MAX = 48

/** A Linear issue link's workspace, key (`ENG-123`) and the words of its URL's slug, which Linear makes from the issue's title. */
export function linearIssue(url: string): { workspace: string; key: string; slugWords?: string } | null {
  const m = url.match(/^https?:\/\/linear\.app\/([^/\s]+)\/issue\/([A-Za-z][A-Za-z0-9]*-\d+)(?:\/([a-z0-9-]+))?/)
  if (!m) return null
  const words = m[3]?.split('-').filter(Boolean).join(' ')
  return { workspace: m[1]!.toLowerCase(), key: m[2]!.toUpperCase(), ...(words ? { slugWords: words } : {}) }
}

/**
 * Merge newly-found artifact URLs into a session's existing list. Dedupes,
 * keeps the newest `max`, and reports whether anything new was actually added
 * (callers use `changed` to skip a dashboard refresh when nothing changed).
 * Set insertion order preserves existing-then-new, so slice(-max) keeps newest.
 */
export function mergeArtifacts(
  existing: string[] | undefined,
  found: string[],
  max: number = MAX_ARTIFACTS,
): { next: string[]; changed: boolean } {
  const set = new Set(existing ?? [])
  const before = set.size
  for (const url of found) set.add(url)
  if (set.size === before) return { next: existing ?? [], changed: false }
  return { next: [...set].slice(-max), changed: true }
}

/** One artifact URL as a board link: a PR by its title (or repo#N), an Arti doc by its slug, a Claude artifact, else its host. */
export function artifactLink(link: string): BoardLink {
  const pr = link.match(/github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/)
  if (pr) {
    const title = prTitleCache.get(link)
    return { kind: 'artifact', url: link, label: title || `${pr[1]}#${pr[2]}`, ...(title && { title }) }
  }
  const arti = link.match(/arti\.(?:internal\.)?angellist\.com\/s\/([^/\s]+)/)
  if (arti) return { kind: 'artifact', url: link, label: `Arti: ${arti[1]}` }
  if (/claude\.ai\/public\/artifacts/.test(link)) return { kind: 'artifact', url: link, label: 'Claude artifact' }
  return { kind: 'artifact', url: link, label: hostOf(link) }
}

const hostOf = (link: string): string => { try { return new URL(link).hostname.replace(/^www\./, '') } catch { return 'link' } }

/** One context (inbound-reference) URL as a board link: a Slack channel by name, a Slack thread by its first message or its channel, a Linear issue by its key and title words, else by its service. */
export function contextLink(link: string): BoardLink {
  // Slack channel mention: slack:channel:C0ABC123:channel-name
  const channelMatch = link.match(/^slack:channel:([A-Z0-9]+):(.+)$/)
  if (channelMatch) return { kind: 'channel', channelId: channelMatch[1]!, name: channelMatch[2]! }
  // Slack thread/message — use thread root summary if available, else channel name
  const archive = parseArchiveUrl(link, true)
  if (archive) {
    const summary = slackThreadSummaries.get(link)
    if (summary) return { kind: 'context', url: link, label: summary }
    const channelName = slackChannelNames.get(archive.channel)
    return { kind: 'context', url: link, label: channelName ? `Slack thread in #${channelName}` : 'Slack thread' }
  }
  const issue = linearIssue(link)
  if (issue) return { kind: 'context', url: link, label: issue.slugWords ? `${issue.key} ${cutAtWord(issue.slugWords, LINEAR_TITLE_MAX)}` : issue.key }
  let label: string
  if (parseArchiveUrl(link)) label = 'Slack thread'
  else if (/linear\.app/.test(link)) label = 'Linear'
  else if (/incident\.io/.test(link)) label = 'Incident'
  else if (/datadoghq\.com/.test(link)) label = 'Datadog'
  else if (/sentry\.io/.test(link)) label = 'Sentry'
  else if (/notion\.so/.test(link)) label = 'Notion'
  else if (/pagerduty\.com/.test(link)) label = 'PagerDuty'
  else label = hostOf(link)
  return { kind: 'context', url: link, label }
}

export type WatchLine = { prUrl: string; title?: string; prNumber: number; lastCheckStatus: CheckStatusType }

/**
 * A session's three link sources as one list, in priority order (watches → artifacts, newest first → context links), deduped
 * across sources and capped at `max`. Dedup is by exact URL *and* by PR identity (owner/repo/#), so a PR that is
 * both watched and captured as an artifact shows once — as the watch (with its title + CI status).
 */
export function boardLinks(input: {
  watches: WatchLine[]
  artifacts: string[]
  contextLinks: string[]
  max?: number
}): BoardLink[] {
  const max = input.max ?? 5
  const links: BoardLink[] = []
  const seen = new Set<string>()

  // Mark a URL (and what it points at, where known) as seen. Returns false if either was
  // already seen — caller skips it.
  const claim = (url: string): boolean => {
    const id = linkIdentity(url)
    if (seen.has(url) || (id && seen.has(id))) return false
    seen.add(url)
    if (id) seen.add(id)
    return true
  }

  for (const w of input.watches) {
    if (links.length >= max) break
    if (!claim(w.prUrl)) continue
    links.push({ kind: 'watch', url: w.prUrl, label: w.title || `#${w.prNumber}`, ...(w.title && { title: w.title }), check: w.lastCheckStatus })
  }

  // Stored oldest first: the cap keeps the newest.
  for (const link of input.artifacts.toReversed()) {
    if (links.length >= max) break
    if (!claim(link)) continue
    links.push(artifactLink(link))
  }

  for (const link of input.contextLinks) {
    if (links.length >= max) break
    if (!claim(link)) continue
    links.push(contextLink(link))
  }

  return links
}
