import type { Message } from 'discord.js'
import type { FetchedMessage } from './gateway.js'

/** The message a Discord message link names, when it lies in `within` (a thread or channel id); undefined for any other link or a message that cannot be read. */
export async function readDiscordLink(url: string, within: string, channelOf: (id: string) => Promise<{ messages: { fetch: (id: string) => Promise<Message> } }>): Promise<FetchedMessage | undefined> {
  const link = url.match(/^https:\/\/discord\.com\/channels\/(?:\d+|@me)\/(\d+)\/(\d+)$/)
  if (!link || link[1] !== within) return undefined
  try {
    const m = await (await channelOf(within)).messages.fetch(link[2])
    return { id: m.id, authorId: m.author.id, authorUsername: m.author.username, content: m.content, attachmentCount: m.attachments.size, createdAt: m.createdAt }
  } catch { return undefined }
}
