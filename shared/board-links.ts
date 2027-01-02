/**
 * Pure link, CI mark, and PR-mention helpers shared by the Home board, feeds, and renderers.
 * Extracted from shared/home-board.ts to keep board modules small and cohesive.
 */

import { isPrPage, PR, prKey } from './pr-url.js'

/** A URL as one key, so the same page spelled two ways is one link. GitHub reads a PR's owner and repo in any case. */
export const linkKey = (url: string): string => { try { const { href } = new URL(url), https = href.replace(/^http:/, 'https:'); return PR.test(https) ? https.replace(PR, pr => pr.toLowerCase()) : href } catch { return url } }

export type CheckStatusType = 'pending' | 'success' | 'failure' | 'unknown'
/** A watched PR's checks in words. */
export const CHECK_WORDS: Record<CheckStatusType, string | undefined> = { success: 'checks passed', failure: 'checks failed', pending: 'checks running', unknown: undefined }

/** The prKey of the PR whose page or /files a link opens, which a CI mark is for; a comment or commit in one is a link of its own. */
export const ciKey = (url: string): string => isPrPage(url) ? prKey(url) : linkKey(url)

/** What the watches of a PR know of its checks, by any spelling of its address: one that only waits for the close never learns them. */
export const checksOf = (watches: readonly { prUrl: string; lastCheckStatus: CheckStatusType }[]): ((prUrl: string) => CheckStatusType) => {
  const known = new Map(watches.filter(w => w.lastCheckStatus !== 'unknown').map(w => [prKey(w.prUrl), w.lastCheckStatus]))
  return url => known.get(prKey(url)) ?? 'unknown'
}

/** As linkKey, a trailing slash apart. */
export const slashlessKey = (url: string): string => linkKey(url).replace(/\/+$/, '')

/** Whether two URLs are one link. */
export const sameLink = (a: string, b: string): boolean => slashlessKey(a) === slashlessKey(b)

/** The links of a line without a repeat: none equal to a URL the line already draws (`seen`: its key's, its move's, its chip's), none twice. The one filter every line drawer uses. */
export const dropRepeats = (links: readonly string[], seen: readonly (string | undefined)[]): string[] => links.filter((l, n, all) => !seen.some(s => s && sameLink(l, s)) && all.findIndex(o => sameLink(o, l)) === n)

const THREAD_LINK = /^https:\/\/(?:(?:ptb\.|canary\.)?discord(?:app)?\.com\/channels\/|(?:[\w-]+\.)+slack\.com\/archives\/)/
/** A Slack message, thread or draft: a link into the operator's Slack, not a hydra thread. An Enterprise Grid workspace's host has more than one part (`org.enterprise.slack.com`). */
const SLACK_LINK = /^https:\/\/(?:[\w-]+\.)+slack\.com\//
/** A maintenance task's page (`/maintenance_tasks/`): a task to run. */
const TASK_PATH = /\/maintenance_tasks\//

/** The kinds of link that may draw with an icon (`[home] link_icons`, shared/link-icons.ts): anything in Slack, and a maintenance task. */
export const LINK_KINDS = ['slack', 'task'] as const
export type LinkKind = (typeof LINK_KINDS)[number]
const KIND_WORDS: Readonly<Record<LinkKind, string>> = { slack: 'Slack', task: 'task' }

/** What kind of link `url` is, when it is one of LINK_KINDS: the one place a link's kind is told. */
export function linkKind(url: string): LinkKind | undefined {
  if (SLACK_LINK.test(url)) return 'slack'
  if (THREAD_LINK.test(url)) return undefined
  return TASK_PATH.test(new URL(url).pathname) ? 'task' : undefined
}

/** The word a link is named by when nothing names what it opens and its host is not to be drawn (linkLabel's `host` false). */
export const LINK_WORD = 'link'

/** A short name for a link, saying what it opens: "PR #10216", "Issue #4", a Linear key, "Slack" for anything in Slack, "thread" for a Discord thread, "task" for a maintenance task, else its host (`host` false: LINK_WORD). */
export function linkLabel(url: string, host = true): string {
  const kind = linkKind(url)
  if (kind) return KIND_WORDS[kind]
  if (THREAD_LINK.test(url)) return 'thread'
  const u = new URL(url)
  const path = u.pathname
  const gh = u.hostname === 'github.com' ? /^\/[^/]+\/[^/]+\/(pull|issues)\/(\d+)/.exec(path) : null
  if (gh) return `${gh[1] === 'pull' ? 'PR' : 'Issue'} #${gh[2]}`
  const lin = u.hostname === 'linear.app' ? /\/issue\/([A-Za-z]+-\d+)/.exec(path) : null
  if (lin) return lin[1]!
  return host ? u.hostname.replace(/^www\./, '').slice(0, 30) : LINK_WORD
}

/** A CI state as one mark, or nothing for a state with none. */
export function ciMark(check: string): string {
  switch (check) {
    case 'success': return '✓'
    case 'failure': return '✗'
    case 'pending': return '⏳'
    default: return ''
  }
}

const PR_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/

/**
 * `text` in runs, each PR it names (`owner/repo#12`, `repo#12`, `PR #12`, `#12`) carrying the URL it resolves to among `knownUrls`
 * (the session's own PRs). A name that resolves to none of them, or to more than one, stays text: never guessed.
 */
export function prMentions(text: string, knownUrls: readonly string[]): { text: string; url?: string }[] {
  // One entry per PR: a PR both watched and a deliverable is still one match.
  const known = [...new Map(knownUrls.flatMap(u => { const m = PR_URL.exec(u); return m ? [[m[0].toLowerCase(), { owner: m[1]!.toLowerCase(), repo: m[2]!.toLowerCase(), n: m[3], url: m[0] }] as const] : [] })).values()]
  const out: { text: string; url?: string }[] = []
  let at = 0
  for (const m of text.matchAll(/(?:\b([\w.-]+)\/)?(?:\b([\w.-]+))?#(\d+)\b/g)) {
    const [whole, owner, repo, n] = m
    const hits = known.filter(k => k.n === n && (!repo || k.repo === repo.toLowerCase()) && (!owner || k.owner === owner.toLowerCase()))
    if (hits.length !== 1) continue
    if (m.index > at) out.push({ text: text.slice(at, m.index) })
    out.push({ text: whole, url: hits[0]!.url })
    at = m.index + whole.length
  }
  if (at < text.length) out.push({ text: text.slice(at) })
  return out
}
