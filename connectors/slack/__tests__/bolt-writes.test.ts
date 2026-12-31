import { describe, test, expect, mock } from 'bun:test'
import * as bolt from '@slack/bolt'
import * as web from '@slack/web-api'

// The Slack SDK is faked at its two edges: Bolt's App (a real one calls auth.test as it is built) and the WebClient, which records whose token each call used.
// Bolt's own client reads (conversations.replies, with the token each call names); the bot is in no channel here, the operator in every one.
const reads: string[] = []
const appClient = { conversations: { replies: async (a: { token: string }) => {
  reads.push(a.token)
  if (a.token === 'xoxb-BOT') throw Object.assign(new Error('An API error occurred: not_in_channel'), { data: { error: 'not_in_channel' } })
  return { messages: [{ ts: '5.000001', text: 'hi' }] }
} } }
class FakeApp { receiver: unknown; client = appClient; constructor(opts: { receiver: unknown }) { this.receiver = opts.receiver } message() {} event() {} }
const calls: { token: string; method: string; args: unknown }[] = []
const refusals: Record<string, { error: string; needed?: string; provided?: string }> = {}
class FakeWeb {
  constructor(public token: string) {}
  private call = async (method: string, args: unknown) => {
    const r = refusals[`${this.token}:${method}`]
    if (r) throw Object.assign(new Error('An API error occurred: ' + r.error), { data: r })
    calls.push({ token: this.token, method, args })
    return { ts: '1.000001', user_id: 'UOP' }
  }
  chat = { update: (a: unknown) => this.call('chat.update', a), delete: (a: unknown) => this.call('chat.delete', a), postMessage: (a: unknown) => this.call('chat.postMessage', a) }
  auth = { test: () => this.call('auth.test', {}) }
}
mock.module('@slack/bolt', () => ({ ...bolt, App: FakeApp }))
mock.module('@slack/web-api', () => ({ ...web, WebClient: FakeWeb }))
const { boltApp } = await import('../listener.js')
const { outcomeUnknown } = await import('../outcome.js')

const TOKENS = { app: 'xapp-1', bot: 'xoxb-BOT', user: 'xoxp-OPERATOR' }

describe('the real client writes with the token of whoever wrote the message', () => {
  test('a bot edit and delete use the bot’s token; an operator one, the operator’s', async () => {
    calls.length = 0
    const a = boltApp(TOKENS)
    await a.edit!('C1', '5.000001', 'new', 'app')
    await a.remove!('C1', '5.000001', 'app')
    await a.edit!('C1', '6.000001', 'new', 'operator')
    await a.remove!('C1', '6.000001', 'operator')
    expect(calls).toEqual([
      { token: 'xoxb-BOT', method: 'chat.update', args: { channel: 'C1', ts: '5.000001', markdown_text: 'new' } },
      { token: 'xoxb-BOT', method: 'chat.delete', args: { channel: 'C1', ts: '5.000001' } },
      { token: 'xoxp-OPERATOR', method: 'chat.update', args: { channel: 'C1', ts: '6.000001', markdown_text: 'new' } },
      { token: 'xoxp-OPERATOR', method: 'chat.delete', args: { channel: 'C1', ts: '6.000001' } },
    ])
  })

  test('with no operator token an operator write fails before Slack, and posting never uses the operator’s token', async () => {
    calls.length = 0
    const a = boltApp({ app: 'xapp-1', bot: 'xoxb-BOT' })
    await expect(a.edit!('C1', '6.000001', 'x', 'operator')).rejects.toThrow('no operator token')
    expect(await a.operatorUserId!()).toBeUndefined()
    const b = boltApp(TOKENS)
    await b.post('C1', undefined, 'hi')
    expect(calls).toEqual([{ token: 'xoxb-BOT', method: 'chat.postMessage', args: { channel: 'C1', markdown_text: 'hi' } }])
  })

  test('an edit renders as markdown like its post, tag or not; past the cap both go as classic text', async () => {
    calls.length = 0
    const a = boltApp(TOKENS)
    await a.edit!('C1', '5.000001', 'over to <@U0OTHER> **now**', 'app')
    await a.edit!('C1', '5.000001', 'x'.repeat(12001), 'app')
    expect(calls).toEqual([
      { token: 'xoxb-BOT', method: 'chat.update', args: { channel: 'C1', ts: '5.000001', markdown_text: 'over to <@U0OTHER> **now**' } },
      { token: 'xoxb-BOT', method: 'chat.update', args: { channel: 'C1', ts: '5.000001', text: 'x'.repeat(12001) } },
    ])
  })

  test('the operator’s user id is read once, with the operator’s token', async () => {
    calls.length = 0
    const a = boltApp(TOKENS)
    expect(await a.operatorUserId!()).toBe('UOP')
    expect(await a.operatorUserId!()).toBe('UOP')
    expect(calls).toEqual([{ token: 'xoxp-OPERATOR', method: 'auth.test', args: {} }])
  })

  test('a missing scope is said with the scope Slack named', async () => {
    refusals['xoxp-OPERATOR:chat.update'] = { error: 'missing_scope', needed: 'chat:write', provided: 'channels:history,im:read' }
    const a = boltApp(TOKENS)
    await expect(a.edit!('C1', '6.000001', 'x', 'operator')).rejects.toThrow('An API error occurred: missing_scope (the token needs chat:write and has channels:history,im:read)')
    delete refusals['xoxp-OPERATOR:chat.update']
  })

  test('a post refused for a missing scope comes out of the real client as a refusal, never as an unknown outcome', async () => {
    refusals['xoxb-BOT:chat.postMessage'] = { error: 'missing_scope', needed: 'chat:write', provided: 'channels:history' }
    const err = await boltApp(TOKENS).post('C1', '5.000001', 'hi').then(() => new Error('posted'), (e: Error) => e)
    delete refusals['xoxb-BOT:chat.postMessage']
    expect(err.message).toBe('An API error occurred: missing_scope (the token needs chat:write and has channels:history)')
    expect(outcomeUnknown(err.message)).toBe(false)
  })
})

describe('the real client reads a thread the bot is not in as the operator only when asked to', () => {
  test('botOnly: the bot’s refusal stands and the operator’s token is never sent; without it, the operator reads', async () => {
    const a = boltApp(TOKENS)
    reads.length = 0
    await expect(a.api.replies({ channel: 'C1', ts: '5.000001', oldest: '5.000001', inclusive: true, botOnly: true })).rejects.toThrow('not_in_channel')
    expect(reads).toEqual(['xoxb-BOT'])
    reads.length = 0
    expect(await a.api.replies({ channel: 'C1', ts: '5.000001', oldest: '5.000001', inclusive: true })).toMatchObject({ via: 'user' })
    expect(reads).toEqual(['xoxb-BOT', 'xoxp-OPERATOR'])
  })
})

test('the real client hands over every message its socket gets, the bot’s own included, and nothing else', () => {
  const a = boltApp(TOKENS)
  const got: unknown[] = []
  a.onWire!((e, via) => got.push([e.ts, e.user, via]))
  const client = a.emitter() as unknown as { emit(e: string, x: unknown): void }
  const hear = (type: string, event: object) => client.emit('slack_event', { ack: async () => {}, body: { type, event, authorizations: [{ is_bot: true }] } })
  hear('event_callback', { type: 'message', ts: '1.000001', user: 'UBOT', channel: 'C1' })
  hear('event_callback', { type: 'reaction_added', ts: '2.000001', user: 'UB' })
  hear('slash_commands', { type: 'message', ts: '3.000001', user: 'UB' })
  expect(got).toEqual([['1.000001', 'UBOT', 'bot']])
})
