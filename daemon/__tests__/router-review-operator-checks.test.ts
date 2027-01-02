// The production router: while `review +owner-prompted` awaits the operator, the operator's next plain message in
// the thread answers the hold (a revision, `approve`, `cancel`); nobody else's does, and nothing answers it once the
// wait is over.
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { registry, type SessionInfo } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { _setDaemonStartedAtForTesting } from '../../sessions/occupancy.js'
import { startProtocolRun, onRunAdvance, getRunByThread, cancelRun, __test } from '../../app/protocol-runner.js'
import review from '../../protocols/review.js'
import { fakeAdapter } from './test-harness.js'
import { setHydra } from './test-hydra.js'
import * as globalCmds from '../../app/commands/global.js'
import * as statusCmds from '../../app/commands/status.js'
import * as threadCmds from '../../app/commands/thread.js'

process.stderr.write = (() => true) as any

const CHAN = '300000000000000002'
const OP = '100000000000000002'
const THREAD = 'rh-thread-1'
let onMessage: (msg: any) => Promise<void>
const spies: Array<{ mockRestore(): void }> = []
const landed: Array<{ to: string; content: string }> = []
const reacted: string[] = []
const spawned: string[] = []
const sent: string[] = []
const handled: string[] = []
let n = 0

beforeAll(async () => {
  spies.push(spyOn(gateway, 'onMessage').mockImplementation(((cb: any) => { onMessage = cb }) as any))
  spies.push(spyOn(gateway, 'send').mockImplementation((async (_c: string, t: string) => { sent.push(t); return { id: `s${++n}` } }) as any))
  for (const [mod, name] of [[statusCmds, 'handleHealthIntercept'], [globalCmds, 'handleCommandsIntercept'], [globalCmds, 'handleRestartIntercept'], [threadCmds, 'handleRespawnIntercept'], [threadCmds, 'handlePeekIntercept']] as const) {
    spies.push(spyOn(mod as any, name).mockImplementation((async () => { handled.push(name) }) as any))
  }
  spies.push(spyOn(gateway, 'typing').mockImplementation((async () => {}) as any))
  spies.push(spyOn(gateway, 'react').mockImplementation((async (_c: string, _m: string, e: string) => { reacted.push(e) }) as any))
  spies.push(setHydra({ operators: [OP], channels: { [CHAN]: { requireMention: false } } }))
  spies.push(spyOn(transport, 'deliver').mockImplementation((async (to: string, m: any) => { if (m.type === 'notification') landed.push({ to, content: m.content }); return { status: 'accepted', via: 'bridge-socket' } }) as any))
  __test!.setLifecycle({
    doSpawnSession: (async () => { const sid = `rh-critic-${++n}`; spawned.push(sid); registry.set(sid, { ...owner, sessionId: sid, tmuxName: sid, sessionType: 'thread_guest' } as SessionInfo); return { name: sid, sessionId: sid, threadId: THREAD, url: '' } }) as any,
    killSession: (async (info: SessionInfo) => { registry.delete(info.sessionId) }) as any,
  })
  _setDaemonStartedAtForTesting(0)
  ;(await import('../../app/router.js')).bindRouter()
})
afterAll(() => { for (const s of spies) s.mockRestore(); __test!.resetLifecycle(); _setDaemonStartedAtForTesting(undefined) })

const owner = {
  sessionId: 'rh-owner', tmuxName: 'rh-owner', topic: 't', threadId: THREAD, createdAt: Date.now() - 600_000, lastActive: 1, listening: true,
  engine: 'claude', sessionType: 'thread_owner', adapter: fakeAdapter({ liveness: () => 'alive', usage: () => null }),
} as unknown as SessionInfo

async function holding(): Promise<void> {
  registry.set(owner.sessionId, { ...owner })
  registry.setThread(THREAD, owner.sessionId)
  transport.bridges.set(owner.sessionId, { sessionId: owner.sessionId, socket: { destroyed: false, write: () => true } } as any)
  await startProtocolRun(review, THREAD, owner.sessionId, { rounds: 1, topic: 'the parser', ownerPrompted: true })
  expect((await onRunAdvance(owner.sessionId, 'the post\n--- reviewer-prompt.md ---\n**Questions**\n1. Is it right?')).ok).toBe(true)
  expect(getRunByThread(THREAD)?.phase).toBe('operator_checks')
  landed.length = 0; reacted.length = 0
}
afterEach(async () => {
  const run = getRunByThread(THREAD)
  if (run) await cancelRun(run, 'test over')
  transport.bridges.delete(owner.sessionId)
  for (const sid of spawned.splice(0)) registry.delete(sid)
  registry.delete(owner.sessionId); registry.deleteThread(THREAD)
})

const say = (content: string, authorId = OP, tapped?: true) =>
  onMessage({ id: `m${++n}`, channelId: THREAD, authorId, authorUsername: 'u', content, isBot: false, isDM: false, isThread: true, parentChannelId: CHAN, effectiveThreadId: THREAD, attachments: [], createdAt: new Date(), ...(tapped && { tapped }) })
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)) }

test("the operator's reply is a revision: back to the owner, quoted, not delivered as a plain message", async () => {
  await holding()
  await say('also check timeouts'); await settle()
  expect(getRunByThread(THREAD)?.phase).toBe('owner_prompts')
  expect(landed).toHaveLength(1)
  expect(landed[0].to).toBe(owner.sessionId)
  expect(landed[0].content).toContain('> also check timeouts')
  expect(reacted).toContain('📝')
})

// Guards: a tap on Merge, which posts "Merged" for the operator, taken as their change to the review's prompt.
test('what a tap says for the operator does not answer the wait: it reaches the session', async () => {
  await holding()
  await say('Merged: "Fix" (o/r#42)', OP, true); await settle()
  const run = getRunByThread(THREAD)!
  expect([run.phase, run.operatorReplies ?? []]).toEqual(['operator_checks', []])
  expect(landed.map(l => [l.to, l.content])).toEqual([[owner.sessionId, 'Merged: "Fix" (o/r#42)']])
})

test('`approve` starts the critic at once', async () => {
  await holding()
  await say('approve'); await settle()
  expect(getRunByThread(THREAD)?.phase).toBe('critic_turn')
  expect(spawned).toHaveLength(1)
  expect(reacted).toContain('✅')
})

test('a tagged `approve` is still approve', async () => {
  await holding()
  Object.defineProperty(gateway, 'botId', { value: '424242', configurable: true })
  try {
    await say('<@424242> approve'); await settle()
  } finally { delete (gateway as any).botId }
  expect(getRunByThread(THREAD)?.phase).toBe('critic_turn')
})

test('`cancel` cancels the run', async () => {
  await holding()
  await say('cancel'); await settle()
  expect(getRunByThread(THREAD)).toBeUndefined()
  expect(spawned).toHaveLength(0)
})

test("someone else's message does not answer the wait", async () => {
  await holding()
  await say('approve', '999999999999999999'); await settle()
  expect(getRunByThread(THREAD)?.phase).toBe('operator_checks')
  expect(spawned).toHaveLength(0)
})

test('outside a wait, the operator\'s message reaches the session as usual', async () => {
  await holding()
  await say('approve'); await settle()
  landed.length = 0
  await say('how is it going?'); await settle()
  expect(getRunByThread(THREAD)?.phase).toBe('critic_turn')
  expect(landed.some(l => l.to === owner.sessionId && l.content.includes('how is it going?'))).toBe(true)
})

async function writing(): Promise<void> {
  registry.set(owner.sessionId, { ...owner })
  registry.setThread(THREAD, owner.sessionId)
  transport.bridges.set(owner.sessionId, { sessionId: owner.sessionId, socket: { destroyed: false, write: () => true } } as any)
  await startProtocolRun(review, THREAD, owner.sessionId, { rounds: 1, topic: 'the parser', ownerPrompted: true })
  expect(getRunByThread(THREAD)?.phase).toBe('owner_prompts')
  landed.length = 0; reacted.length = 0
}

// Every command still reaches its handler in both opening phases; the run keeps none of it.
const COMMANDS: Array<[string, (r: { handled: string[]; sent: string[]; reacted: string[] }) => boolean]> = [
  ['status', r => r.handled.includes('handleHealthIntercept')],
  ['help', r => r.handled.includes('handleCommandsIntercept')],
  ['restart', r => r.handled.includes('handleRestartIntercept')],
  ['respawn', r => r.handled.includes('handleRespawnIntercept')],
  ['peek', r => r.handled.includes('handlePeekIntercept')],
  ['allow', r => r.sent.some(t => t.includes('No pending permission'))],
  ['keys enter', r => r.reacted.some(e => e === '⌨️' || e === '⏳' || e === '❌')],
  ['!stop that', r => r.reacted.includes('⚡')],
  ['review: something else', r => r.sent.some(t => /already in progress/i.test(t))],
  ['review 3 opus: something else', r => r.sent.some(t => /already in progress/i.test(t))],
]
for (const [phase, open] of [['owner_prompts', writing], ['operator_checks', holding]] as const) {
  for (const [command, reached] of COMMANDS) {
    test(`in ${phase}, \`${command}\` reaches its handler, and the run keeps none of it`, async () => {
      await open()
      handled.length = 0; sent.length = 0
      await say(command); await settle()
      const run = getRunByThread(THREAD)!
      expect(run.phase).toBe(phase)
      expect(run.operatorReplies ?? []).toEqual([])
      expect(reached({ handled, sent, reacted })).toBe(true)
    })
  }
}

// A revision of a *reviewer* prompt naturally starts "review…": it is the operator's answer, not a second review.
for (const phrase of ['review the timeout path too, not only retries', 'reviewer should also read the lexer', 'reviews of the parser should cover retries']) {
  test(`"${phrase}" is a revision, not a review command`, async () => {
    await holding()
    await say(phrase); await settle()
    const run = getRunByThread(THREAD)!
    expect(run.phase).toBe('owner_prompts')
    expect(run.operatorReplies).toEqual([phrase])
    expect(landed.some(l => l.to === owner.sessionId && l.content.includes(`> ${phrase}`))).toBe(true)
  })
}

test('`kill review` still goes first during the wait', async () => {
  await holding()
  await say('kill review'); await settle()
  expect(getRunByThread(THREAD)).toBeUndefined()
  expect(spawned).toHaveLength(0)
})

test('a held `approve` gets its ✅ when it is taken, after the post lands', async () => {
  registry.set(owner.sessionId, { ...owner })
  registry.setThread(THREAD, owner.sessionId)
  transport.bridges.set(owner.sessionId, { sessionId: owner.sessionId, socket: { destroyed: false, write: () => true } } as any)
  await startProtocolRun(review, THREAD, owner.sessionId, { rounds: 1, topic: 'the parser', ownerPrompted: true })
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  const send = (gateway.send as any).getMockImplementation()
  ;(gateway.send as any).mockImplementation(async (c: string, t: string, o?: any) => { if (t === 'the post') await gate; return send(c, t, o) })
  reacted.length = 0
  const advancing = onRunAdvance(owner.sessionId, 'the post\n--- reviewer-prompt.md ---\n**Questions**\n1. Is it right?')
  await settle()
  await say('approve'); await settle()
  expect(reacted).toEqual([])
  expect(spawned).toHaveLength(0)
  release()
  expect((await advancing).ok).toBe(true)
  await settle()
  ;(gateway.send as any).mockImplementation(send)
  expect(getRunByThread(THREAD)?.phase).toBe('critic_turn')
  expect(reacted).toContain('✅')
  expect(spawned).toHaveLength(1)
})

test('while the owner revises, "review…" is kept for it, and `cancel` cancels', async () => {
  await holding()
  await say('also check timeouts'); await settle()
  landed.length = 0
  await say('review the lexer too'); await settle()
  const run = getRunByThread(THREAD)!
  expect(run.phase).toBe('owner_prompts')
  expect(run.operatorReplies).toEqual(['also check timeouts', 'review the lexer too'])
  expect(landed.some(l => l.to === owner.sessionId && l.content.includes('> review the lexer too'))).toBe(true)
  await say('cancel'); await settle()
  expect(getRunByThread(THREAD)).toBeUndefined()
})

test('`review +op: 3 opus: topic` takes the count and the model, as without +op', async () => {
  registry.set(owner.sessionId, { ...owner })
  registry.setThread(THREAD, owner.sessionId)
  transport.bridges.set(owner.sessionId, { sessionId: owner.sessionId, socket: { destroyed: false, write: () => true } } as any)
  await say('review +op: 3 opus: the parser'); await settle()
  const run = getRunByThread(THREAD)!
  expect(run.phase).toBe('owner_prompts')
  expect(run.rounds).toBe(3)
  expect(String(run.params.model)).toContain('opus')
  expect(run.params.topic).toBe('the parser')
})

test('`REVIEW +OP: x` is owner-prompted too, in any case', async () => {
  registry.set(owner.sessionId, { ...owner })
  registry.setThread(THREAD, owner.sessionId)
  transport.bridges.set(owner.sessionId, { sessionId: owner.sessionId, socket: { destroyed: false, write: () => true } } as any)
  await say('REVIEW +OP: the parser'); await settle()
  const run = getRunByThread(THREAD)!
  expect(run.phase).toBe('owner_prompts')
  expect(run.params.topic).toBe('the parser')
})
