// A message link names one chat message; the gateway reads it only when it lies in the conversation the sender holds, so a session
// cannot have hydra vouch for a message from anywhere else.
import { describe, expect, test } from 'bun:test'
import { readDiscordLink, resolveDiscordLink, type CachedDiscordChannel } from '../discord-link.js'
import { readSlackBefore, readSlackMessage } from '../slack-history.js'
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

describe('a Slack message is its author\'s own only when they wrote it by hand', () => {
  const app = { bot_id: 'B1', app_id: 'A1', bot_profile: { id: 'B1', app_id: 'A1' } }
  const made: [string, object, boolean][] = [
    ['an app\'s own post', { ...app, user: 'UBOT' }, false],
    // The shape read back from real Slack: the person as its user, app_id the one mark, no client_msg_id.
    ['an app\'s post with the person\'s token', { app_id: 'A1' }, false],
    ['an app\'s reply with the person\'s token, also sent to the channel', { app_id: 'A1', subtype: 'thread_broadcast' }, false],
    ['a post under the person\'s account with all three marks', app, false],
    ['the same, only bot_id', { bot_id: 'B1' }, false],
    ['the same, only bot_profile', { bot_profile: { id: 'B1' } }, false],
    ['an app\'s post with a file', { ...app, subtype: 'file_share', files: [{}] }, false],
    ['an app\'s reply also sent to the channel', { ...app, subtype: 'thread_broadcast' }, false],
    ['a bot_message', { subtype: 'bot_message' }, false],
    ['a notice that names the person', { subtype: 'channel_topic' }, false],
    ['a /me line, which an app can post too', { subtype: 'me_message' }, false],
    ['a person\'s plain post', { client_msg_id: 'c1' }, true],
    ['a person\'s plain post with no client_msg_id', {}, true],
    ['a person\'s post with a file', { files: [{}] }, true],
    ['a person\'s post with a file, marked file_share', { subtype: 'file_share', files: [{}] }, true],
    ['a person\'s reply also sent to the channel', { subtype: 'thread_broadcast' }, true],
  ]
  test.each(made)('%s', async (_what, over, byHand) => {
    const client = slackClient([{ ...msg, ...over }]).client
    // Every read of one message says the same: behind a link, by its id, and among those before another.
    expect((await readSlackLink(client, LINK, { channel: 'C1' }))!.byHand).toBe(byHand)
    client.users = { info: async () => ({}) }
    expect((await readSlackMessage(client, 'C1', undefined, msg.ts))!.byHand).toBe(byHand)
    expect((await readSlackBefore(client, 'C1', undefined, '1796000001.000000', 5)).messages.map(m => m.byHand)).toEqual([byHand])
  })
})

describe('readDiscordLink', () => {
  const channelOf = async () => ({ messages: { fetch: async (o: { message: string; force: true }) => ({ id: o.force && o.message, author: { id: 'U1', username: 'op' }, content: 'go', attachments: { size: 0 }, createdAt: new Date(0) }) } }) as any
  test('reads a message link into the sender\'s own channel and no other', async () => {
    expect(await readDiscordLink('https://discord.com/channels/1/22/333', '22', channelOf)).toMatchObject({ id: '333', authorId: 'U1' })
    expect(await readDiscordLink('https://discord.com/channels/1/99/333', '22', channelOf)).toBeUndefined()
    expect(await readDiscordLink('https://discord.com/channels/1/22', '22', channelOf)).toBeUndefined()
  })
  test('each of Discord\'s hosts reads the same message; a host that only looks like one reads nothing', async () => {
    for (const host of ['discord.com', 'ptb.discord.com', 'canary.discord.com', 'discordapp.com', 'ptb.discordapp.com', 'canary.discordapp.com']) {
      expect(await readDiscordLink(`https://${host}/channels/1/22/333`, '22', channelOf), host).toMatchObject({ id: '333' })
      expect(await readDiscordLink(`https://${host}/channels/@me/22/333`, '22', channelOf), host).toMatchObject({ id: '333' })
    }
    for (const host of ['discord.com.evil.example', 'evil-discord.com', 'evil.discord.com', 'ptb.evil.discord.com', 'discordXcom', 'ptbXdiscord.com', 'evil.example/discord.com', 'discord.com@evil.example', 'discord.com:443', 'discordapp.net'])
      expect(await readDiscordLink(`https://${host}/channels/1/22/333`, '22', channelOf), host).toBeUndefined()
  })
  test('a bot\'s post and Discord\'s own notice are nobody\'s own words', async () => {
    const read = async (over: object) => (await readDiscordLink('https://discord.com/channels/1/22/333', '22', async () => ({ messages: { fetch: async () => ({ id: '333', author: { id: 'U1', username: 'op' }, content: 'go', attachments: { size: 0 }, createdAt: new Date(0), ...over }) } }) as any))!.byHand
    expect(await read({})).toBe(true)
    expect(await read({ author: { id: 'U1', username: 'op', bot: true } })).toBe(false)
    expect(await read({ system: true })).toBe(false)
  })
})

describe('resolveDiscordLink', () => {
  const SERVER = '1350000000000000000'
  const THREAD_CACHED = '1582166272206970952'
  const THREAD_PERSISTED = '1582166272206970953'
  const DM_CHANNEL = '1582166272206970999'
  const MSG = '1582166310195036234'
  const UNKNOWN = '1582166272206970111'

  const cached = (id: string): CachedDiscordChannel | undefined => {
    if (id === THREAD_CACHED) return { guildId: SERVER }
    if (id === DM_CHANNEL) return { isDMBased: () => true }
    return undefined
  }
  const known = (id: string): string | undefined =>
    id === THREAD_PERSISTED ? `https://discord.com/channels/${SERVER}/${THREAD_PERSISTED}` : undefined

  test('rewrites @me/<thread id> and @me/<thread id>/<message id> for known threads (cached or persisted)', () => {
    expect(resolveDiscordLink(`https://discord.com/channels/@me/${THREAD_CACHED}`, cached, known))
      .toEqual({ url: `https://discord.com/channels/${SERVER}/${THREAD_CACHED}` })
    expect(resolveDiscordLink(`https://discord.com/channels/@me/${THREAD_CACHED}/${MSG}`, cached, known))
      .toEqual({ url: `https://discord.com/channels/${SERVER}/${THREAD_CACHED}/${MSG}` })
    expect(resolveDiscordLink(`http://discord.com/channels/@me/${THREAD_CACHED}/${MSG}`, cached, known))
      .toEqual({ url: `https://discord.com/channels/${SERVER}/${THREAD_CACHED}/${MSG}` })
    expect(resolveDiscordLink(`https://discord.com/channels/@me/${THREAD_PERSISTED}`, cached, known))
      .toEqual({ url: `https://discord.com/channels/${SERVER}/${THREAD_PERSISTED}` })
    expect(resolveDiscordLink(`https://discord.com/channels/@me/${THREAD_PERSISTED}/${MSG}`, cached, known))
      .toEqual({ url: `https://discord.com/channels/${SERVER}/${THREAD_PERSISTED}/${MSG}` })
    // A non-DM cached object missing guildId falls through to knownThreadUrl instead of being treated as a DM.
    expect(resolveDiscordLink(`https://discord.com/channels/@me/${THREAD_PERSISTED}`, () => ({ isDMBased: () => false }), known))
      .toEqual({ url: `https://discord.com/channels/${SERVER}/${THREAD_PERSISTED}` })
  })

  test('keeps real DM links and non-@me URLs unchanged', () => {
    const dmThread = `https://discord.com/channels/@me/${DM_CHANNEL}`
    const dmMsg = `https://discord.com/channels/@me/${DM_CHANNEL}/${MSG}`
    expect(resolveDiscordLink(dmThread, cached, known)).toEqual({ url: dmThread })
    expect(resolveDiscordLink(dmMsg, cached, known)).toEqual({ url: dmMsg })
    const guildUrl = `https://discord.com/channels/${SERVER}/${THREAD_CACHED}/${MSG}`
    expect(resolveDiscordLink(guildUrl, cached, known)).toEqual({ url: guildUrl })
    const gh = 'https://github.com/o/r/pull/12'
    expect(resolveDiscordLink(gh, cached, known)).toEqual({ url: gh })
  })

  test('returns a reason for unplaced or malformed @me links so callers drop them', () => {
    for (const bad of [
      `https://discord.com/channels/@me/${UNKNOWN}`,
      `https://discord.com/channels/@me/${UNKNOWN}/${MSG}`,
      `http://discord.com/channels/@me/${UNKNOWN}`,
      'https://discord.com/channels/@me',
      'https://discord.com/channels/@me/not-an-id',
      `https://discord.com/channels/@me/${THREAD_CACHED}/${MSG}/extra`,
    ]) {
      const r = resolveDiscordLink(bad, cached, known)
      expect('why' in r, bad).toBe(true)
    }
  })
})
