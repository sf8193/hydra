// A message link names one chat message; the gateway reads it only when it lies in the conversation the sender holds, so a session
// cannot have hydra vouch for a message from anywhere else.
import { describe, expect, test } from 'bun:test'
import { readDiscordLink } from '../discord-link.js'
import { readSlackLink } from '../slack-link.js'

const LINK = 'https://acme.slack.com/archives/C1/p1796000000123456'
const msg = { ts: '1796000000.123456', user: 'U1', text: 'go' }
const slackClient = (messages: object[]) => {
  const calls: string[] = []
  const asks = (a: any) => `${a.oldest} ${a.inclusive} ${a.limit}`
  return { calls, client: { conversations: { replies: async (a: any) => { calls.push(`replies ${a.ts} ${asks(a)}`); return { messages: messages.slice(0, a.limit) } }, history: async (a: any) => { calls.push(`history ${asks(a)} ${a.latest}`); return { messages: messages } } } } as any }
}

describe('readSlackLink', () => {
  test('reads the one message a link names in the thread or channel the sender holds', async () => {
    const t = slackClient([msg])
    expect(await readSlackLink(t.client, `${LINK}?thread_ts=1795000000.000001`, { channel: 'C1', threadTs: '1795000000.000001' })).toMatchObject({ id: '1796000000.123456', authorId: 'U1', content: 'go' })
    expect(t.calls).toEqual(['replies 1795000000.000001 1796000000.123456 true 2'])
    // The thread's parent may come first whatever `oldest` says: the reply linked is still found.
    const parentFirst = slackClient([{ ts: '1795000000.000001', user: 'U2', text: 'the question' }, msg])
    expect(await readSlackLink(parentFirst.client, `${LINK}?thread_ts=1795000000.000001`, { channel: 'C1', threadTs: '1795000000.000001' })).toMatchObject({ authorId: 'U1', content: 'go' })
    const c = slackClient([msg])
    expect(await readSlackLink(c.client, LINK, { channel: 'C1' })).toMatchObject({ authorId: 'U1' })
    expect(c.calls).toEqual(['history 1796000000.123456 true 1 1796000000.123456'])
    const two = slackClient([{ ts: '1796000000.000001', user: 'U2', text: 'other' }, msg])
    expect(await readSlackLink(two.client, LINK, { channel: 'C1' })).toMatchObject({ authorId: 'U1' })
    expect(await readSlackLink(slackClient([{ ts: '1796000000.000001', user: 'U2', text: 'other' }]).client, LINK, { channel: 'C1' })).toBeUndefined()
  })
  test('a link into another channel or thread, or not a message link, reads nothing', async () => {
    const t = slackClient([msg])
    for (const [url, here] of [
      [LINK, { channel: 'C2' }],
      [`${LINK}?thread_ts=1795000000.000001`, { channel: 'C1', threadTs: '1790000000.000001' }],
      [LINK, { channel: 'C1', threadTs: '1790000000.000001' }],
      [`${LINK}?thread_ts=1795000000.000001`, { channel: 'C1' }],
      ['https://acme.slack.com/archives/C1', { channel: 'C1' }],
    ] as [string, { channel: string; threadTs?: string }][]) expect(await readSlackLink(t.client, url, here)).toBeUndefined()
    expect(t.calls).toEqual([])
  })
})

describe('readDiscordLink', () => {
  const channelOf = async () => ({ messages: { fetch: async (id: string) => ({ id, author: { id: 'U1', username: 'op' }, content: 'go', attachments: { size: 0 }, createdAt: new Date(0) }) as any } })
  test('reads a message link into the sender\'s own channel and no other', async () => {
    expect(await readDiscordLink('https://discord.com/channels/1/22/333', '22', channelOf)).toMatchObject({ id: '333', authorId: 'U1' })
    expect(await readDiscordLink('https://discord.com/channels/1/99/333', '22', channelOf)).toBeUndefined()
    expect(await readDiscordLink('https://discord.com/channels/1/22', '22', channelOf)).toBeUndefined()
  })
})
