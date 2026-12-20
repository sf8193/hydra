// The need sync's input (app/dashboard.ts currentNeeds), through the real board: every need it hands over carries its handle, and a pass run twice posts.
// Guards: the sync reading needs before they were stamped, so every one was skipped (`!need.handle`) and no post was ever made.
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { registry } from '../../sessions/registry.js'
import { currentNeeds } from '../../app/dashboard.js'
import { syncNeeds } from '../../app/need-handles.js'
import { needByHandle, closeNeed, openNeeds } from '../../infra/need-state.js'
import { fakeAdapter } from './test-harness.js'

const spies: Array<{ mockRestore(): void }> = []
const sent: string[] = []
const probe = async () => ({ status: 'needs_you' as const, actionable: true, oauthUrl: null })
beforeAll(() => {
  spies.push(
    spyOn(gateway, 'send').mockImplementation((async (_c: string, t: string) => { sent.push(t); return { id: `m${sent.length}`, channelId: 'cn-thread' } }) as any),
    spyOn(gateway, 'getMessageUrl').mockImplementation(((t: string, m: string) => `https://discord.com/channels/1/${t}/${m}`) as any),
  )
  registry.set('cn-s', {
    sessionId: 'cn-s', tmuxName: 'cn', threadId: 'cn-thread', topic: 't', description: 't', createdAt: Date.now(), lastActive: Date.now(), listening: true, engine: 'claude', sessionType: 'thread_owner',
    adapter: fakeAdapter({ liveness: () => 'alive', usage: () => null }),
    progress: { inFlight: 'a', next: 'b', needsYou: ['approve the refund'], at: Date.now() - 1000 },
  } as any)
})
afterEach(() => { for (const [id] of openNeeds()) closeNeed(id, 9) })
afterAll(() => { for (const s of spies) s.mockRestore(); registry.delete('cn-s') })

test('every need the sync reads from the board carries its handle, and one sync pass run twice posts it', async () => {
  const now = await currentNeeds(probe as never)
  const mine = now.filter(n => n.sessionId === 'cn-s')
  expect(mine.length).toBe(1)
  for (const n of now) expect(n.need.handle).toMatch(/^Y\d+$/)
  expect(needByHandle(Number(mine[0]!.need.handle!.slice(1)))?.id).toBe(mine[0]!.id)   // the handle is the stored one of this need
  for (let i = 0; i < 2; i++) await syncNeeds(await currentNeeds(probe as never))
  expect(sent.filter(t => t.includes('approve the refund')).length).toBe(1)
})
