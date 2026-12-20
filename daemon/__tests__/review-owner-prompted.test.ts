import { describe, test, expect, afterEach, beforeEach, spyOn } from 'bun:test'
import { engines } from '../../sessions/engine-instances.js'
import { createStartedHarness, type TestHarness } from './test-harness.js'
import { takeOperatorAnswer, getActiveRuns, splitAttachment, formatOperatorNotes } from '../../app/protocol-runner.js'
import { gateway } from '../../infra/config.js'
import { emojiOfName } from '../../sessions/anchor-state.js'
import { registry } from '../../sessions/registry.js'
import { DEFAULT_MODEL } from '../../shared/constants.js'
import { runHeader } from '../../app/protocol/notify.js'
import { resolveModifiers } from '../../protocols/modifiers.js'
import { protocol, versionedFileName } from '../../protocols/dsl.js'
import review, { ownerPromptTemplate, reviewerPromptTemplate, ownerPromptsRevision, REVIEWER_PROMPT_FILE } from '../../protocols/review.js'
import './arm-gate.js'

// `review +owner-prompted`: the owner posts its reading of the operator and the
// critic's prompt, the operator has a hold to answer, then the run proper starts.

let h: TestHarness
let aliveSpy: ReturnType<typeof spyOn>
beforeEach(() => { aliveSpy = spyOn(engines.claude, 'liveness').mockReturnValue('alive') })
afterEach(() => {
  aliveSpy.mockRestore()
  h?.dispose()
  h = undefined as any
})

const CHECK_MS = review.windowMs('operator_checks')!
const TOPIC = 'is the retry path in the parser excellent? no new deps'
const POST = [
  `🧭 **What I understand you want reviewed**`,
  `The retry path in parser.ts, held to "excellent": a reader trusts it under every failure without reading twice.`,
  `> is the retry path in the parser excellent? no new deps`,
  `I took "excellent" to mean correct on every failure path and obvious on first read.`,
  ``,
  `✳️ **I'd add** *(mine, strike any)*`,
  `Nothing.`,
  ``,
  `📎 **The prompt I propose sending the reviewer** *(attached)*`,
  `tl;dr: 2 questions · reads parser.ts first · leaves the lexer alone`,
].join('\n')
const FILE = [
  `**Goal, in the operator's words**`,
  `> is the retry path in the parser excellent? no new deps`,
  ``,
  `**Target**`,
  `parser.ts, the retry path`,
  ``,
  `**Read first**`,
  `- parser.ts: the retry loop`,
  ``,
  `**Constraints**`,
  `- No new deps`,
  ``,
  `**Questions**`,
  `1. Does every failure path retry or fail cleanly?`,
  `2. Is the backoff obvious on first read?`,
  ``,
  `**Leave alone**`,
  `Do not touch the lexer.`,
].join('\n')
/** What the owner passes to advance: the post, the marker line, the file. */
const SUBMISSION = `${POST}\n--- ${REVIEWER_PROMPT_FILE} ---\n${FILE}`

async function opened(params: Record<string, unknown> = {}): Promise<TestHarness> {
  return createStartedHarness(review, { rounds: 3, topic: TOPIC, params: { ownerPrompted: true, ...params } })
}

/** The seed a role was spawned with, rebuilt from the recorded spawn options. */
function seedOf(h: TestHarness, i = 0): string {
  const build = h.spawnOptsSeen[i]?.promptBuilder as ((sid: string, name: string) => string) | undefined
  if (!build) throw new Error('no spawn recorded')
  return build('sid', 'critic-name')
}

describe('review +owner-prompted: the opening', () => {
  test('starts with the owner alone in owner_prompts, instructed in the post and file shapes', async () => {
    h = await opened()
    expect(h.phase).toBe('owner_prompts')
    expect([...h.run.participants.keys()]).toEqual(['owner'])
    expect(h.spawnOptsSeen).toHaveLength(0)

    const kickoff = h.actorNotifications('owner').join('\n')
    expect(kickoff).toContain(ownerPromptTemplate())
    expect(kickoff).toContain(TOPIC)
    // The anchoring rule is said, not implied.
    expect(kickoff).toContain('never your opinion of it')
    expect(kickoff).toContain('Scope and questions, not conclusions')
    expect(kickoff).toContain(reviewerPromptTemplate())
    expect(kickoff).toContain(`--- ${REVIEWER_PROMPT_FILE} ---`)
    // The template is the coordinator's shape, line for line in its headings.
    expect(ownerPromptTemplate().split('\n').filter(l => /^\S+ \*\*/.test(l))).toEqual([
      '🧭 **What I understand you want reviewed**',
      "✳️ **I'd add** *(mine, strike any)*",
      '📎 **The prompt I propose sending the reviewer** *(attached)*',
    ])
    expect(ownerPromptTemplate()).toContain('tl;dr: <N> questions · reads <X> first · leaves <Y> alone')
    // The file carries no verdict vocabulary: the critic's own seed owns it.
    expect(reviewerPromptTemplate()).not.toMatch(/approve|request_changes|verdict/i)
  })

  test("the owner's post lands in the thread, hydra adds the operator's choices, and the run waits; no critic yet", async () => {
    h = await opened()
    expect((await h.advance('owner', SUBMISSION)).ok).toBe(true)
    expect(h.phase).toBe('operator_checks')
    const at = h.threadMessages.findIndex(m => m.text === POST)
    expect(at).toBeGreaterThanOrEqual(0)
    // The post carries the prompt as a file, not in its text.
    expect(h.threadMessages[at].opts?.files).toHaveLength(1)
    expect(h.attachedFiles).toEqual([{ name: REVIEWER_PROMPT_FILE, content: `${FILE}\n` }])
    expect(h.threadMessages[at].text).not.toContain('**Questions**')
    // hydra's status line says it is the operator's turn, what answers it, and the clock time it goes on by itself
    // (drawn by the platform in the reader's timezone; a countdown would go stale once they answer).
    expect(h.threadMessages[at + 1].text).toMatch(/^> \*\*⚔️ REVIEW ⁰₃\*\* — your turn · `approve` · reply to change it · `cancel` · starts on its own at <t:\d+:t>$/)
    // No session acts here: the owner holds no turn.
    expect(review.phases.operator_checks.actor).toBeUndefined()
    expect(h.spawnOptsSeen).toHaveLength(0)
    // Nobody acts in a hold: the owner cannot advance or extend it.
    expect(await h.advance('owner', 'again')).toEqual({ ok: false, reason: 'the operator is checking ("operator_checks"): wait for their answer' })
    expect(h.extend('owner', 'more time', 5).ok).toBe(false)
  })

  test('a post without its file is refused, and the run stays with the owner', async () => {
    h = await opened()
    const r = await h.advance('owner', POST)
    expect(r.ok).toBe(false)
    expect((r as { reason: string }).reason).toContain(`--- ${REVIEWER_PROMPT_FILE} ---`)
    expect(h.phase).toBe('owner_prompts')
    expect(h.threadMessages.some(m => m.text === POST)).toBe(false)
  })

  test('the owner_prompts window lapsing cancels the run (nothing was posted)', async () => {
    h = await opened()
    await h.tick(review.windowMs('owner_prompts')! + 1_000)
    // The owner is idle, not working: the timeout is not deferred.
    expect(h.isTerminated).toBe(true)
    expect(h.completionEvents[0].outcome).toBe('cancelled')
  })
})

describe('review +owner-prompted: the operator check', () => {
  test('no reply within the window starts the critic, seeded with the operator\'s words, then the prompt file only', async () => {
    h = await opened()
    await h.advance('owner', SUBMISSION)
    await h.tick(CHECK_MS - 1_000)
    expect(h.phase).toBe('operator_checks')
    expect(h.spawnOptsSeen).toHaveLength(0)

    await h.tick(2_000)
    expect(h.phase).toBe('critic_turn')
    expect(h.round).toBe(1)
    expect(h.run.participants.has('critic')).toBe(true)
    expect(h.spawnOptsSeen).toHaveLength(1)
    const seed = seedOf(h)
    expect(seed).toContain(FILE)
    expect(seed).not.toContain(POST)
    expect(seed).not.toContain('🧭')
    expect(seed).toContain(`- At the start: <request>${TOPIC}</request>`)
    expect(seed.indexOf(`- At the start: <request>${TOPIC}</request>`)).toBeLessThan(seed.indexOf(FILE))
    // Nothing in the seed points the critic at the owner's post (it can still read the thread, like any critic).
    expect(seed).not.toContain('post that carries')
    expect(seed).toContain("the operator's latest word wins")
    expect(seed).not.toContain('Reply 1')
    // The owner is told the critic started from its prompt.
    expect(h.actorNotifications('owner').some(n => n.includes(`The Critic was given your \`${REVIEWER_PROMPT_FILE}\``))).toBe(true)
  })

  test('`approve` starts the critic at once', async () => {
    h = await opened()
    await h.advance('owner', SUBMISSION)
    expect(await takeOperatorAnswer(h.run.threadId, '  Approve ')).toBe('approved')
    expect(h.phase).toBe('critic_turn')
    expect(h.run.participants.has('critic')).toBe(true)

    // From here the run is a plain review.
    await h.advance('critic', 'All good.\nStructural: 0 · Bounded: 0', 'approve')
    expect(h.phase).toBe('cleanup')
    await h.advance('owner', '**Review Summary**')
    expect(h.completionEvents[0].outcome).toBe('complete')
    expect(h.completionEvents[0].rounds.completed).toBe(1)
  })

  test('a reply sends the owner back to revise; the repost restarts the wait and replaces the prompt', async () => {
    h = await opened()
    await h.advance('owner', SUBMISSION)
    await h.tick(CHECK_MS - 60_000)

    expect(await takeOperatorAnswer(h.run.threadId, 'also check the timeout handling\nand drop the lexer exclusion')).toBe('revision_requested')
    expect(h.phase).toBe('owner_prompts')
    const revision = h.actorNotifications('owner').at(-1)!
    expect(revision).toContain('> also check the timeout handling\n> and drop the lexer exclusion')
    expect(revision).toContain('Change only what their reply moved')
    // The old hold's timer is gone: its deadline passes with the owner revising.
    await h.tick(120_000)
    expect(h.phase).toBe('owner_prompts')

    const revised = SUBMISSION.replace('Do not touch the lexer.', 'Also: timeout handling.')
    await h.advance('owner', revised)
    expect(h.phase).toBe('operator_checks')
    await h.tick(CHECK_MS - 1_000)
    expect(h.phase).toBe('operator_checks')
    await h.tick(2_000)
    expect(h.phase).toBe('critic_turn')
    expect(seedOf(h)).toContain('Also: timeout handling.')
    expect(seedOf(h)).not.toContain('Do not touch the lexer.')
    // The operator's reply reaches the critic in their own words, after the topic.
    expect(seedOf(h)).toContain('- Reply 1: <request>also check the timeout handling\nand drop the lexer exclusion</request>')
  })

  test('`cancel` cancels, and no critic is ever spawned', async () => {
    h = await opened()
    await h.advance('owner', SUBMISSION)
    expect(await takeOperatorAnswer(h.run.threadId, 'cancel')).toBe('cancelled')
    expect(h.isTerminated).toBe(true)
    expect(h.completionEvents[0].outcome).toBe('cancelled')
    await h.tick(CHECK_MS * 2)
    expect(h.spawnOptsSeen).toHaveLength(0)
  })

  test('a word that lands while the post is still sending is held, then taken once it has landed: one critic', async () => {
    h = await opened()
    const { gateway } = await import('../../infra/config.js')
    const send = gateway.send
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    ;(gateway as any).send = async (c: string, t: string, o?: any) => { if (t === POST) await gate; return send(c, t, o) }
    try {
      const advancing = h.advance('owner', SUBMISSION)
      // The post is measured, then the phase moves, then it sends: wait for the move.
      for (let i = 0; i < 20 && h.phase !== 'operator_checks'; i++) await Promise.resolve()
      expect(h.phase).toBe('operator_checks')
      expect(await takeOperatorAnswer(h.run.threadId, 'approve')).toBe('noted')
      expect(h.spawnOptsSeen).toHaveLength(0)
      release()
      await advancing
    } finally { (gateway as any).send = send }
    expect(h.phase).toBe('critic_turn')
    expect(await takeOperatorAnswer(h.run.threadId, 'approve.')).toBeUndefined()
    expect(h.spawnOptsSeen).toHaveLength(1)
    expect(seedOf(h)).toContain(FILE)
  })

  test('a `cancel` that lands while the post is still sending cancels once it has landed', async () => {
    h = await opened()
    const { gateway } = await import('../../infra/config.js')
    const send = gateway.send
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    ;(gateway as any).send = async (c: string, t: string, o?: any) => { if (t === POST) await gate; return send(c, t, o) }
    try {
      const advancing = h.advance('owner', SUBMISSION)
      await Promise.resolve()
      expect(await takeOperatorAnswer(h.run.threadId, 'cancel')).toBe('noted')
      expect(h.isTerminated).toBe(false)
      release()
      await advancing
    } finally { (gateway as any).send = send }
    expect(h.isTerminated).toBe(true)
    expect(h.completionEvents[0].outcome).toBe('cancelled')
    expect(h.spawnOptsSeen).toHaveLength(0)
  })

  test('words held during the post are taken in order after it lands, each acknowledged then', async () => {
    h = await opened()
    const { gateway } = await import('../../infra/config.js')
    const send = gateway.send
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    ;(gateway as any).send = async (c: string, t: string, o?: any) => { if (t === POST) await gate; return send(c, t, o) }
    const acks: string[] = []
    try {
      const advancing = h.advance('owner', SUBMISSION)
      await Promise.resolve()
      expect(await takeOperatorAnswer(h.run.threadId, 'also check timeouts', e => acks.push(`1${e}`))).toBe('noted')
      expect(await takeOperatorAnswer(h.run.threadId, 'cancel', e => acks.push(`2${e}`))).toBe('noted')
      expect(acks).toEqual([])
      release()
      expect((await advancing).ok).toBe(true)
      await h.tick(0)
      // The held cancel was taken: a later word finds no run listening.
      expect(await takeOperatorAnswer(h.run.threadId, 'approve', e => acks.push(`3${e}`))).toBeUndefined()
    } finally { (gateway as any).send = send }
    expect(acks).toEqual(['1📝', '2🛑'])
    expect(h.run.operatorReplies).toEqual(['also check timeouts'])
    expect(h.isTerminated).toBe(true)
    expect(h.spawnOptsSeen).toHaveLength(0)
  })

  test('a live word while held ones are still being taken waits behind them: a cancel during the held approve\'s spawn still cancels', async () => {
    h = await opened()
    const { gateway } = await import('../../infra/config.js')
    const send = gateway.send
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    ;(gateway as any).send = async (c: string, t: string, o?: any) => { if (t === POST) await gate; return send(c, t, o) }
    h.mockResume({ spawnMs: 1_000 })
    try {
      const advancing = h.advance('owner', SUBMISSION)
      await Promise.resolve()
      expect(await takeOperatorAnswer(h.run.threadId, 'approve')).toBe('noted')
      release()
      expect((await advancing).ok).toBe(true)
      await Promise.resolve(); await Promise.resolve()
      // The held approve is spawning the critic; a cancel now joins the queue rather than overtaking it.
      expect(await takeOperatorAnswer(h.run.threadId, 'cancel')).toBe('noted')
      await h.tick(1_000)
      await h.tick(0)
    } finally { (gateway as any).send = send }
    expect(h.isTerminated).toBe(true)
    expect(h.completionEvents[0].outcome).toBe('cancelled')
  })

  test('while the owner revises, more words are kept and handed to it; they reach the critic in order', async () => {
    h = await opened()
    await h.advance('owner', SUBMISSION)
    await takeOperatorAnswer(h.run.threadId, 'also check timeouts')
    expect(h.phase).toBe('owner_prompts')
    expect(await takeOperatorAnswer(h.run.threadId, 'and the lexer')).toBe('noted')
    expect(h.phase).toBe('owner_prompts')
    expect(h.actorNotifications('owner').at(-1)).toContain('> and the lexer')
    await h.advance('owner', SUBMISSION)
    await takeOperatorAnswer(h.run.threadId, 'approve')
    const seed = seedOf(h)
    expect(seed).toContain('- Reply 1: <request>also check timeouts</request>')
    expect(seed).toContain('- Reply 2: <request>and the lexer</request>')
  })

  test('while the owner writes, `cancel` cancels and `approve` is not taken (nothing to approve yet)', async () => {
    h = await opened()
    expect(await takeOperatorAnswer(h.run.threadId, 'approve')).toBeUndefined()
    expect(h.phase).toBe('owner_prompts')
    expect(await takeOperatorAnswer(h.run.threadId, 'cancel')).toBe('cancelled')
    expect(h.isTerminated).toBe(true)
  })

  test('outside the prelude the operator\'s words are not taken', async () => {
    h = await opened()
    await h.advance('owner', SUBMISSION)
    await takeOperatorAnswer(h.run.threadId, 'approve')
    expect(h.phase).toBe('critic_turn')
    expect(await takeOperatorAnswer(h.run.threadId, 'cancel')).toBeUndefined()
    expect(h.isTerminated).toBe(false)
    expect(await takeOperatorAnswer('no-such-thread', 'approve')).toBeUndefined()
  })
})

describe('review +owner-prompted: composition', () => {
  test('with +subagent, the hold leads to the owner-run review, briefed with the posted prompt', async () => {
    h = await opened({ directSubagent: true })
    expect(h.phase).toBe('owner_prompts')
    await h.advance('owner', SUBMISSION)
    await takeOperatorAnswer(h.run.threadId, 'approve')
    expect(h.phase).toBe('subagent_review')
    expect(h.spawnOptsSeen).toHaveLength(0)
    expect(h.actorNotifications('owner').some(n => n.includes('Brief each subagent with your `reviewer-prompt.md`'))).toBe(true)
    await h.advance('owner', '**Review Summary**')
    expect(h.completionEvents[0].via).toBe('direct')
  })

  test('with +subagent +no-lenses, the owner reviews against its prompt and spawns no helpers', async () => {
    h = await opened({ directSubagent: true, noAutoLenses: true })
    expect(h.actorNotifications('owner').join('\n')).toContain('your fresh review subagents')
    await h.advance('owner', SUBMISSION)
    await takeOperatorAnswer(h.run.threadId, 'approve')
    const notes = h.actorNotifications('owner').join('\n')
    expect(notes).toContain('Review against your `reviewer-prompt.md`')
    expect(notes).not.toContain('Brief each subagent')
  })

  test('plain review is unchanged: critic_turn first, critic spawned at start', async () => {
    h = await createStartedHarness(review, { rounds: 3, topic: TOPIC })
    expect(h.phase).toBe('critic_turn')
    expect(h.spawnOptsSeen).toHaveLength(1)
    expect(seedOf(h)).toContain(`**Your focus:** <request>${TOPIC}</request>`)
    expect(seedOf(h)).not.toContain('**Your prompt**')
  })

  test('a cancel while the critic is spawning ends the late critic too', async () => {
    h = await opened()
    await h.advance('owner', SUBMISSION)
    h.mockResume({ spawnMs: 1_000 })
    const approving = takeOperatorAnswer(h.run.threadId, 'approve')
    const { cancelRun, getRunByThread } = await import('../../app/protocol-runner.js')
    await cancelRun(getRunByThread(h.run.threadId)!, 'cancelled by user')
    await h.tick(1_000)
    await approving
    expect(h.isTerminated).toBe(true)
    expect(h.killedSessions).toHaveLength(1)
    expect(getActiveRuns().some(r => r.threadId === h.run.threadId)).toBe(false)
  })
})

describe('review +owner-prompted: how it is shown', () => {
  const owner = () => `${emojiOfName('owner')} owner (The Owner)`

  test('the header names the run, one bullet per flag and lens with its meaning, then the focus as plain text', async () => {
    h = await opened({ noPonytail: true, modifiers: resolveModifiers(['security']).resolved })
    expect(h.threadMessages[0].text).toBe([
      `⚔️ **Adversarial Review** · up to 3 rounds · reviewer: ${DEFAULT_MODEL} (claude)`,
      '- `+no-ponytail`: no automatic `/ponytail review` helper',
      "- `+owner-prompted`: the owner writes the reviewer's prompt; you check it first",
      '- `+security`: a lens on security holes',
      `Focus: ${TOPIC}`,
    ].join('\n'))
  })

  test('plain review: no flags, no bullets; a long topic is one line, cut short', () => {
    const long = 'is the retry path excellent?\n\n' + 'every failure path, '.repeat(10)
    const header = runHeader(review, { topic: long }, 20)
    const [title, focus, ...rest] = header.split('\n')
    expect(title).toBe(`⚔️ **Adversarial Review** · up to 20 rounds · reviewer: ${DEFAULT_MODEL} (claude)`)
    expect(rest).toEqual([])
    expect(focus.startsWith('Focus: is the retry path excellent? every failure path,')).toBe(true)
    expect(focus.endsWith('…')).toBe(true)
    expect([...focus.slice('Focus: '.length)].length).toBeLessThanOrEqual(120)
    expect(runHeader(review, {}, 1)).toBe(`⚔️ **Adversarial Review** · up to 1 round · reviewer: ${DEFAULT_MODEL} (claude)`)
    expect(runHeader(review, { directSubagent: true }, 3)).toBe('⚔️ **Subagent Review** · owner-run, no rounds\n- `+subagent`: the owner reviews with fresh subagents; no critic')
  })

  test('the opening is round 0: the owner up while it writes or revises, no half while the operator checks; the critic starts round 1', async () => {
    h = await opened()
    await h.advance('owner', SUBMISSION)
    await takeOperatorAnswer(h.run.threadId, 'also check the timeout handling')
    await h.advance('owner', SUBMISSION)
    await takeOperatorAnswer(h.run.threadId, 'approve')
    // The record keeps plain text: the time in UTC, no platform markup.
    expect(h.run.statusHistory.slice(0, 5).map(l => l.replace(/\d\d:\d\d UTC$/, '<HH:MM> UTC'))).toEqual([
      `> **⚔️ REVIEW ⁰▼₃** — ${owner()} is writing the reviewer's prompt...`,
      '> **⚔️ REVIEW ⁰₃** — your turn · `approve` · reply to change it · `cancel` · starts on its own at <HH:MM> UTC',
      `> **⚔️ REVIEW ⁰▼₃** — ${owner()} is revising the prompt with your note...`,
      '> **⚔️ REVIEW ⁰₃** — your turn · `approve` · reply to change it · `cancel` · starts on its own at <HH:MM> UTC',
      expect.stringMatching(/^> \*\*⚔️ REVIEW ¹▲₃\*\* — .* \(The Critic\) is working\.\.\.$/),
    ])
    // Round counting is untouched: the critic's first round is round 1.
    expect(h.round).toBe(1)
  })

  test("the thread's badge reads round 0 with no half through the prelude (renames are rate-limited), and round 1 once the critic starts", async () => {
    const badges: Array<string | undefined> = []
    // The harness's thread is not a platform thread and not indexed: let the repaint through to the gateway.
    const isThread = spyOn(gateway, 'isThreadId').mockReturnValue(true)
    const owns = spyOn(registry, 'getByThread').mockImplementation(t => [...registry.values()].find(i => i.threadId === t && i.sessionType === 'thread_owner')?.sessionId)
    const had = gateway.updateSessionVisual
    ;(gateway as any).updateSessionVisual = async (_t: string, o: { badge?: string }) => { badges.push(o.badge) }
    try {
      h = await opened()
      expect(badges[0]).toBe('⚔️⁰₃')
      await h.advance('owner', SUBMISSION)
      await takeOperatorAnswer(h.run.threadId, 'approve')
      expect(badges.filter(b => b?.startsWith('⚔️'))).toEqual(['⚔️⁰₃', '⚔️¹▲₃'])
    } finally {
      ;(gateway as any).updateSessionVisual = had
      isThread.mockRestore()
      owns.mockRestore()
    }
  })

  test('a revised post quotes only the notes since the last one, and its file is versioned', async () => {
    h = await opened()
    await h.advance('owner', SUBMISSION)
    expect(h.attachedFiles.map(f => f.name)).toEqual([REVIEWER_PROMPT_FILE])
    await takeOperatorAnswer(h.run.threadId, 'also check the timeout handling')
    const instructions = h.actorNotifications('owner').at(-1)!
    expect(instructions).toBe(ownerPromptsRevision('also check the timeout handling', 2))
    expect(instructions).toContain('*(new)*')
    expect(instructions).toContain('📎 **The prompt I propose sending the reviewer, v2** *(attached)*')
    expect(instructions).toContain('`reviewer-prompt-v2.md`')
    // A word added while the owner revises is a note this version answers too.
    await takeOperatorAnswer(h.run.threadId, 'and keep it short')
    await h.advance('owner', SUBMISSION)
    const v2 = h.threadMessages.at(-2)!
    expect(v2.text).toBe(`📝 **Your notes**\n> also check the timeout handling\n>\n> and keep it short\n\n${POST}`)
    expect(h.attachedFiles.map(f => f.name)).toEqual([REVIEWER_PROMPT_FILE, 'reviewer-prompt-v2.md'])

    // The next revision quotes only its own note.
    await takeOperatorAnswer(h.run.threadId, 'drop the lexer line')
    await h.advance('owner', SUBMISSION)
    expect(h.threadMessages.at(-2)!.text).toBe(`${formatOperatorNotes(['drop the lexer line'])}\n\n${POST}`)
    expect(h.attachedFiles.at(-1)!.name).toBe('reviewer-prompt-v3.md')
  })

  test('with +subagent the owner is up (▼) and an owner-run has no rounds to count', async () => {
    h = await opened({ directSubagent: true })
    expect(h.run.statusHistory[0]).toBe(`> **⚔️ REVIEW ⁰▼** — ${owner()} is writing the reviewer's prompt...`)
    await h.advance('owner', SUBMISSION)
    await takeOperatorAnswer(h.run.threadId, 'approve')
    expect(h.phase).toBe('subagent_review')
    expect(review.phases.subagent_review.half).toBe('bottom')
    expect(h.run.statusHistory.at(-1)).toBe(`> **⚔️ REVIEW** — ${owner()} is working...`)
  })

  test('a file name is versioned before its extension, or at its end when it has none', () => {
    expect(versionedFileName('reviewer-prompt.md', 1)).toBe('reviewer-prompt.md')
    expect(versionedFileName('reviewer-prompt.md', 2)).toBe('reviewer-prompt-v2.md')
    expect(versionedFileName('prompt', 3)).toBe('prompt-v3')
  })

  test('a long note is cut so the owner always has room, and is not quoted again on v3', async () => {
    h = await opened()
    await h.advance('owner', SUBMISSION)
    const long = 'y'.repeat(gateway.maxMessageLength)
    await takeOperatorAnswer(h.run.threadId, long)
    expect((await h.advance('owner', SUBMISSION)).ok).toBe(true)
    const v2 = h.threadMessages.find(m => m.text.startsWith('📝'))!.text
    expect(v2.length).toBeLessThanOrEqual(gateway.maxMessageLength)
    expect(v2).toContain('…\n\n🧭')
    expect(v2.startsWith(formatOperatorNotes([long], Math.floor(gateway.maxMessageLength / 3)))).toBe(true)

    // The next note is quoted on v3 alone.
    await takeOperatorAnswer(h.run.threadId, 'one more')
    expect(h.phase).toBe('owner_prompts')
    expect((await h.advance('owner', SUBMISSION)).ok).toBe(true)
    expect(h.threadMessages.filter(m => m.text.startsWith('📝')).at(-1)!.text).toBe(`${formatOperatorNotes(['one more'])}\n\n${POST}`)
  })

  test('a post that would not fit one message is refused, and the owner is told the limit', async () => {
    h = await opened()
    const long = `${POST}\n${'x'.repeat(gateway.maxMessageLength)}`
    const r = await h.advance('owner', `${long}\n--- ${REVIEWER_PROMPT_FILE} ---\n${FILE}`)
    expect(r.ok).toBe(false)
    expect((r as { reason: string }).reason).toContain(`too long for one message (${gateway.maxMessageLength} characters as sent)`)
    expect((r as { reason: string }).reason).toMatch(/Cut it to about \d+ characters/)
    expect(h.phase).toBe('owner_prompts')
    expect(h.threadMessages.some(m => m.text.startsWith('🧭'))).toBe(false)
    // At the limit it goes.
    const fits = `${POST}\n${'x'.repeat(gateway.maxMessageLength - POST.length - 1)}`
    expect((await h.advance('owner', `${fits}\n--- ${REVIEWER_PROMPT_FILE} ---\n${FILE}`)).ok).toBe(true)
  })
})

describe('preludes and operator waits: registration', () => {
  const base = {
    emoji: 'x', display: 'X', roles: { a: 'A', o: 'O' }, owner: 'o' as const, initialPhase: 'work' as const, cancelPhase: 'cancelled' as const,
    windows: { hold: '5m' },
  }
  const work = { actor: 'a', on: { done: 'end', cancel: 'cancelled' }, advanceEvent: 'done' }
  const end = { actor: 'o', on: {} }
  const cancelled = { actor: 'o', on: {} }
  const hold = { prelude: true, awaitsOperator: true, on: { lapsed: 'work', approved: 'work', revision_requested: 'write', cancel: 'cancelled' } }

  test('a prelude that leaves for anywhere but initialPhase or cancel is refused', () => {
    expect(() => protocol('bad', { ...base, preludes: { p: 'write' }, phases: {
      work, end, cancelled, hold,
      write: { actor: 'o', prelude: true, on: { posted: 'end', cancel: 'cancelled' }, advanceEvent: 'posted' },
    } })).toThrow(/leaves the prelude/)
  })

  test('a prelude acted by anyone but the owner is refused', () => {
    expect(() => protocol('bad', { ...base, preludes: { p: 'write' }, phases: {
      work, end, cancelled, hold,
      write: { actor: 'a', prelude: true, on: { posted: 'hold', cancel: 'cancelled' }, advanceEvent: 'posted' },
    } })).toThrow(/not the owner/)
  })

  test('a phase awaiting the operator has no actor', () => {
    expect(() => protocol('bad', { ...base, preludes: { p: 'write' }, phases: {
      work, end, cancelled,
      hold: { ...hold, actor: 'o' },
      write: { actor: 'o', prelude: true, on: { posted: 'hold', cancel: 'cancelled' }, advanceEvent: 'posted' },
    } })).toThrow(/has no actor/)
  })

  test('a phase awaiting the operator must answer exactly lapsed, approved, revision_requested and cancel', () => {
    expect(() => protocol('bad', { ...base, preludes: { p: 'write' }, phases: {
      work, end, cancelled,
      hold: { prelude: true, awaitsOperator: true, on: { lapsed: 'work', cancel: 'cancelled' } },
      write: { actor: 'o', prelude: true, on: { posted: 'hold', cancel: 'cancelled' }, advanceEvent: 'posted' },
    } })).toThrow(/must answer exactly/)
  })

  test('a phase awaiting the operator has no half: nobody is up', () => {
    expect(() => protocol('bad', { ...base, preludes: { p: 'write' }, phases: {
      work, end, cancelled,
      hold: { ...hold, half: 'top' as const },
      write: { actor: 'o', prelude: true, on: { posted: 'hold', cancel: 'cancelled' }, advanceEvent: 'posted' },
    } })).toThrow(/has no half/)
  })

  test('a prelude param must name a phase marked prelude', () => {
    expect(() => protocol('bad', { ...base, preludes: { p: 'work' }, phases: { work, end, cancelled, hold,
      write: { actor: 'o', prelude: true, on: { posted: 'hold', cancel: 'cancelled' }, advanceEvent: 'posted' } } }))
      .toThrow(/not a phase marked prelude/)
  })

  test('an attachment must be a plain file name', () => {
    const phases = (attachment: string) => ({ work, end, cancelled, hold,
      write: { actor: 'o', prelude: true, attachment, on: { posted: 'hold', cancel: 'cancelled' }, advanceEvent: 'posted' } })
    expect(() => protocol('bad', { ...base, preludes: { p: 'write' }, phases: phases('../x.md') })).toThrow(/not a plain file name/)
    expect(() => protocol('ok', { ...base, preludes: { p: 'write' }, phases: phases('reviewer-prompt.md') })).not.toThrow()
    expect(review.phases.owner_prompts.attachment).toBe(REVIEWER_PROMPT_FILE)
  })

  test('the review protocol declares its prelude', () => {
    expect(review.initialPhase).toBe('critic_turn')
    expect(review.preludeFor({ ownerPrompted: true })).toBe('owner_prompts')
    expect(review.preludeFor({})).toBeUndefined()
    expect(review.isPrelude('operator_checks')).toBe(true)
    expect(review.isPrelude('critic_turn')).toBe(false)
  })
})

describe('splitAttachment', () => {
  test('splits at the marker line and ends the file with a newline', () => {
    expect(splitAttachment('post\n--- a.md ---\nfile\n', 'a.md')).toEqual({ post: 'post', attachment: 'file\n' })
    expect(splitAttachment('post\n---  a.md  ---  \n\nfile', 'a.md')).toEqual({ post: 'post', attachment: 'file\n' })
  })
  test('no marker, an empty file, or a marker only inside a line is no split', () => {
    expect(splitAttachment('post only', 'a.md')).toBeUndefined()
    expect(splitAttachment('post\n--- a.md ---\n  ', 'a.md')).toBeUndefined()
    expect(splitAttachment('post --- a.md --- file', 'a.md')).toBeUndefined()
    expect(splitAttachment('post\n--- aXmd ---\nfile', 'a.md')).toBeUndefined()
  })
})
