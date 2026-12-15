import { gateway } from '../infra/config.js'
import { cacheSlackChannel, cacheSlackThread, cachedSlackChannel } from '../infra/artifacts.js'
import { parseArchiveUrl } from '../shared/slack-conversation.js'

const CONTEXT_LINK_DOMAINS = /slack\.com\/archives|linear\.app|notion\.so|incident\.io|app\.datadoghq\.com|sentry\.io|pagerduty\.com/
export const MAX_CONTEXT_LINKS = 5
const MAX_THREAD_SUMMARY_LEN = 60

/** Slack mrkdwn as the plain text the Home board stores: links as their text, other tokens and markup dropped, entities decoded. */
function stripMrkdwn(text: string): string {
  return text.replace(/<[^|>]+\|([^>]+)>/g, '$1').replace(/<[^>]+>/g, '').replace(/[*_~`]/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim()
}

export async function fetchSlackThreadSummary(url: string): Promise<string | null> {
  const parsed = parseArchiveUrl(url, true)
  if (!parsed) return null
  try {
    const msgs = await gateway.fetchMessages(`${parsed.channel}:${parsed.ts}`, 1)
    if (!msgs.length) return null
    const clean = stripMrkdwn(msgs[0].content)
    if (!clean) return null
    return clean.length > MAX_THREAD_SUMMARY_LEN
      ? clean.slice(0, MAX_THREAD_SUMMARY_LEN - 1) + '…'
      : clean
  } catch { return null }
}

/**
 * Learn what a Slack context link will be shown as: its channel's name (asked of Slack once per channel), and the text of the message it
 * names (a channel link names none). Returns how many names it learned; a link that is no Slack archive link, or whose lookups fail, teaches nothing.
 */
export async function warmContextLink(url: string): Promise<number> {
  const channel = parseArchiveUrl(url)?.channel
  if (!channel) return 0
  try {
    const [name, summary] = await Promise.all([
      cachedSlackChannel(channel) ? undefined : gateway.fetchChannel(channel).then(ch => ch.name, () => undefined),
      fetchSlackThreadSummary(url),
    ])
    if (name) cacheSlackChannel(channel, name)
    if (summary) cacheSlackThread(url, summary)
    return Number(!!name) + Number(!!summary)
  } catch { return 0 }
}

export function extractContextLinks(text: string): string[] {
  const links: string[] = []

  // Match URLs from Slack mrkdwn: <https://...|label> or bare https://...
  const urlRe = /https?:\/\/[^\s|>)]+/g
  let m: RegExpExecArray | null
  while ((m = urlRe.exec(text)) !== null) {
    const url = m[0].replace(/[.,;:!?)\]*_~`"']+$/, '')
    if (CONTEXT_LINK_DOMAINS.test(url)) links.push(url)
  }

  // Match Slack channel mentions: <#C0ABC123> or <#C0ABC123|channel-name>
  const channelRe = /<#([A-Z0-9]+)(?:\|([^>]+))?>/g
  while ((m = channelRe.exec(text)) !== null) {
    const channelId = m[1]
    const label = m[2] || channelId
    links.push(`slack:channel:${channelId}:${label}`)
  }

  return links
}
