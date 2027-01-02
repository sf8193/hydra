/**
 * The link labels the classic Slack Home tab shows: a frozen copy of infra/artifacts.ts's board links, so the
 * newer labels ("BANK-1 title", "Slack thread in #x") do not reach that tab. It reads the caches infra/artifacts.ts fills.
 */

import { cachedPrTitle, cachedSlackChannel, cachedSlackThread } from '../infra/artifacts.js'
import type { ClassicLink } from '../shared/home-board-classic.js'
import { parseArchiveUrl } from '../shared/slack-conversation.js'

type WatchLine = { prUrl: string; title?: string; prNumber: number; lastCheckStatus: string }

const prIdentity = (url: string): string | null => {
  const m = url.match(/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/)
  return m ? `pr:${m[1]}/${m[2]}#${m[3]}`.toLowerCase() : null
}

const hostOf = (link: string): string => { try { return new URL(link).hostname.replace(/^www\./, '') } catch { return 'link' } }

function artifactLink(link: string): ClassicLink {
  const pr = link.match(/github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/)
  if (pr) return { kind: 'artifact', url: link, label: cachedPrTitle(link) || `${pr[1]}#${pr[2]}` }
  const arti = link.match(/arti\.(?:internal\.)?angellist\.com\/s\/([^/\s]+)/)
  if (arti) return { kind: 'artifact', url: link, label: `Arti: ${arti[1]}` }
  if (/claude\.ai\/public\/artifacts/.test(link)) return { kind: 'artifact', url: link, label: 'Claude artifact' }
  return { kind: 'artifact', url: link, label: hostOf(link) }
}

function contextLink(link: string): ClassicLink {
  const channelMatch = link.match(/^slack:channel:([A-Z0-9]+):(.+)$/)
  if (channelMatch) return { kind: 'channel', channelId: channelMatch[1]!, name: channelMatch[2]! }
  const archive = parseArchiveUrl(link, true)
  if (archive) {
    const summary = cachedSlackThread(link)
    if (summary) return { kind: 'context', url: link, label: summary }
    const channelName = cachedSlackChannel(archive.channel)
    return { kind: 'context', url: link, label: channelName ? `thread in #${channelName}` : 'Slack thread' }
  }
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

/** A session's watches, then artifacts, then context links as one list, deduped by URL and by PR, at most `max`. */
export function classicLinks(input: { watches: WatchLine[]; artifacts: string[]; contextLinks: string[]; max?: number }): ClassicLink[] {
  const max = input.max ?? 5
  const links: ClassicLink[] = []
  const seen = new Set<string>()
  const claim = (url: string): boolean => {
    const pr = prIdentity(url)
    if (seen.has(url) || (pr && seen.has(pr))) return false
    seen.add(url)
    if (pr) seen.add(pr)
    return true
  }
  for (const w of input.watches) {
    if (links.length >= max) break
    if (!claim(w.prUrl)) continue
    links.push({ kind: 'watch', url: w.prUrl, label: w.title || `#${w.prNumber}`, check: w.lastCheckStatus })
  }
  for (const link of input.artifacts) {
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
