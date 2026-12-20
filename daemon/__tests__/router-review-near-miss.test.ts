// The production router: `review neom …` (a model one slip off, no colon) starts nothing and says what was meant; a session's name
// is no near-miss; `review neon: …` and a topic opening with an ordinary word go on to the review.
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { registry, type SessionInfo } from '../../sessions/registry.js'
import { _setDaemonStartedAtForTesting } from '../../sessions/occupancy.js'
import * as reviewIntercepts from '../../app/commands/review.js'
import { fakeAdapter } from './test-harness.js'
import { setHydra } from './test-hydra.js'

process.stderr.write = (() => true) as any

const CHAN = '300000000000000003'
const OP = '100000000000000003'
let onMessage: (msg: any) => Promise<void>
const spies: Array<{ mockRestore(): void }> = []
const sent: string[] = []
const started: Array<{ topic?: string; model?: string; engine?: string }> = []
let n = 0

beforeAll(async () => {
  spies.push(spyOn(gateway, 'onMessage').mockImplementation(((cb: any) => { onMessage = cb }) as any))
  spies.push(spyOn(gateway, 'send').mockImplementation((async (_c: string, t: string) => { sent.push(t); return { id: `s${++n}` } }) as any))
  spies.push(spyOn(gateway, 'typing').mockImplementation((async () => {}) as any))
  spies.push(spyOn(gateway, 'react').mockImplementation((async () => {}) as any))
  spies.push(setHydra({ operators: [OP], channels: { [CHAN]: { requireMention: false } } }))
  spies.push(spyOn(reviewIntercepts, 'handleReviewIntercept').mockImplementation((async (_m: any, _r: number, topic: string | undefined, model: string | undefined, _mods: any, engine: string | undefined) => { started.push({ topic, model, engine }) }) as any))
  _setDaemonStartedAtForTesting(0)
  ;(await import('../../app/router.js')).bindRouter()
})
afterAll(() => { for (const s of spies) s.mockRestore(); _setDaemonStartedAtForTesting(undefined) })
afterEach(() => { sent.length = 0; started.length = 0; registry.delete('neom') })

const say = async (content: string) => {
  await onMessage({ id: `m${++n}`, channelId: 'nm-thread', parentChannelId: CHAN, authorId: OP, authorUsername: 'u', content, isBot: false, isDM: false, isThread: true, attachments: [], createdAt: new Date() })
  for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r))
}

test('a near-miss model starts nothing and says what was meant', async () => {
  await say('review neom +op - help critique the parser')
  expect(started).toEqual([])
  expect(sent).toEqual(['_Did you mean `review neon: +op help critique the parser`? Nothing started. To review it as typed, put another word before `neom`._'])
  // The command the hint offers, sent as written, is the review the sender meant: the neon model, the `+op` lens.
  const corrected = sent[0].match(/`(review [^`]+)`/)![1]
  sent.length = 0
  await say(corrected)
  expect(sent).toEqual([])
  expect(started).toEqual([{ topic: 'help critique the parser', model: 'gemini-4-neon-high', engine: 'agy' }])
})

test('a session named like the word is no near-miss', async () => {
  registry.set('neom', { sessionId: 'neom', tmuxName: 'neom', topic: 't', threadId: 'x', createdAt: 1, lastActive: 1, listening: false, engine: 'claude', sessionType: 'thread_owner', adapter: fakeAdapter({ liveness: () => 'alive', usage: () => null }) } as unknown as SessionInfo)
  await say('review neom - help critique the parser')
  expect(sent).toEqual([])
  expect(started).toEqual([{ topic: 'neom - help critique the parser', model: undefined, engine: undefined }])
})

test('the colon form, and prose that opens with a near-miss word, go on to the review', async () => {
  await say('review neon: help critique the parser')
  await say('review neom help critique the parser')
  expect(sent).toEqual([])
  expect(started.map(s => [s.topic, s.model])).toEqual([['help critique the parser', 'gemini-4-neon-high'], ['neom help critique the parser', undefined]])
})
