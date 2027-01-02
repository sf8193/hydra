// Reading a Slack channel's or thread's history, a page at a time.
import type { App } from '@slack/bolt'
import { postedByApp, writtenByHand, type SlackAuthorship } from '../shared/slack-author.js'
import type { FetchedMessage, MessagePage } from './gateway.js'

type Client = App['client']
type SlackMessage = SlackAuthorship & { ts?: string; user?: string; text?: string; files?: unknown[]; edited?: { ts?: string } }

/** Slack's suggested ceiling for one page of `conversations.replies` and `.history`. */
export const SLACK_PAGE_SIZE = 200

/** The most messages Slack gives in one answer, and how many answers a read back from one message takes before it gives up. */
const SLACK_MOST = 1000
const BEFORE_PAGES = 5

const authorOf = (m: SlackMessage): string => m.user ?? m.bot_id ?? 'unknown'

/** One Slack message as hydra reads it. Without a name looked up, the author's id stands in for it. */
export const fetched = (m: SlackMessage, authorUsername = authorOf(m)): FetchedMessage => ({
  id: m.ts!,
  authorId: authorOf(m),
  byHand: writtenByHand(m),
  ...(postedByApp(m) && { byApp: true as const }),
  authorUsername,
  content: m.text ?? '',
  attachmentCount: (m.files ?? []).length,
  createdAt: new Date(parseFloat(m.ts!) * 1000),
  ...(m.edited?.ts && { editedAt: new Date(parseFloat(m.edited.ts) * 1000) }),
})

/** Slack messages as hydra reads them, in the order given. Each author's name is looked up once per call. */
export async function fetchedFromSlack(client: Client, messages: SlackMessage[]): Promise<FetchedMessage[]> {
  const names = new Map<string, Promise<string>>()
  const nameOf = (user: string): Promise<string> => {
    if (!names.has(user)) {
      names.set(user, client.users.info({ user }).then(
        r => r.user?.profile?.display_name || r.user?.real_name || r.user?.name || user,
        () => user,
      ))
    }
    return names.get(user)!
  }
  return Promise.all(messages.map(async m => fetched(m, m.user ? await nameOf(m.user) : 'unknown')))
}

/** A time as Slack writes a message timestamp, for `oldest` and `latest`. */
const slackTs = (d: Date): string => (d.getTime() / 1000).toFixed(6)

/** One page: a thread reads oldest first from its parent, a channel newest first. `next` is Slack's own cursor.
 *  `since` is sent as `oldest`, so nothing earlier is read. */
export async function slackMessagePage(client: Client, channel: string, threadTs: string | undefined, cursor?: string, since?: Date): Promise<MessagePage> {
  const args = { channel, limit: SLACK_PAGE_SIZE, ...(cursor ? { cursor } : {}), ...(since ? { oldest: slackTs(since) } : {}) }
  const result = threadTs
    ? await client.conversations.replies({ ...args, ts: threadTs })
    : await client.conversations.history(args)
  const next = result.response_metadata?.next_cursor
  return { messages: await fetchedFromSlack(client, (result.messages ?? []) as SlackMessage[]), ...(next ? { next } : {}) }
}

/**
 * The newest `limit` messages before `ts`, oldest first. A channel gives its newest first. A thread gives its oldest first, its parent leading
 * every answer, so it is read forward up to `ts` and the end kept. No author's name is looked up: an id stands in for it.
 */
export async function readSlackBefore(client: Client, channel: string, threadTs: string | undefined, ts: string, limit: number): Promise<{ messages: FetchedMessage[]; older: boolean }> {
  const found = new Map<string, SlackMessage>()
  const take = (messages: unknown) => { for (const m of (messages ?? []) as SlackMessage[]) if (m.ts && m.ts < ts) found.set(m.ts, m) }
  let more = false
  if (threadTs) {
    let cursor: string | undefined
    for (let page = 0; page === 0 || cursor; page++) {
      if (page === BEFORE_PAGES) throw new Error('the thread is too long to read back from one message')
      const r = await client.conversations.replies({ channel, ts: threadTs, latest: ts, limit: SLACK_MOST, ...(cursor ? { cursor } : {}) })
      take(r.messages)
      cursor = r.response_metadata?.next_cursor || undefined
    }
  } else {
    const r = await client.conversations.history({ channel, latest: ts, limit })
    take(r.messages)
    more = !!r.has_more
  }
  const all = [...found.values()].sort((a, b) => a.ts! < b.ts! ? -1 : 1)
  return { messages: all.slice(-limit).map(m => fetched(m)), older: more || all.length > limit }
}

/** One message by its ts, or null when Slack returns no message with it. */
export async function readSlackMessage(client: Client, channel: string, threadTs: string | undefined, ts: string): Promise<FetchedMessage | null> {
  const args = { channel, oldest: ts, latest: ts, inclusive: true }
  // A thread's replies always lead with its parent, so a thread asks for two.
  const result = threadTs
    ? await client.conversations.replies({ ...args, limit: 2, ts: threadTs })
    : await client.conversations.history({ ...args, limit: 1 })
  // Pick the message by its ts: in a thread the parent comes first.
  const m = ((result.messages ?? []) as SlackMessage[]).find(x => x.ts === ts)
  return m ? (await fetchedFromSlack(client, [m]))[0] : null
}
