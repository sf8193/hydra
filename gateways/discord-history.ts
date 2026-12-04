// Reading a Discord channel's or thread's history back, a page at a time.
import type { Message } from 'discord.js'
import type { FetchedMessage, MessagePage } from './gateway.js'

/** The most messages Discord returns for one fetch. */
export const DISCORD_PAGE_SIZE = 100

/** Discord's answer for a message id that does not exist in the channel. */
const UNKNOWN_MESSAGE = 10008

/** What reading needs of a text channel: discord.js returns its messages newest first. */
type Readable = { messages: {
  fetch(opts: { limit: number; before?: string }): Promise<{ values(): IterableIterator<Message> }>
  fetch(id: string): Promise<Message>
} }

export function fetchedFromDiscord(m: Message): FetchedMessage {
  return { id: m.id, authorId: m.author.id, authorUsername: m.author.username, content: m.content, attachmentCount: m.attachments.size, createdAt: m.createdAt }
}

/** A page Discord returned newest first. A short page is the history's start, and so is a page reaching back past
 *  `since`; otherwise `next` is the page's oldest id, the following page's `before`. */
export function discordMessagePage(newestFirst: Message[], since?: Date): MessagePage {
  const messages = newestFirst.map(fetchedFromDiscord)
  const oldest = messages[messages.length - 1]
  const done = messages.length < DISCORD_PAGE_SIZE || (since !== undefined && oldest.createdAt < since)
  return done ? { messages } : { messages, next: oldest.id }
}

/** The newest `limit` messages (at most one page), oldest first. */
export async function readDiscordRecent(channel: Promise<Readable>, limit: number): Promise<FetchedMessage[]> {
  return [...(await (await channel).messages.fetch({ limit: Math.min(limit, DISCORD_PAGE_SIZE) })).values()].reverse().map(fetchedFromDiscord)
}

/** One page back from `cursor` (from the newest message when absent). */
export async function readDiscordPage(channel: Promise<Readable>, cursor?: string, since?: Date): Promise<MessagePage> {
  return discordMessagePage([...(await (await channel).messages.fetch({ limit: DISCORD_PAGE_SIZE, ...(cursor ? { before: cursor } : {}) })).values()], since)
}

/** One message, or null when Discord says it is not there. */
export async function readDiscordMessage(channel: Promise<Readable>, id: string): Promise<FetchedMessage | null> {
  try {
    return fetchedFromDiscord(await (await channel).messages.fetch(id))
  } catch (err) {
    if ((err as { code?: unknown })?.code === UNKNOWN_MESSAGE) return null
    throw err
  }
}
