import { describe, test, expect, afterEach, beforeEach, spyOn } from 'bun:test'
import { engines } from '../../sessions/engine-instances.js'
import { registry } from '../../sessions/registry.js'
import { createStartedHarness, type TestHarness } from './test-harness.js'
import { takeStarterAnswer, takeOperatorAnswer } from '../../app/protocol-runner.js'
import { runHeader } from '../../app/protocol/notify.js'
import { preludeNote } from '../../app/review-start.js'
import { resolveModifiers, partitionFlagModifiers } from '../../protocols/modifiers.js'
import { protocol } from '../../protocols/dsl.js'
import review, { REVIEWER_PROMPT_FILE, ownerPromptsInstructions, ownerPromptTemplate } from '../../protocols/review.js'
import './arm-gate.js'

// `review +op!`: the owner posts the reviewer's prompt as `+op` does, and the run goes straight to the critic.
// Nothing waits in operator_checks; the closing lines say the prompt was approved in advance.

process.stderr.write = (() => true) as any

const TOPIC = 'is the retry path in the parser excellent?'
const POST = `🧭 **What I understand you want reviewed**\nThe retry path.\n\n📎 **The prompt I propose sending the reviewer** *(attached)*\ntl;dr: 1 question`
const FILE = 'Read parser.ts.'
const SUBMISSION = `${POST}\n--- ${REVIEWER_PROMPT_FILE} ---\n${FILE}`
const STARTER = 'starter-sid'

let h: TestHarness
let aliveSpy: ReturnType<typeof spyOn>
beforeEach(() => {
  aliveSpy = spyOn(engines.claude, 'isAlive').mockReturnValue(true)
  registry.set(STARTER, { sessionId: STARTER, topic: 't', threadId: `thread-${STARTER}`, createdAt: Date.now(), lastActive: Date.now(), tmuxName: 'starter', listening: false, engine: 'claude', adapter: engines.claude, sessionType: 'thread_owner' } as any)
})
afterEach(() => {
  aliveSpy.mockRestore()
  h?.dispose()
  h = undefined as any
  registry.delete(STARTER)
})

const opened = (ownerPrompted: unknown, params: Record<string, unknown> = {}, starter?: string) =>
  createStartedHarness(review, { rounds: 3, topic: TOPIC, params: { ownerPrompted, ...params }, starter })
const seedOf = (h: TestHarness) => (h.spawnOptsSeen[0]?.promptBuilder as (sid: string, name: string) => string)('sid', 'critic-name')

describe('review +op!: no wait', () => {
  test('the owner\'s post goes straight to critic_turn: the critic spawns at once, the post stays in the thread, and no check is ever held', async () => {
    h = await opened('approved')
    expect(h.phase).toBe('owner_prompts')
    expect((await h.advance('owner', SUBMISSION)).ok).toBe(true)
    expect(h.phase).toBe('critic_turn')
    expect(h.round).toBe(1)
    expect(h.run.participants.has('critic')).toBe(true)
    expect(h.spawnOptsSeen).toHaveLength(1)
    // The operator can still read what the critic was given.
    expect(h.threadMessages.some(m => m.text === POST)).toBe(true)
    expect(h.attachedFiles).toEqual([{ name: REVIEWER_PROMPT_FILE, content: `${FILE}\n` }])
    // No status line ever asked the operator for anything, and no window was armed for them.
    expect(h.run.statusHistory.join('\n')).not.toContain('your turn')
    expect(h.threadMessages.some(m => /your turn|starts on its own/.test(m.text))).toBe(false)
    expect(seedOf(h)).toContain(FILE)
  })

  test('plain `+op` is unchanged: the post waits in operator_checks until the operator answers or it lapses', async () => {
    h = await opened(true)
    await h.advance('owner', SUBMISSION)
    expect(h.phase).toBe('operator_checks')
    expect(h.spawnOptsSeen).toHaveLength(0)
    await h.tick(review.windowMs('operator_checks')! + 1_000)
    expect(h.phase).toBe('critic_turn')
    expect(seedOf(h)).toContain('the operator had the chance to correct it')
    expect(seedOf(h)).not.toContain('approved in advance')
  })

  test('the critic\'s seed and the owner\'s kickoff say the prompt was approved in advance, not that the operator had the chance to correct it', async () => {
    h = await opened('approved')
    await h.advance('owner', SUBMISSION)
    const seed = seedOf(h)
    expect(seed).toContain('approved in advance with `+op!`: the operator saw it posted but was not asked to check it')
    expect(seed).not.toContain('had the chance to correct it')
    h.dispose()
    h = await opened('approved', { directSubagent: true })
    await h.advance('owner', SUBMISSION)
    expect(h.phase).toBe('subagent_review')
    expect(h.actorNotifications('owner').join('\n')).toContain('approved in advance with `+op!`')
  })

  test('the owner is told nothing waits on the operator, not that it has minutes to answer', async () => {
    h = await opened('approved')
    const kickoff = h.actorNotifications('owner').join('\n')
    expect(kickoff).toContain('nothing waits on them')
    expect(kickoff).not.toContain('silence starts it')
    const plain = ownerPromptsInstructions(TOPIC)
    expect(plain).toContain('silence starts it when the time is up')
    expect(plain).not.toContain('nothing waits on them')
  })

  test('the header names `+owner-prompted!` and its meaning, never `+owner-prompted`', async () => {
    h = await opened('approved')
    const header = runHeader(review, h.run.params, 3)
    expect(header).toContain("- `+owner-prompted!`: the owner writes the reviewer's prompt and posts it; the review starts at once, with no check")
    expect(header).not.toContain('`+owner-prompted`')
    expect(runHeader(review, { ownerPrompted: true }, 3)).toContain('- `+owner-prompted`: ')
  })

  test('the run composes with +subagent: the post leads to the owner-run review, briefed with it', async () => {
    h = await opened('approved', { directSubagent: true })
    await h.advance('owner', SUBMISSION)
    expect(h.phase).toBe('subagent_review')
    expect(h.spawnOptsSeen).toHaveLength(0)
  })

  test('a cancel while the owner writes still cancels', async () => {
    h = await opened('approved')
    await h.cancel('operator cancelled')
    expect(h.isTerminated).toBe(true)
  })
})

describe('review +op!: the starter', () => {
  test('there is no check to answer: the start note says so, where `+op` invites an answer and a plain review says nothing', () => {
    expect(preludeNote('kid', 'approved')).toContain('there is no check to answer')
    expect(preludeNote('kid', 'approved')).not.toContain('answer: "approve"')
    expect(preludeNote('kid', true)).toContain('answer: "approve"')
    expect(preludeNote('kid', undefined)).toBe('')
  })

  // Guards: a session that started a review of itself approving or rewriting its own check.
  test('a session reviewing itself cannot answer its own check', async () => {
    h = await opened(true, {}, STARTER)
    h.run.starterSessionId = h.run.ownerSessionId
    expect(await takeStarterAnswer(h.run.threadId, h.run.ownerSessionId, 'approve')).toEqual({ ok: false, reason: expect.stringContaining('cannot answer its own check') })
  })

  test('`approve` is refused with the `+op!` reason; `cancel` and notes to the owner still go through', async () => {
    h = await opened('approved', {}, STARTER)
    expect(await takeStarterAnswer(h.run.threadId, STARTER, 'approve')).toEqual({ ok: false, reason: expect.stringContaining('there is nothing to approve') })
    expect(await takeStarterAnswer(h.run.threadId, STARTER, 'also check the timeout path')).toEqual({ ok: true, answer: 'noted' })
    expect(h.actorNotifications('owner').join('\n')).toContain('timeout path')
    await h.advance('owner', SUBMISSION)
    expect(h.phase).toBe('critic_turn')
    expect(await takeStarterAnswer(h.run.threadId, STARTER, 'approve')).toEqual({ ok: false, reason: 'the review has already started: its check is over and only the operator can cancel it' })
  })

  test('the starter\'s `cancel` cancels while the owner writes', async () => {
    h = await opened('approved', {}, STARTER)
    expect(await takeStarterAnswer(h.run.threadId, STARTER, 'cancel')).toEqual({ ok: true, answer: 'cancelled' })
    expect(h.isTerminated).toBe(true)
  })
})

describe('review +op!: nothing in the post or the instructions offers a check', () => {
  const OFFERS = [/strike/i, /propose sending/i, /"right" or "change it"/, /to be rejected/, /the operator checks/, /silence starts it/]

  test('the post template: `+op` proposes and offers strikes; `+op!` says what was added and what is being sent', () => {
    const plain = ownerPromptTemplate()
    expect(plain).toContain("✳️ **I'd add** *(mine, strike any)*")
    expect(plain).toContain('📎 **The prompt I propose sending the reviewer** *(attached)*')
    expect(plain).toContain('specific enough to be rejected')
    expect(ownerPromptTemplate(false)).toBe(plain)
    const bang = ownerPromptTemplate(true)
    expect(bang).toContain('✳️ **I added** *(mine)*')
    expect(bang).toContain("📎 **The prompt I'm sending the reviewer** *(attached)*")
    for (const re of OFFERS) expect(bang).not.toMatch(re)
    // The same three headings, in the same order, so a reader's eye finds them in both.
    const heads = (t: string) => t.split('\n').filter(l => /^\S+ \*\*/.test(l)).map(l => l.split(' ')[0])
    expect(heads(bang)).toEqual(heads(plain))
  })

  test('the owner\'s instructions: the `+op!` ones carry its template and no invitation to check, strike or answer; `+op`\'s keep them', async () => {
    h = await opened('approved')
    const bang = h.actorNotifications('owner').join('\n')
    expect(bang).toContain(ownerPromptTemplate(true))
    for (const re of OFFERS) expect(bang).not.toMatch(re)
    h.dispose()
    h = await opened(true)
    const plain = h.actorNotifications('owner').join('\n')
    expect(plain).toContain(ownerPromptTemplate())
    for (const re of OFFERS) expect(plain).toMatch(re)
  })
})

describe('review: a word held while the post is sending reaches the critic as well as the owner', () => {
  const WORD = 'and check the timeout path too'
  async function heldDuringPost(ownerPrompted: unknown, first?: string) {
    h = await opened(ownerPrompted)
    const { gateway } = await import('../../infra/config.js')
    const send = gateway.send
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    ;(gateway as any).send = async (c: string, t: string, o?: any) => { if (t === POST) await gate; return send(c, t, o) }
    try {
      const advancing = h.advance('owner', SUBMISSION)
      for (let i = 0; i < 20 && h.phase === 'owner_prompts'; i++) await Promise.resolve()
      if (first) expect(await takeOperatorAnswer(h.run.threadId, first)).toBe('noted')
      expect(await takeOperatorAnswer(h.run.threadId, WORD)).toBe('noted')
      release()
      await advancing
    } finally { (gateway as any).send = send }
    for (let i = 0; i < 20; i++) await Promise.resolve()
  }
  const critic = () => seedOf(h).includes(WORD) || h.actorNotifications('critic').some(n => n.includes(WORD))

  test('under `+op!`', async () => {
    await heldDuringPost('approved')
    expect(h.phase).toBe('critic_turn')
    expect(h.actorNotifications('owner').some(n => n.includes(WORD))).toBe(true)
    expect(critic()).toBe(true)
  })

  test('under `+op`, behind a held `approve` (the path they share)', async () => {
    await heldDuringPost(true, 'approve')
    expect(h.phase).toBe('critic_turn')
    expect(h.actorNotifications('owner').some(n => n.includes(WORD))).toBe(true)
    expect(critic()).toBe(true)
  })
})

describe('review +op!: the table', () => {
  test('the one param holds both asks: preludeFor is the same phase for true and approved, and a run without it has none', () => {
    expect(review.preludeFor({ ownerPrompted: true })).toBe('owner_prompts')
    expect(review.preludeFor({ ownerPrompted: 'approved' })).toBe('owner_prompts')
    expect(review.preludeFor({})).toBeUndefined()
    expect(partitionFlagModifiers(resolveModifiers(['op!', 'security']).resolved).params).toEqual({ ownerPrompted: 'approved' })
  })

  const base = {
    emoji: 'x', display: 'X', roles: { a: 'A', o: 'O' }, owner: 'o' as const, initialPhase: 'work' as const, cancelPhase: 'cancelled' as const,
    windows: { write: '5m', work: '5m' },
  }
  const work = { actor: 'a', on: { done: 'end', cancel: 'cancelled' }, advanceEvent: 'done' }
  const end = { actor: 'o', on: {} }
  const cancelled = { actor: 'o', on: {} }

  test('advanceEventWhen must name one of the phase\'s transitions and sit beside an advanceEvent', () => {
    const write = (extra: object) => ({ actor: 'o', prelude: true, on: { posted: 'work', cancel: 'cancelled' }, advanceEvent: 'posted', ...extra })
    const phases = (w: object) => ({ work, end, cancelled, write: w }) as any
    expect(() => protocol('ok', { ...base, preludes: { p: 'write' }, phases: phases(write({ advanceEventWhen: { param: 'p', value: 'x', event: 'posted' } })) })).not.toThrow()
    expect(() => protocol('bad', { ...base, preludes: { p: 'write' }, phases: phases(write({ advanceEventWhen: { param: 'p', value: 'x', event: 'nope' } })) })).toThrow(/not one of its transitions/)
    const { advanceEvent: _, ...noAdvance } = write({ advanceEventWhen: { param: 'p', value: 'x', event: 'posted' } }) as any
    expect(() => protocol('bad', { ...base, preludes: { p: 'write' }, phases: phases(noAdvance) })).toThrow(/no advanceEvent/)
  })

  test('only the owner_prompts phase of the review protocol branches on the param', () => {
    expect(review.phases.owner_prompts.advanceEventWhen).toEqual({ param: 'ownerPrompted', value: 'approved', event: 'prompt_approved' })
    expect(review.phases.owner_prompts.on.prompt_approved).toBe('critic_turn')
    expect(Object.entries(review.phases).filter(([, p]) => (p as any).advanceEventWhen).map(([n]) => n)).toEqual(['owner_prompts'])
  })
})

describe('review +op!: the hold ends with the advance that left the prelude', () => {
  test('an operator word sent during a later advance is not held', async () => {
    h = await opened('approved')
    await h.advance('owner', SUBMISSION)
    expect(h.phase).toBe('critic_turn')
    const CRITIC_POST = 'All good.\nStructural: 0 · Bounded: 0'
    const { gateway } = await import('../../infra/config.js')
    const send = gateway.send
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    ;(gateway as any).send = async (c: string, t: string, o?: any) => { if (t.includes('All good.')) await gate; return send(c, t, o) }
    try {
      const advancing = h.advance('critic', CRITIC_POST, 'approve')
      for (let i = 0; i < 20 && h.phase === 'critic_turn'; i++) await Promise.resolve()
      expect(h.phase).toBe('cleanup')
      // Mid-advance, but not one that began in the prelude: the word is ordinary chat, left to its usual route.
      expect(await takeOperatorAnswer(h.run.threadId, 'also check the timeout path')).toBeUndefined()
      expect(h.run.heldOperatorWords).toBeUndefined()
      release()
      await advancing
    } finally { (gateway as any).send = send }
    expect(h.run._leavingPrelude).toBeUndefined()
  })
})
