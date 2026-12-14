// The production router: `where` in a session's thread is answered by hydra with that session's card; the session gets nothing, so it works while busy.
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { registry, type SessionInfo } from '../../sessions/registry.js'
import { _setDaemonStartedAtForTesting } from '../../sessions/occupancy.js'
import { fakeAdapter } from './test-harness.js'
import { setHydra } from './test-hydra.js'

process.stderr.write = (() => true) as any

const CHAN = '300000000000000009', OP = '100000000000000009', THREAD = 'where-thread'
let onMessage: (msg: any) => Promise<void>
const spies: Array<{ mockRestore(): void }> = []
const sent: Array<{ chat: string; text: string }> = []
const delivered: unknown[] = []

beforeAll(async () => {
  spies.push(spyOn(gateway, 'onMessage').mockImplementation(((cb: any) => { onMessage = cb }) as any))
  spies.push(spyOn(gateway, 'send').mockImplementation((async (chat: string, text: string) => { sent.push({ chat, text }); return { id: 's1' } }) as any))
  spies.push(spyOn(gateway, 'typing').mockImplementation((async () => {}) as any))
  spies.push(spyOn(gateway, 'react').mockImplementation((async () => {}) as any))
  spies.push(setHydra({ operators: [OP], channels: { [CHAN]: { requireMention: false } } }))
  _setDaemonStartedAtForTesting(0)
  registry.set('where-1', {
    sessionId: 'where-1', tmuxName: 'wherey', topic: 't', threadId: THREAD, createdAt: 1, lastActive: 1, listening: true, engine: 'claude', sessionType: 'thread_owner',
    card: { doing: 'bisecting the flake', next: 'write the fix', needsYou: [], at: Date.now() },
    adapter: fakeAdapter({ isAlive: () => true, usage: () => null, deliver: async (_i: unknown, m: unknown) => { delivered.push(m); return { status: 'accepted' } } }),
  } as unknown as SessionInfo)
  registry.setThread(THREAD, 'where-1')
  ;(await import('../../app/router.js')).bindRouter()
})
afterAll(() => { registry.delete('where-1'); for (const s of spies) s.mockRestore(); _setDaemonStartedAtForTesting(undefined) })

// Guards: `where` falling through to the session as chat (costing a turn, stuck behind a busy one), or posting another session's card.
test('where posts the thread\'s card and delivers nothing to the session', async () => {
  await onMessage({ id: 'w1', channelId: THREAD, parentChannelId: CHAN, authorId: OP, authorUsername: 'u', content: 'where', isBot: false, isDM: false, isThread: true, attachments: [], createdAt: new Date() })
  for (let i = 0; i < 200 && !sent.length; i++) await new Promise(r => setTimeout(r, 10))
  expect(delivered).toEqual([])
  expect(sent).toHaveLength(1)
  expect(sent[0]!.chat).toBe(THREAD)
  expect(sent[0]!.text).toStartWith('Doing: bisecting the flake\nNext: write the fix\n_updated just now_\nState: ')
})
