// The production router: a thread's message with no session running in it goes to main, and the gateway is told so it can say so.
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { transport } from '../../sessions/bridge-transport.js'
import { setHydra } from './test-hydra.js'

const OP = '100000000000000001'
const THREAD = '300000000000000077'
let onMessage: (msg: any) => Promise<unknown>
const spies: Array<{ mockRestore(): void }> = []
const told: string[] = []
const delivered: string[] = []

beforeAll(async () => {
  spies.push(spyOn(gateway, 'onMessage').mockImplementation(((cb: any) => { onMessage = cb }) as any))
  spies.push(spyOn(gateway, 'typing').mockImplementation((async () => {}) as any))
  spies.push(setHydra({ operators: [OP] }))
  spies.push(spyOn(transport, 'deliver').mockImplementation((async (to: string, m: any) => { if (m.type === 'notification') delivered.push(to); return { status: 'accepted', via: 'bridge-socket' } }) as any))
  gateway.noSessionFor = thread => { told.push(thread) }
  ;(await import('../../app/router.js')).bindRouter()
})
afterAll(() => {
  delete gateway.noSessionFor
  for (const s of spies) s.mockRestore()
})

test('the gateway hears that main got a thread message', async () => {
  await onMessage({ id: '1', channelId: THREAD, authorId: OP, authorUsername: 'u', content: 'hello', isBot: false, isDM: true, isThread: true, parentChannelId: null, effectiveThreadId: THREAD, hasExistingThread: false, existingThreadId: null, attachments: [], createdAt: new Date() })
  for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r))
  expect(delivered).toEqual(['main'])
  expect(told).toEqual([THREAD])
})
