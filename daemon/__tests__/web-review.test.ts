import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { engines } from '../../sessions/engine-instances.js'
import { gateway } from '../../infra/config.js'
import { snapshotRun } from '../../app/protocol/persist.js'
import { runPosts } from '../../app/protocol/run-posts.js'
import { withRunPosts } from '../../app/web-chat.js'
import review from '../../protocols/review.js'
import { createHarness, type TestHarness } from './test-harness.js'
import './arm-gate.js'

let h: TestHarness
let alive: ReturnType<typeof spyOn>
const page = (gateway as { page?: unknown }).page
beforeEach(() => {
  alive = spyOn(engines.claude, 'liveness').mockReturnValue('alive')
  Object.assign(gateway, { page: {} })
})
afterEach(() => {
  alive.mockRestore()
  h?.dispose()
  Object.assign(gateway, { page })
})

const chat = () => withRunPosts({ messages: [], notices: [], activity: [] }, runPosts(h.run.threadId))
const said = () => chat().messages.map(m => [m.from.who === 'other' ? m.from.name : m.from.who, m.text.split('\n')[0]])

describe('a review on web', () => {
  // Guards: the critic's post missing for the builder, or for a daemon that restarts mid-run; and an end that loses the summary or keeps the rounds.
  test('the run holds its posts, and its end leaves the summary and strikes the rounds', async () => {
    h = createHarness(review, { rounds: 1, strike: true })
    await h.advance('critic', 'Fix the retry.\nStructural: 0 · Bounded: 1', 'approve')
    expect(said()).toEqual([['critic', 'Fix the retry.']])
    expect(snapshotRun(h.run).posts!.map(p => p.text.split('\n')[0])).toContain('Fix the retry.')
    const critic = chat().messages[0]!.id

    const closing = h.advance('owner', 'Review Summary: approved.')
    for (let i = 0; i < 600 && !chat().notices.some(n => n.text.includes('transcript saved')); i++) await h.tick(1_000)
    await closing

    expect(said()).toEqual([['session', 'Review Summary: approved.']])
    expect(runPosts(h.run.threadId).struck.has(critic)).toBe(true)
  })
})
