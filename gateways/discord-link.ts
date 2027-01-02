import { readDiscordMessage, type Readable } from './discord-history.js'
import type { FetchedMessage } from './gateway.js'

/** Discord's hosts, whole: the site, its old name, and the test builds people run. */
const HOST = String.raw`(?:ptb\.|canary\.)?discord(?:app)?\.com`
const MESSAGE_LINK = new RegExp(String.raw`^https://${HOST}/channels/(?:\d+|@me)/(\d+)/(\d+)$`)

/** The message a Discord message link names, when it lies in `within` (a thread or channel id); undefined for any other link or a message that cannot be read. */
export async function readDiscordLink(url: string, within: string, channelOf: (id: string) => Promise<Readable>): Promise<FetchedMessage | undefined> {
  const link = url.match(MESSAGE_LINK)
  if (!link || link[1] !== within) return undefined
  try {
    return await readDiscordMessage(channelOf(within), link[2]) ?? undefined
  } catch { return undefined }
}

const DISCORD_ME_LINK = new RegExp(String.raw`^https?://${HOST}/channels/@me(?:/(.*))?$`, 'i')
const DISCORD_ME_PATH = /^(\d+)(?:\/(\d+))?\/?([?#].*)?$/
const DISCORD_GUILD_URL = new RegExp(String.raw`^https?://${HOST}/channels/(\d+)/\d+`, 'i')
const UNPLACED_WHY = 'Discord @me link could not be placed to a known thread or DM; use the full server link'

export type CachedDiscordChannel = { guildId?: string | null; isDMBased?: () => boolean }

/**
 * Resolve a Discord `@me` link before hydra stores it:
 * - Any other URL is returned unchanged.
 * - `@me/<threadId>` or `@me/<threadId>/<messageId>`: if the channel is cached with a `guildId`, or `knownThreadUrl(threadId)` holds a guild URL,
 *   rewrite `@me` to that server id.
 * - If the channel is cached as a real DM, keep it unchanged.
 * - Otherwise (unknown channel or malformed `@me` path), return `{ why }` so the caller drops it and tells the session.
 */
export function resolveDiscordLink(
  url: string,
  cachedChannel: (id: string) => CachedDiscordChannel | undefined,
  knownThreadUrl?: (id: string) => string | undefined,
): { url: string } | { why: string } {
  const me = DISCORD_ME_LINK.exec(url)
  if (!me) return { url }
  const path = me[1] ? DISCORD_ME_PATH.exec(me[1]) : null
  if (!path) return { why: UNPLACED_WHY }
  const [, channelId, messageId, suffix = ''] = path
  const cached = cachedChannel(channelId!)
  if (cached) {
    if (cached.guildId) return { url: `https://discord.com/channels/${cached.guildId}/${channelId}${messageId ? `/${messageId}` : ''}${suffix}` }
    if (cached.isDMBased ? cached.isDMBased() : cached.guildId === null) return { url }
  }
  const known = knownThreadUrl?.(channelId!)
  if (known) {
    const guild = DISCORD_GUILD_URL.exec(known)?.[1]
    if (guild) return { url: `https://discord.com/channels/${guild}/${channelId}${messageId ? `/${messageId}` : ''}${suffix}` }
  }
  return { why: UNPLACED_WHY }
}
