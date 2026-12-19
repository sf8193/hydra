import { describe, test, expect, afterEach, beforeEach, spyOn } from 'bun:test'
import { engines } from '../../sessions/engine-instances.js'
import { registry } from '../../sessions/registry.js'
import { createStartedHarness, type TestHarness } from './test-harness.js'
import { takeOperatorAnswer } from '../../app/protocol-runner.js'
import { executeTool } from '../../app/bridge-dispatch.js'
import { transport } from '../../sessions/bridge-transport.js'
import { repointChildren } from '../../sessions/lineage.js'
import { UNIVERSAL_TOOLS } from '../../shared/tool-definitions.js'
import review, { REVIEWER_PROMPT_FILE } from '../../protocols/review.js'
import './arm-gate.js'

// `review_session` with `+owner-prompted`: the session that started the run answers its prelude in the operator's place.
// Each test names the guard it pins; the PR shows each guard reverted in turn.

process.stderr.write = (() => true) as any

const CHECK_MS = review.windowMs('operator_checks')!
const TOPIC = 'is the retry path in the parser excellent?'
const POST = `🧭 **What I understand you want reviewed**\nThe retry path.\n\n📎 **The prompt I propose sending the reviewer** *(attached)*\ntl;dr: 1 question`
const SUBMISSION = (file = 'Read parser.ts.') => `${POST}\n--- ${REVIEWER_PROMPT_FILE} ---\n${file}`

const PARENT = 'starter-sid'
const STRANGER = 'stranger-sid'

let h: TestHarness
let aliveSpy: ReturnType<typeof spyOn>
beforeEach(() => {
  aliveSpy = spyOn(engines.claude, 'liveness').mockReturnValue('alive')
  for (const [id, name] of [[PARENT, 'starter'], [STRANGER, 'stranger']]) {
    registry.set(id, { sessionId: id, topic: 't', threadId: `thread-${id}`, createdAt: Date.now(), lastActive: Date.now(), tmuxName: name, listening: false, engine: 'claude', adapter: engines.claude, sessionType: 'thread_owner' } as any)
  }
})
afterEach(() => {
  aliveSpy.mockRestore()
  h?.dispose()
  h = undefined as any
  registry.delete(PARENT); registry.delete(STRANGER)
  transport.messageQueues.delete(PARENT); transport.messageQueues.delete('starter-sid-2'); registry.delete('starter-sid-2')
})

/** An owner-prompted run the parent started, its owner's post already up: the run waits on `operator_checks`. */
async function checking(starter: string | null = PARENT): Promise<TestHarness> {
  const run = await createStartedHarness(review, { rounds: 3, topic: TOPIC, params: { ownerPrompted: true }, starter: starter ?? undefined })
  await run.advance('owner', SUBMISSION())
  return run
}
const answer = (name: string, text: string, caller: string) => executeTool('review_session', { name, answer: text }, caller)
const starterNotes = (sid = PARENT) => (transport.messageQueues.get(sid) ?? []).filter((m: any) => m.type === 'notification').map((m: any) => m.content as string)
const posted = () => h.threadMessages.map(m => m.text)

describe('the starter answers the prelude', () => {
  // Done when: a parent starts +owner-prompted, approves the reading, and the review starts before the 5-minute default.
  test('`approve` starts the review at once, long before the window lapses', async () => {
    h = await checking()
    const res = await answer('owner', 'approve', PARENT)
    expect(res.isError).toBeFalsy()
    expect(h.phase).toBe('critic_turn')
    expect(h.spawnOptsSeen).toHaveLength(1)
    expect(CHECK_MS).toBeGreaterThan(60_000)
  })

  // Done when: a parent's prose answer changes the reviewer's prompt.
  test('prose sends the owner back to revise, and the revised prompt is what the critic gets', async () => {
    h = await checking()
    const res = await answer('owner', 'also check the timeout handling', PARENT)
    expect(res.isError).toBeFalsy()
    expect(h.phase).toBe('owner_prompts')
    const revision = h.actorNotifications('owner').at(-1)!
    expect(revision).toContain('> also check the timeout handling')
    expect(revision).toContain('starter')                       // said by the starter…
    expect(revision).not.toContain('The operator replied')      // …never as the operator
    await h.advance('owner', SUBMISSION('Read parser.ts. Also: timeout handling.'))
    expect(h.phase).toBe('operator_checks')
    await h.tick(CHECK_MS + 1_000)
    expect(h.phase).toBe('critic_turn')
    const seed = (h.spawnOptsSeen[0].promptBuilder as (s: string, n: string) => string)('sid', 'critic')
    expect(seed).toContain('Also: timeout handling.')
    // The starter's words are not the operator's own words.
    expect(seed).not.toContain('Reply 1')
  })

  test('`cancel` cancels the run, and no critic is ever spawned', async () => {
    h = await checking()
    const res = await answer('owner', 'Cancel.', PARENT)
    expect(res.isError).toBeFalsy()
    expect(h.isTerminated).toBe(true)
    expect(h.completionEvents[0].outcome).toBe('cancelled')
    expect(h.spawnOptsSeen).toHaveLength(0)
  })

  // Guards: rule 3 (visible). The answer is posted in the child's thread as the starter's.
  test('the answer is posted in the thread as the starter\'s, not the operator\'s', async () => {
    h = await checking()
    await answer('owner', 'also check the timeout handling', PARENT)
    const line = posted().find(t => t.includes('also check the timeout handling'))!
    expect(line).toBeDefined()
    expect(line).toContain('**starter**')
    expect(line).toContain('in the operator\'s place')
    expect(line).not.toContain('Your note')
    expect(h.run.operatorReplies ?? []).toEqual([])
  })

  // Guards: a starter's word while the owner is still writing has nothing to approve.
  test('`approve` while the owner is still writing is refused; `cancel` still cancels', async () => {
    h = await createStartedHarness(review, { rounds: 3, topic: TOPIC, params: { ownerPrompted: true }, starter: PARENT })
    expect(h.phase).toBe('owner_prompts')
    const early = await answer('owner', 'approve', PARENT)
    expect(early.isError).toBe(true)
    expect(early.content[0].text).toContain('nothing to approve')
    expect(h.phase).toBe('owner_prompts')
    // A refused word is not announced as an answer.
    expect(posted().some(t => t.includes('in the operator\'s place'))).toBe(false)
    expect((await answer('owner', 'cancel', PARENT)).isError).toBeFalsy()
    expect(h.isTerminated).toBe(true)
  })
})

describe('only the starter answers', () => {
  // Guards: rule 1, the starter match (run.starterSessionId === caller).
  test('another session\'s answer is refused, and the run goes on to wait for the operator', async () => {
    h = await checking()
    const res = await answer('owner', 'approve', STRANGER)
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('only the session that started')
    expect(h.phase).toBe('operator_checks')
    expect(h.spawnOptsSeen).toHaveLength(0)
  })

  // Guards: an operator-started run records no starter, so no session can answer it.
  test('a run the operator started has no starter: every session is refused', async () => {
    h = await checking(null)
    for (const caller of [PARENT, STRANGER, 'main']) {
      const res = await answer('owner', 'approve', caller)
      expect([caller, res.isError, res.content[0].text]).toEqual([caller, true, expect.any(String)])
    }
    expect(h.phase).toBe('operator_checks')
  })

  // Guards: the call reaches the run through the child's name; a name that is not the run's owner is refused.
  test('naming another session does not reach the run', async () => {
    h = await checking()
    const res = await answer('stranger', 'approve', PARENT)
    expect(res.isError).toBe(true)
    expect(h.phase).toBe('operator_checks')
  })

  // Guards: the run is reached through its owner. A session sharing the thread (a successor, say) is not the run's owner.
  test('a different session in the run\'s thread does not reach the run', async () => {
    h = await checking()
    const ownerThread = h.run.threadId
    registry.set('sharer-sid', { sessionId: 'sharer-sid', topic: 't', threadId: ownerThread, createdAt: Date.now(), lastActive: Date.now(), tmuxName: 'sharer', listening: false, engine: 'claude', adapter: engines.claude, sessionType: 'thread_owner' } as any)
    try {
      const res = await answer('sharer', 'approve', PARENT)
      expect(res.isError).toBe(true)
      expect(h.phase).toBe('operator_checks')
    } finally { registry.delete('sharer-sid') }
  })

  // Guards: the hydra CLI and other callers with no session id are not the starter.
  test('a call with no caller is refused', async () => {
    h = await checking()
    const res = await executeTool('review_session', { name: 'owner', answer: 'approve' })
    expect(res.isError).toBe(true)
    expect(h.phase).toBe('operator_checks')
  })

  // Guards: an answer is not a start: the start parameters with it are refused, nothing runs.
  test('an answer with start parameters is refused', async () => {
    h = await checking()
    const res = await executeTool('review_session', { name: 'owner', answer: 'approve', rounds: 5 }, PARENT)
    expect(res.isError).toBe(true)
    expect(h.phase).toBe('operator_checks')
  })

  // Guards: an empty answer is not `approve`.
  test('a blank answer is refused', async () => {
    h = await checking()
    expect((await answer('owner', '   ', PARENT)).isError).toBe(true)
    expect(h.phase).toBe('operator_checks')
  })
})

describe('only during the prelude', () => {
  // Guards: rule 1, the prelude gate: once the review has started the starter cannot cancel it ("you cannot cancel it from here").
  test('after the review has started, the starter\'s `cancel` is refused', async () => {
    h = await checking()
    await answer('owner', 'approve', PARENT)
    expect(h.phase).toBe('critic_turn')
    const res = await answer('owner', 'cancel', PARENT)
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('already started')
    expect(h.isTerminated).toBe(false)
  })

  test('after the window lapsed, the starter\'s answer is refused', async () => {
    h = await checking()
    await h.tick(CHECK_MS + 1_000)
    expect(h.phase).toBe('critic_turn')
    expect((await answer('owner', 'cancel', PARENT)).isError).toBe(true)
    expect(h.isTerminated).toBe(false)
  })

  test('a finished run has no prelude to answer', async () => {
    h = await checking()
    await answer('owner', 'cancel', PARENT)
    expect((await answer('owner', 'approve', PARENT)).isError).toBe(true)
  })
})

describe('the operator wins', () => {
  // Guards: rule 2. The operator's word is taken by the unchanged path, in whatever state the starter left the run.
  test('an operator `cancel` after the starter\'s revision cancels the run', async () => {
    h = await checking()
    await answer('owner', 'also check the timeout handling', PARENT)
    await h.advance('owner', SUBMISSION('Read parser.ts. Also: timeout handling.'))
    expect(h.phase).toBe('operator_checks')
    expect(await takeOperatorAnswer(h.run.threadId, 'cancel')).toBe('cancelled')
    expect(h.isTerminated).toBe(true)
    expect(h.spawnOptsSeen).toHaveLength(0)
  })

  // Guards: rule 2 in the window after `approve` and before the critic is up.
  test('an operator `cancel` while the starter\'s approval is spawning the critic ends the run and the late critic', async () => {
    h = await checking()
    h.mockResume({ spawnMs: 1_000 })
    const approving = answer('owner', 'approve', PARENT)
    // Past the prelude the operator's `cancel` is the cancel command (the router's, not the prelude answer): it ends the same run.
    const { cancelRun, getRunByThread } = await import('../../app/protocol-runner.js')
    await cancelRun(getRunByThread(h.run.threadId)!, 'cancelled by user')
    await h.tick(1_000)
    await approving
    expect(h.isTerminated).toBe(true)
    expect(h.killedSessions).toHaveLength(1)
  })

  // Guards: the takeover rule. Once the operator has spoken in the prelude, the check is theirs: the starter cannot approve their revision for them.
  test('after the operator has replied, the starter\'s answers are refused', async () => {
    h = await checking()
    expect(await takeOperatorAnswer(h.run.threadId, 'drop the lexer exclusion')).toBe('revision_requested')
    await h.advance('owner', SUBMISSION('Read parser.ts. Lexer included.'))
    expect(h.phase).toBe('operator_checks')
    const res = await answer('owner', 'approve', PARENT)
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('operator')
    expect(h.phase).toBe('operator_checks')
    expect(await takeOperatorAnswer(h.run.threadId, 'approve')).toBe('approved')
  })

  // Guards: a word held for the operator and not yet taken (the instant between an advance returning and the held words running).
  test('a held operator word, taken or not, is ahead of the starter', async () => {
    h = await checking()
    h.run.heldOperatorWords = [{ said: 'cancel' }]
    const res = await answer('owner', 'approve', PARENT)
    expect(res.isError).toBe(true)
    expect(h.phase).toBe('operator_checks')
    h.run.heldOperatorWords = undefined
  })

  // Guards: the transition gate alone: no operator word at all, the owner's post is still being sent.
  test('a starter answer while the owner\'s post is still sending is refused, then taken on retry', async () => {
    h = await createStartedHarness(review, { rounds: 3, topic: TOPIC, params: { ownerPrompted: true }, starter: PARENT })
    const { gateway } = await import('../../infra/config.js')
    const send = gateway.send
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    ;(gateway as any).send = async (c: string, t: string, o?: any) => { if (t === POST) await gate; return send(c, t, o) }
    let refused: string | undefined
    try {
      const advancing = h.advance('owner', SUBMISSION())
      for (let i = 0; i < 20 && h.phase !== 'operator_checks'; i++) await Promise.resolve()
      const res = await answer('owner', 'approve', PARENT)
      refused = res.isError ? res.content[0].text : undefined
      release()
      await advancing
    } finally { (gateway as any).send = send }
    expect(refused).toContain('retry')
    expect(h.phase).toBe('operator_checks')
    expect((await answer('owner', 'approve', PARENT)).isError).toBeFalsy()
    expect(h.phase).toBe('critic_turn')
  })

  // Guards: an operator word still held behind an advance is ahead of the starter's: the starter is asked to retry, not let past it.
  test('a starter answer behind a held operator word is refused until the operator\'s is taken', async () => {
    h = await createStartedHarness(review, { rounds: 3, topic: TOPIC, params: { ownerPrompted: true }, starter: PARENT })
    const { gateway } = await import('../../infra/config.js')
    const send = gateway.send
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    ;(gateway as any).send = async (c: string, t: string, o?: any) => { if (t === POST) await gate; return send(c, t, o) }
    try {
      const advancing = h.advance('owner', SUBMISSION())
      for (let i = 0; i < 20 && h.phase !== 'operator_checks'; i++) await Promise.resolve()
      expect(await takeOperatorAnswer(h.run.threadId, 'cancel')).toBe('noted')
      const res = await answer('owner', 'approve', PARENT)
      expect(res.isError).toBe(true)
      release()
      await advancing
    } finally { (gateway as any).send = send }
    expect(h.isTerminated).toBe(true)
    expect(h.spawnOptsSeen).toHaveLength(0)
  })
})

describe('the tool says who answers', () => {
  test('the description names the starter, the operator, and the answers', () => {
    const tool = UNIVERSAL_TOOLS.find(t => t.name === 'review_session')!
    const d = tool.description
    expect(d).toContain('answer')
    expect(d).toContain('Once the review has started only the operator can cancel it')
    expect(d).not.toContain('Only the operator can cancel it')
    expect(d).toContain('are told when it is ready')
    expect(d).toContain('owner-prompted')
    expect(d).toMatch(/operator.*(wins|overrides)|(wins|overrides).*operator/i)
    expect((tool.inputSchema as any).properties).toHaveProperty('answer')
  })
})

describe('what the reviewer and the owner are told', () => {
  const seed = (i = 0) => (h.spawnOptsSeen[i].promptBuilder as (s: string, n: string) => string)('sid', 'critic')

  // Guards: the topic of a started review is the starter's, and its approval is the starter's: the seed says so, not "the operator".
  test('the critic is told the starter set the topic and approved the prompt', async () => {
    h = await checking()
    await answer('owner', 'approve', PARENT)
    const s = seed()
    expect(s).toContain('The words that set this review')
    expect(s).toContain(`- At the start, from starter, who started this review for the operator: <request>${TOPIC}</request>`)
    expect(s).toContain('approved by starter, who started this review for the operator')
    expect(s).not.toContain('the operator had the chance to correct it')
    expect(s).not.toContain("The operator's own words")
  })

  // Guards: when the operator approved, they are the one who checked it, and a reply of theirs is marked as theirs.
  test('after the operator\'s approval the critic is told they checked it, and their reply is marked theirs', async () => {
    h = await checking()
    await takeOperatorAnswer(h.run.threadId, 'also timeouts')
    await h.advance('owner', SUBMISSION('Read parser.ts. Also: timeouts.'))
    await takeOperatorAnswer(h.run.threadId, 'approve')
    const s = seed()
    expect(s).toContain('the operator had the chance to correct it')
    expect(s).not.toContain('approved by starter')
    expect(s).toContain('- The operator, reply 1: <request>also timeouts</request>')
    expect(s).toContain(`from starter, who started this review for the operator: <request>${TOPIC}</request>`)
  })

  // Guards: a run the operator started keeps the seed it always had.
  test('an operator-started run\'s seed is unchanged', async () => {
    h = await checking(null)
    await takeOperatorAnswer(h.run.threadId, 'approve')
    const s = seed()
    expect(s).toContain("The operator's own words")
    expect(s).toContain(`- At the start: <request>${TOPIC}</request>`)
    expect(s).toContain('the operator had the chance to correct it')
    expect(s).not.toContain('who started this review')
  })

  test('the owner is told whose words the topic is', async () => {
    h = await createStartedHarness(review, { rounds: 3, topic: TOPIC, params: { ownerPrompted: true }, starter: PARENT })
    expect(h.actorNotifications('owner').join('\n')).toContain('The words of starter, who started this review for the operator')
  })
})

describe('the starter is told when its check is ready', () => {
  // Guards: the starter learns the check is open: what is waiting, which answers, when it starts by itself.
  test('the owner\'s post sends the starter a note naming the answers and the window', async () => {
    h = await checking()
    const [note] = starterNotes()
    expect(note).toContain('waiting for your check')
    expect(note).toContain('answer: ...')
    expect(note).toContain('`approve`, `cancel`')
    expect(note).toContain(`${CHECK_MS / 60_000} min`)
    expect(note).toContain(h.run.threadId)
  })

  test('a revised prompt notifies it again', async () => {
    h = await checking()
    await answer('owner', 'also timeouts', PARENT)
    await h.advance('owner', SUBMISSION('Read parser.ts. Also: timeouts.'))
    const notes = starterNotes()
    expect(notes).toHaveLength(2)
    expect(notes[1]).toContain('a revised prompt')
  })

  // Guards: no late request: once the operator has replied the starter is told the check is theirs, not asked for an answer that would be refused.
  test('after the operator replied, the note says so and asks for nothing', async () => {
    h = await checking()
    await takeOperatorAnswer(h.run.threadId, 'also timeouts')
    await h.advance('owner', SUBMISSION('Read parser.ts. Also: timeouts.'))
    const last = starterNotes().at(-1)!
    expect(last).toContain('no longer taken')
    expect(last).not.toContain('answer: ...')
  })

  test('the note says the reading is in the owner\'s thread and the answer goes through review_session', async () => {
    h = await checking()
    const [note] = starterNotes()
    expect(note).toContain("are in owner's thread, not here")
    expect(note).toContain('review_session({ name: "owner", answer: ... })')
  })

  // Guards: a run the operator started has no one to tell.
  test('a run with no starter tells no session', async () => {
    h = await checking(null)
    expect(starterNotes()).toHaveLength(0)
  })
})

describe('a handoff carries the starter forward', () => {
  // Guards: the successor answers in the predecessor's place and the predecessor's id no longer does.
  test('after repointChildren the successor answers and the old id is refused', async () => {
    h = await checking()
    registry.set('starter-sid-2', { ...registry.get(PARENT)!, sessionId: 'starter-sid-2', tmuxName: 'starter2' } as any)
    repointChildren(registry.get(PARENT)!, 'starter-sid-2')
    expect((await answer('owner', 'approve', PARENT)).isError).toBe(true)
    expect((await answer('owner', 'approve', 'starter-sid-2')).isError).toBeFalsy()
    expect(h.phase).toBe('critic_turn')
    // The successor's name, not the predecessor's, is on the post and in the critic's seed.
    expect(posted().some(t => t.includes('**starter2**, who started this review'))).toBe(true)
    expect(posted().some(t => t.includes('**starter**, who started this review'))).toBe(false)
    const seed = (h.spawnOptsSeen[0].promptBuilder as (s: string, n: string) => string)('sid', 'critic')
    expect(seed).toContain('approved by starter2')
    expect(seed).toContain('from starter2, who started')
  })
})

describe('noted answers are capped', () => {
  // Guards: one prose answer per brief version while the owner writes; a loop cannot flood the thread and the owner.
  test('a second note while the owner writes is refused; after its repost another is allowed', async () => {
    h = await checking()
    await answer('owner', 'also timeouts', PARENT)          // revision: the owner is writing v2
    expect((await answer('owner', 'and retries', PARENT)).isError).toBeFalsy()   // the first note of this write
    const again = await answer('owner', 'and backoff', PARENT)
    expect(again.isError).toBe(true)
    expect(again.content[0].text).toContain('already sent')
    expect(h.actorNotifications('owner').filter(n => n.includes('added, while you write'))).toHaveLength(1)
    await h.advance('owner', SUBMISSION('Read parser.ts. Also: timeouts, retries.'))
    expect(h.phase).toBe('operator_checks')
    // The next write is a new version of the brief: one note again.
    await answer('owner', 'and drop the lexer line', PARENT)
    expect((await answer('owner', 'one more thing', PARENT)).isError).toBeFalsy()
  })

  test('`cancel` is never capped', async () => {
    h = await checking()
    await answer('owner', 'also timeouts', PARENT)
    await answer('owner', 'and retries', PARENT)
    expect((await answer('owner', 'cancel', PARENT)).isError).toBeFalsy()
    expect(h.isTerminated).toBe(true)
  })
})
