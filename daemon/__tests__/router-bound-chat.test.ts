// The production router: a message in a chat a session was bound to (bind_session) goes to that session, tagged with that chat's id, and not
// to main; unbound again, it goes to main.
import { on } from '../../infra/event-bus.js'
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { transport } from '../../sessions/bridge-transport.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { ClaudeEngine } from '../../engines/claude-engine.js'
import { bindHearing } from '../../app/hears.js'
import { notePendingReply, _pendingForTesting, _resetReplyGuardForTesting } from '../../app/reply-guard.js'
import { setHydra } from './test-hydra.js'

process.stderr.write = (() => true) as any

const CHAN = '300000000000000002'
const OP = '100000000000000001'
const HOME = '300000000000000009'
let onMessage: (msg: any) => Promise<any>
const spies: Array<{ mockRestore(): void }> = []
const delivered: Array<{ to: string; chat_id: string; bot_tagged?: string }> = []
let tagged = false
let mentionLookupFails = false

beforeAll(async () => {
  spies.push(spyOn(gateway, 'onMessage').mockImplementation(((cb: any) => { onMessage = cb }) as any))
  spies.push(spyOn(gateway, 'send').mockImplementation((async () => ({ id: 'x' })) as any))
  spies.push(spyOn(gateway, 'isMentioned').mockImplementation((async () => { if (mentionLookupFails) throw new Error('429'); return tagged }) as any))
  spies.push(spyOn(gateway, 'typing').mockImplementation((async () => {}) as any))
  spies.push(spyOn(gateway, 'react').mockImplementation((async () => {}) as any))
  spies.push(spyOn(gateway, 'fetchChannel').mockImplementation((async (id: string) => ({ id, isThread: false, isDM: false, parentId: null })) as any))
  spies.push(setHydra({ operators: [OP], channels: { [CHAN]: { requireMention: false } } }))
  spies.push(spyOn(transport, 'deliver').mockImplementation((async (to: string, m: any) => { if (m.type === 'notification') delivered.push({ to, chat_id: m.meta.chat_id, bot_tagged: m.meta.bot_tagged }); return { status: 'accepted', via: 'bridge-socket' } }) as any))
  ;(await import('../../app/router.js')).bindRouter()
  const info = { sessionId: 'acorn-id', tmuxName: 'acorn', topic: 't', threadId: HOME, createdAt: Date.now(), lastActive: Date.now(), listening: false, engine: 'claude', sessionType: 'thread_owner', parentId: null,
    adapter: Object.assign(new ClaudeEngine(transport), { liveness: () => 'alive' }) } as unknown as SessionInfo
  registry.set(info.sessionId, info)
  registry.setThread(HOME, info.sessionId)
  threadRegistry.set(HOME, { threadId: HOME, sessionHistory: [], totalMessages: 0, lastHeard: 1 } as any)
})
afterAll(() => {
  threadRegistry.delete(HOME); registry.delete('acorn-id')
  for (const s of spies) s.mockRestore()
})

const say = async (over: object = {}): Promise<any> => {
  const out = await onMessage({ id: `${Date.now()}`, channelId: CHAN, authorId: OP, authorUsername: 'u', content: 'hello', isBot: false, isDM: false, isThread: false, parentChannelId: null, effectiveThreadId: null, hasExistingThread: false, existingThreadId: null, attachments: [], createdAt: new Date(), ...over })
  for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r))
  return out
}

test('a channel message goes to main until a session is bound to the channel, then to that session with the channel id, and to main again once unbound', async () => {
  await say()
  await bindHearing('main', { chat_id: CHAN, session: 'acorn' })
  await say()
  await bindHearing('main', { chat_id: CHAN, session: 'acorn', unbind: true })
  await say()
  expect(delivered).toEqual([{ to: 'main', chat_id: CHAN }, { to: 'acorn-id', chat_id: CHAN, bot_tagged: 'no' }, { to: 'main', chat_id: CHAN }])
})

// Guards: a merge from Home told a second time though the session bound to the chat took it, or told to nobody when only main had it.
test('a message says it was taken by the session bound to its chat, and not when main has it for a thread whose session is gone', async () => {
  await bindHearing('main', { chat_id: CHAN, session: 'acorn' })
  expect(await (await say())?.took).toBe(true)
  await bindHearing('main', { chat_id: CHAN, session: 'acorn', unbind: true })
  expect(await (await say())?.took).toBe(true)   // main's own chat
  delivered.length = 0
  const thread = '300000000000000077'
  expect(await say({ channelId: thread, isThread: true, parentChannelId: CHAN, effectiveThreadId: thread })).toBeUndefined()
  expect(delivered.map(d => d.to)).toEqual(['main'])
})

test('a bound chat tells the session where the message was heard and whether the bot was tagged; the reply guard expects an answer only to a tagged one', async () => {
  delivered.length = 0
  await bindHearing('main', { chat_id: CHAN, session: 'acorn' })
  // Guards: words to other people in a chat the session only hears closing its questions.
  const replied: unknown[] = [], off = on('operator:replied', e => { replied.push(e) }, 'test')
  tagged = false; await say()
  tagged = true; await say()
  off()
  expect(replied).toEqual([])
  expect(delivered.map(d => d.bot_tagged)).toEqual(['no', 'yes'])
  _resetReplyGuardForTesting()
  notePendingReply('acorn-id', { chat_id: CHAN, message_id: 'a', user: 'u', bot_tagged: 'no' })
  expect(_pendingForTesting().size).toBe(0)
  notePendingReply('acorn-id', { chat_id: CHAN, message_id: 'b', user: 'u', bot_tagged: 'yes' })
  expect(_pendingForTesting().size).toBe(1)
  _resetReplyGuardForTesting()
})

test('a failed mention lookup still delivers the message, counted as tagged', async () => {
  delivered.length = 0
  mentionLookupFails = true
  await say()
  mentionLookupFails = false
  expect(delivered.map(d => [d.to, d.bot_tagged])).toEqual([['acorn-id', 'yes']])
})

// Guards: `waits` or `cancel wait <id>` typed in a session's thread reaching the session as a message.
test('`waits` and `cancel wait <id>` in a session\'s thread are answered by hydra, not handed to the session', async () => {
  const sent: string[] = []
  const send = spyOn(gateway, 'send').mockImplementation((async (_: string, text: string) => { sent.push(text); return { id: 'x' } }) as any)
  const before = delivered.length
  for (const content of ['waits', 'cancel wait w-12']) {
    await onMessage({ id: `${Date.now()}`, channelId: HOME, authorId: OP, authorUsername: 'u', content, isBot: false, isDM: false, isThread: true, parentChannelId: CHAN, effectiveThreadId: HOME, hasExistingThread: false, existingThreadId: null, attachments: [], createdAt: new Date() })
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r))
  }
  send.mockRestore()
  expect(delivered.length).toBe(before)
  expect(sent).toEqual([expect.stringContaining('acorn has no waits set'), expect.stringContaining('Nothing cancelled')])
})
