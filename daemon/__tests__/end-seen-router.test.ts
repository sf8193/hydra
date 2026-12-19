// An unseen crash on a thread is seen when the operator writes there, and by no one else's message.
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { registry, threadRegistry } from '../../sessions/registry.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import type { HydraConfig } from '../../config/types.js'

let onMessage: (msg: any) => Promise<void>
const reacted: string[][] = []
const threads: any[][] = []
const spies: Array<{ mockRestore(): void }> = []

// The suite runs as the discord platform (CHAT_PLATFORM unset).
const config = (): HydraConfig => ({
  operator: 'op', connectors: {}, gateways: {}, slackApps: {}, specialists: {}, schedules: {}, rules: [],
  gateSettings: { discord: { off: false, ackReaction: '🔔' } },
  places: {},
  channels: { 'discord:ch': { threadReply: true, access: { mention: false, allow: 'anyone' } } },
  people: { op: { id: 'op', addresses: ['discord:op'], roles: [], name: 'op' } },
})

beforeAll(async () => {
  spies.push(spyOn(gateway, 'onMessage').mockImplementation(((cb: any) => { onMessage = cb }) as any))
  spies.push(spyOn(gateway, 'send').mockImplementation((async () => ({ id: 'x' })) as any))
  spies.push(spyOn(gateway, 'typing').mockImplementation((async () => {}) as any))
  spies.push(spyOn(gateway, 'react').mockImplementation((async (...a: any[]) => { reacted.push(a) }) as any))
  spies.push(spyOn(gateway, 'startThreadOnMessage').mockImplementation((async (...a: any[]) => { threads.push(a); throw new Error('stop here') }) as any))
  spies.push(spyOn(registry, 'getByThread').mockImplementation((() => 'sess') as any))
  ;(await import('../../app/router.js')).bindRouter()
})
afterAll(() => { for (const s of spies) s.mockRestore() })
beforeEach(() => { reacted.length = 0; threads.length = 0; _setHydraConfigForTesting(config()) })
afterEach(() => { _setHydraConfigForTesting(undefined); threadRegistry.threads.clear() })

const say = (authorId: string) => onMessage({
  id: 'm1', channelId: 'T1', authorId, authorUsername: authorId, content: 'hello there', isBot: false, attachments: [], createdAt: new Date(),
  isDM: false, isThread: true, parentChannelId: 'ch', effectiveThreadId: 'T1', referenceMessageId: null, hasExistingThread: false, existingThreadId: null,
}).catch(() => {})
const crashed = () => { threadRegistry.threads.set('T1', { threadId: 'T1', sessionHistory: [{ sessionId: 's1', tmuxName: 'one', endedAt: Date.now(), endedAs: 'died from crash' }] } as any) }

// Guards: the router no longer marking the end seen, or marking it for anyone who writes in the thread.
test('the operator writing in the thread of a crash marks it seen', async () => {
  crashed()
  await say('op')
  expect(threadRegistry.get('T1')!.sessionHistory[0]!.endSeen).toBe(true)
})

test('another person writing in the thread leaves the crash unseen', async () => {
  crashed()
  await say('someone-else')
  expect(threadRegistry.get('T1')!.sessionHistory[0]!.endSeen).toBeUndefined()
})
