import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { engines } from '../../sessions/engine-instances.js'
import { gateway, STATE_DIR } from '../../infra/config.js'
import { WebGateway } from '../../gateways/web.js'
import { keepCommand } from '../../app/protocol/run-posts.js'
import { keepRunLine } from '../../sessions/protocol-registry.js'
import { liveDeps } from '../../app/web-server.js'
import { runs, sessionToRun, threadToRun } from '../../app/protocol/state.js'
import review from '../../protocols/review.js'
import { createHarness, type TestHarness } from './test-harness.js'
import './arm-gate.js'

let h: TestHarness
let alive: ReturnType<typeof spyOn>
const web = new WebGateway('/unused')
type Saved = { messageIds: string[]; posts: { id: string }[]; stayInThread?: string[] }
const saved: Saved[] = []
const real = { page: (gateway as { page?: unknown }).page, isThreadId: gateway.isThreadId }
beforeEach(() => {
  alive = spyOn(engines.claude, 'liveness').mockReturnValue('alive')
})
afterEach(() => {
  alive.mockRestore()
  h?.dispose()
  Object.assign(gateway, real)
})

/** The harness's run in a web chat, read by the web server's chat and the web gateway's own history reads. */
function onWeb(): string {
  h = createHarness(review, { rounds: 1, strike: true })
  const thread = `web-${crypto.randomUUID()}`, id = crypto.randomUUID()
  // A run file is written for a real id only.
  threadToRun.delete(h.run.threadId)
  runs.delete(h.run.id)
  Object.assign(h.run, { id, threadId: thread })
  runs.set(id, h.run)
  threadToRun.set(thread, id)
  for (const session of h.run.sessionToRole.keys()) sessionToRun.set(session, id)
  web.page.setChatReader(t => liveDeps.chat(t, new Map()))
  // Every post asks for a redraw right after its own save, so the file is read as a restart there would find it.
  saved.length = 0
  const redraw = () => { try { saved.push(JSON.parse(readFileSync(join(STATE_DIR, 'runs', `${h.run.id}.json`), 'utf8'))) } catch {} }
  Object.assign(gateway, { page: { ...web.page, redraw }, isThreadId: (t: string) => web.isThreadId(t), fetchMessages: web.fetchMessages.bind(web), fetchMessagePage: web.fetchMessagePage.bind(web), fetchMessageById: web.fetchMessageById.bind(web) })
  return thread
}
const read = async (thread: string) => (await gateway.fetchMessages(thread, 100)).map(m => m.content.split('\n')[0]!)

describe('a review on web', () => {
  // Guards: a post missing for the builder; a restart right after a post leaving it unknown to the run, so it is never struck; and an end
  // that loses the summary or the command that started it.
  test('the run file holds each post as the run\'s own, and ended from it leaves the command and the summary', async () => {
    const thread = onWeb()
    keepCommand({ id: '1', channelId: thread, content: 'review 1 the retry', createdAt: new Date(h.run.startedAt - 1) } as never)
    await h.advance('critic', 'Fix the retry.\nStructural: 0 · Bounded: 1', 'approve')
    expect(await read(thread)).toContain('Fix the retry.')
    keepRunLine(thread, '2', 'spawned the critic')

    expect(saved.flatMap(f => f.posts.filter(p => !f.messageIds.includes(p.id)))).toEqual([])
    const file = saved.at(-1)!
    Object.assign(h.run, { messageIds: file.messageIds, posts: file.posts, stayInThread: file.stayInThread })

    const closing = h.advance('owner', 'Review Summary: approved.')
    for (let i = 0; i < 600 && !(await read(thread)).some(l => l.includes('transcript saved')); i++) await h.tick(1_000)
    await closing

    const left = await read(thread)
    expect(left.slice(0, 3)).toEqual(['review 1 the retry', 'spawned the critic', 'Review Summary: approved.'])
    expect(left.slice(3).filter(l => !l.includes('transcript saved'))).toEqual([])
    expect(liveDeps.chat(thread, new Map()).struck!.length).toBeGreaterThan(0)
  })
})
