// Another app's message reaches the router (which hears it only when hydra.toml declares the app): the Discord gateway no longer drops bots itself.
import { expect, spyOn, test } from 'bun:test'
import { ChannelType, Client } from 'discord.js'
import { DiscordGateway } from '../discord.js'
import type { InboundMessage } from '../gateway.js'
import { _resetTails, noteTail, tailOf } from '../../infra/thread-tail.js'

test('a message by a bot is handed on, marked isBot', async () => {
  const login = spyOn(Client.prototype, 'login').mockImplementation((async () => 'x') as any)
  const g = new DiscordGateway()
  const got: InboundMessage[] = []
  g.onMessage(async m => { got.push(m) })
  // Calls start() on an unopened gateway, matching daemon.ts startGateway().
  const started = g.start('test-token')
  const conn = await new Promise<{ client: Client }>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    started.catch(err => { clearTimeout(timer); reject(err) })
    const tick = () => (g as any).conn?.client.listenerCount('messageCreate') > 0 ? resolve((g as any).conn) : (timer = setTimeout(tick, 1))
    tick()
  })
  const client = conn.client
  // A Discord id is a number: the gateway orders them.
  const fake = (bot: boolean) => ({ id: bot ? '1001' : '1002', channelId: 'C1', author: { id: bot ? 'U-BOT' : 'U-PERSON', username: 'x', bot }, content: 'hi', attachments: new Map(), channel: { type: ChannelType.GuildText, isDMBased: () => false, isThread: () => false }, reference: null, createdTimestamp: Date.now(), createdAt: new Date() })
  client.emit('messageCreate', fake(true) as any)
  client.emit('messageCreate', fake(false) as any)
  await Bun.sleep(20)
  login.mockRestore()
  client.destroy()
  expect(got.map(m => [m.authorId, m.isBot])).toEqual([['U-BOT', true], ['U-PERSON', false]])
})

test('a message heard is reported as seen in its thread, by anyone', async () => {
  _resetTails()
  const login = spyOn(Client.prototype, 'login').mockImplementation((async () => 'x') as any)
  const g = new DiscordGateway()
  g.onMessage(async () => {})
  const who: Array<string | undefined> = []
  g.onMessageSeen((t, id, author) => { noteTail(t, id); who.push(author) })
  const { client } = await (g as any).open() as { client: Client }
  void g.start('test-token')
  while (client.listenerCount('messageCreate') === 0) await Bun.sleep(0)
  client.emit('messageCreate', { id: '2001', channelId: 'T7', author: { id: 'U', username: 'x', bot: false }, content: 'hi', attachments: new Map(), channel: { type: ChannelType.GuildText, isDMBased: () => false, isThread: () => false }, reference: null, createdTimestamp: Date.now(), createdAt: new Date() } as any)
  await Bun.sleep(20)
  login.mockRestore()
  client.destroy()
  expect(tailOf('T7')).toBe('2001')
  expect(who).toEqual(['U'])
})
