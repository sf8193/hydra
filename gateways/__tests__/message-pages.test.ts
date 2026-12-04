import { describe, test, expect } from 'bun:test'
import { discordMessagePage, DISCORD_PAGE_SIZE, readDiscordMessage, readDiscordPage } from '../discord-history.js'
import { readSlackMessage, slackMessagePage, SLACK_PAGE_SIZE } from '../slack-history.js'

const discordMessage = (id: string, at = new Date(0)) => ({ id, author: { id: 'u', username: 'name' }, content: id, attachments: { size: 0 }, createdAt: at }) as any

describe('discordMessagePage', () => {
  test('a full page names its oldest message as the next page\'s cursor', () => {
    const newestFirst = Array.from({ length: DISCORD_PAGE_SIZE }, (_, i) => discordMessage(String(1000 - i)))
    const page = discordMessagePage(newestFirst)
    expect(page.messages).toHaveLength(DISCORD_PAGE_SIZE)
    expect(page.next).toBe(String(1000 - DISCORD_PAGE_SIZE + 1))
  })

  test('a short page is the start of the history', () => {
    expect(discordMessagePage([discordMessage('5')]).next).toBeUndefined()
  })
})

describe('slackMessagePage', () => {
  function client(next: string) {
    const seen: Array<{ method: string; args: Record<string, unknown> }> = []
    const reply = (method: string) => async (args: Record<string, unknown>) => {
      seen.push({ method, args })
      return { messages: [{ ts: '1.000100', user: 'U1', text: 'a' }, { ts: '1.000200', bot_id: 'B1', text: 'b' }], response_metadata: { next_cursor: next } }
    }
    let lookups = 0
    const c = {
      conversations: { replies: reply('replies'), history: reply('history') },
      users: { info: async () => { lookups++; return { user: { profile: { display_name: 'Ada' } } } } },
    }
    return { c: c as any, seen, lookups: () => lookups }
  }

  test('a thread reads its replies, passing the cursor back to Slack', async () => {
    const { c, seen } = client('cur-2')
    const page = await slackMessagePage(c, 'C1', '1.000000', 'cur-1')
    expect(seen).toEqual([{ method: 'replies', args: { channel: 'C1', limit: SLACK_PAGE_SIZE, cursor: 'cur-1', ts: '1.000000' } }])
    expect(page.next).toBe('cur-2')
    expect(page.messages.map(m => [m.id, m.authorUsername])).toEqual([['1.000100', 'Ada'], ['1.000200', 'unknown']])
  })

  test('a channel reads its history; an empty next cursor is the end', async () => {
    const { c, seen } = client('')
    const page = await slackMessagePage(c, 'C1', undefined)
    expect(seen[0].method).toBe('history')
    expect(page.next).toBeUndefined()
  })
})

describe('readDiscordPage', () => {
  test('passes the cursor to Discord as `before`, and reads the newest page without one', async () => {
    const asked: unknown[] = []
    const channel = { messages: { fetch: async (opts: unknown) => { asked.push(opts); return new Map([['9', discordMessage('9')]]) } } }
    await readDiscordPage(Promise.resolve(channel as any))
    await readDiscordPage(Promise.resolve(channel as any), '42')
    expect(asked).toEqual([{ limit: DISCORD_PAGE_SIZE }, { limit: DISCORD_PAGE_SIZE, before: '42' }])
  })
})

describe('reading back to the run start', () => {
  test('Discord: a full page reaching past `since` is the last one', () => {
    const since = new Date(Date.UTC(2026, 11, 1, 0, 0, 50))
    const newestFirst = Array.from({ length: DISCORD_PAGE_SIZE }, (_, i) => discordMessage(String(1000 - i), new Date(Date.UTC(2026, 11, 1, 0, 0, 120 - i))))
    expect(discordMessagePage(newestFirst, since).next).toBeUndefined()
    expect(discordMessagePage(newestFirst, new Date(Date.UTC(2026, 11, 1))).next).toBe(String(1000 - DISCORD_PAGE_SIZE + 1))
  })

  test('Slack: `since` goes to Slack as `oldest`', async () => {
    const seen: Array<Record<string, unknown>> = []
    const c = { conversations: { replies: async (args: Record<string, unknown>) => { seen.push(args); return { messages: [] } } }, users: { info: async () => ({}) } }
    await slackMessagePage(c as any, 'C1', '1.000000', undefined, new Date(1_700_000_000_500))
    expect(seen[0].oldest).toBe('1700000000.500000')
  })
})

describe('reading one message', () => {
  test('Discord: unknown message is null; any other error is thrown', async () => {
    const fails = (code: number) => ({ messages: { fetch: async () => { throw Object.assign(new Error('nope'), { code }) } } })
    expect(await readDiscordMessage(Promise.resolve(fails(10008) as any), '1')).toBeNull()
    await expect(readDiscordMessage(Promise.resolve(fails(50001) as any), '1')).rejects.toThrow('nope')
    const ok = { messages: { fetch: async (id: unknown) => discordMessage(String(id)) } }
    expect((await readDiscordMessage(Promise.resolve(ok as any), '7'))!.id).toBe('7')
  })

  test('Slack: picks the message by ts past the thread parent, or null when Slack has none', async () => {
    const seen: Array<Record<string, unknown>> = []
    let messages = [{ ts: '1.000000', user: 'U1', text: 'parent' }, { ts: '1.000300', user: 'U1', text: 'it' }]
    const c = {
      conversations: { replies: async (args: Record<string, unknown>) => { seen.push(args); return { messages } } },
      users: { info: async () => ({ user: { profile: { display_name: 'Ada' } } }) },
    }
    expect((await readSlackMessage(c as any, 'C1', '1.000000', '1.000300'))!.content).toBe('it')
    expect(seen[0]).toEqual({ channel: 'C1', oldest: '1.000300', latest: '1.000300', inclusive: true, limit: 2, ts: '1.000000' })
    messages = [{ ts: '1.000000', user: 'U1', text: 'parent' }]
    expect(await readSlackMessage(c as any, 'C1', '1.000000', '1.000300')).toBeNull()
  })
})
