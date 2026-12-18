// The production router: a message in a chat a session was bound to (bind_session) goes to that session, tagged with that chat's id, and not
// to main; unbound again, it goes to main.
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
const ROOT = '1700000000.000100' // a thread root the bot posted: on Slack every reply in the thread points at it
const OLD = '1700000000.000200' // another message the bot posted
let onMessage: (msg: any) => Promise<void>
const spies: Array<{ mockRestore(): void }> = []
const delivered: Array<{ to: string; chat_id: string; bot_tagged?: string }> = []
let tagged = false
let mentionLookupFails = false

beforeAll(async () => {
  spies.push(spyOn(gateway, 'onMessage').mockImplementation(((cb: any) => { onMessage = cb }) as any))
  spies.push(spyOn(gateway, 'send').mockImplementation((async () => ({ id: 'x' })) as any))
  spies.push(spyOn(gateway, 'isMentioned').mockImplementation((async (m: any) => { if (mentionLookupFails) throw new Error('429'); return tagged || [ROOT, OLD].includes(m.referenceMessageId) }) as any))
  spies.push(spyOn(gateway, 'typing').mockImplementation((async () => {}) as any))
  spies.push(spyOn(gateway, 'react').mockImplementation((async () => {}) as any))
  spies.push(spyOn(gateway, 'fetchChannel').mockImplementation((async (id: string) => ({ id, isThread: false, isDM: false, parentId: null })) as any))
  spies.push(setHydra({ operators: [OP], channels: { [CHAN]: { requireMention: false } } }))
  spies.push(spyOn(transport, 'sendOrQueue').mockImplementation(((to: string, m: any) => { if (m.type === 'notification') delivered.push({ to, chat_id: m.meta.chat_id, bot_tagged: m.meta.bot_tagged }) }) as any))
  ;(await import('../../app/router.js')).bindRouter()
  const info = { sessionId: 'acorn-id', tmuxName: 'acorn', topic: 't', threadId: HOME, createdAt: Date.now(), lastActive: Date.now(), listening: false, engine: 'claude', sessionType: 'thread_owner', parentId: null,
    adapter: Object.assign(new ClaudeEngine(transport), { isAlive: () => true }) } as unknown as SessionInfo
  registry.set(info.sessionId, info)
  registry.setThread(HOME, info.sessionId)
  threadRegistry.set(HOME, { threadId: HOME, sessionHistory: [], totalMessages: 0, lastHeard: 1 } as any)
})
afterAll(() => {
  threadRegistry.delete(HOME); registry.delete('acorn-id')
  for (const s of spies) s.mockRestore()
})

const say = async (): Promise<void> => {
  await onMessage({ id: `${Date.now()}`, channelId: CHAN, authorId: OP, authorUsername: 'u', content: 'hello', isBot: false, isDM: false, isThread: false, parentChannelId: null, effectiveThreadId: null, hasExistingThread: false, existingThreadId: null, attachments: [], createdAt: new Date() })
  for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r))
}

test('a channel message goes to main until a session is bound to the channel, then to that session with the channel id, and to main again once unbound', async () => {
  await say()
  await bindHearing('main', { chat_id: CHAN, session: 'acorn' })
  await say()
  await bindHearing('main', { chat_id: CHAN, session: 'acorn', unbind: true })
  await say()
  expect(delivered).toEqual([{ to: 'main', chat_id: CHAN }, { to: 'acorn-id', chat_id: CHAN, bot_tagged: 'no' }, { to: 'main', chat_id: CHAN }])
})

test('a bound chat tells the session where the message was heard and whether the bot was tagged; the reply guard expects an answer only to a tagged one', async () => {
  delivered.length = 0
  await bindHearing('main', { chat_id: CHAN, session: 'acorn' })
  tagged = false; await say()
  tagged = true; await say()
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

// Regression: in a thread where others talk too, the reply guard chased the session for every remark; it must still chase a silence on
// the operator's messages and on a tag. A Slack reply points at the thread's root, which the bot often posted, so that is not a tag.
test("in its own thread, others' messages say whether the bot was tagged; the operator's say nothing, so they always arm the guard", async () => {
  const OTHER = '100000000000000002'
  const info = registry.get('acorn-id')!
  info.listening = true // untagged messages reach it, as in a thread where people talk
  let rootId: string | null = ROOT // Slack: the thread's root is its anchor; Discord: no anchor
  const anchor = spyOn(gateway, 'getThreadAnchor').mockImplementation((() => rootId && { channelId: CHAN, messageId: rootId }) as any)
  const inThread = async (authorId: string, content = 'hello', referenceMessageId = ROOT): Promise<void> => {
    await onMessage({ id: `${Date.now()}`, channelId: CHAN, authorId, authorUsername: 'u', content, isBot: false, isDM: false, isThread: true, parentChannelId: CHAN, effectiveThreadId: HOME, hasExistingThread: true, existingThreadId: HOME, referenceMessageId, attachments: [], createdAt: new Date() })
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r))
  }
  try {
    delivered.length = 0
    tagged = false; await inThread(OTHER) // points only at the thread's first message
    tagged = true; await inThread(OTHER)
    tagged = false; await inThread(OTHER, 'Acorn, status?') // the session's name first addresses it as a tag does
    rootId = null; tagged = false; await inThread(OTHER, 'that one?', OLD) // Discord: a reply to an older bot message
    rootId = ROOT
    tagged = false; await inThread(OP)
    expect(delivered.map(d => [d.chat_id, d.bot_tagged])).toEqual([[HOME, 'no'], [HOME, 'yes'], [HOME, 'yes'], [HOME, 'yes'], [HOME, undefined]])
  } finally { anchor.mockRestore(); info.listening = false; tagged = false }
})
