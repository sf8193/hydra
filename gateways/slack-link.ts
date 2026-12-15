import type { WebClient } from '@slack/web-api'
import { parseArchiveUrl } from '../shared/slack-conversation.js'
import type { FetchedMessage } from './gateway.js'

/**
 * The message a Slack message link names, when it lies in `here` (a channel, or a thread in it); undefined for any other link or a message that
 * cannot be read. In a thread the link names the thread's parent (`thread_ts`) or is that parent; in a channel it names no thread.
 */
export async function readSlackLink(client: WebClient, url: string, here: { channel: string; threadTs?: string }): Promise<FetchedMessage | undefined> {
  const link = parseArchiveUrl(url, true)
  if (!link || link.channel !== here.channel || (here.threadTs ? (link.threadTs ?? link.ts) !== here.threadTs : !!link.threadTs)) return undefined
  try {
    const one = { channel: link.channel, oldest: link.ts, inclusive: true }
    // A thread's replies may come with its parent first whatever `oldest` says, so two are read: the parent and the reply linked.
    const r = here.threadTs ? await client.conversations.replies({ ...one, ts: here.threadTs, limit: 2 }) : await client.conversations.history({ ...one, latest: link.ts, limit: 1 })
    const m = (r.messages ?? []).find(x => x.ts === link.ts)
    const authorId = m?.user ?? m?.bot_id
    return m && authorId ? { id: link.ts, authorId, authorUsername: authorId, content: m.text ?? '', attachmentCount: (m.files ?? []).length, createdAt: new Date(parseFloat(link.ts) * 1000) } : undefined
  } catch { return undefined }
}
