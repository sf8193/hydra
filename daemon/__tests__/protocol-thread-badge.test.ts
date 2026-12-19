import { describe, test, expect, afterEach, beforeEach, spyOn } from 'bun:test'
import { engines } from '../../sessions/engine-instances.js'
import { createStartedHarness, type TestHarness } from './test-harness.js'
import { gateway } from '../../infra/config.js'
import { registry } from '../../sessions/registry.js'
import { refreshSessionVisual } from '../../sessions/anchor-state.js'
import { isTerminal } from '../../app/protocol/state.js'
import review from '../../protocols/review.js'
import './arm-gate.js'

// #1035: the thread name's badge is read from the live run at every repaint (a reconnect, the router's repaint, a state change),
// not only passed in at the run's outer steps.

let h: TestHarness
let aliveSpy: ReturnType<typeof spyOn>
let isThread: ReturnType<typeof spyOn>
let owns: ReturnType<typeof spyOn>
const had = gateway.updateSessionVisual
const painted: Array<string | undefined> = []

beforeEach(() => {
  aliveSpy = spyOn(engines.claude, 'liveness').mockReturnValue('alive')
  // The harness's thread is not a platform thread and not indexed: let the repaint through to the gateway.
  isThread = spyOn(gateway, 'isThreadId').mockReturnValue(true)
  owns = spyOn(registry, 'getByThread').mockImplementation(t => [...registry.values()].find(i => i.threadId === t && i.sessionType === 'thread_owner')?.sessionId)
  painted.length = 0
  ;(gateway as any).updateSessionVisual = async (_t: string, o: { badge?: string }) => { painted.push(o.badge) }
})
afterEach(() => {
  ;(gateway as any).updateSessionVisual = had
  aliveSpy.mockRestore(); isThread.mockRestore(); owns.mockRestore()
  h?.dispose()
  h = undefined as any
})

/** A bare repaint, as a reconnect or the router's does: it names no badge. */
const repaint = (): string | undefined => {
  painted.length = 0
  refreshSessionVisual(h.run.threadId)
  return painted.at(-1)
}

describe('the thread name keeps the protocol badge', () => {
  test('a repaint mid-run keeps the badge, and it follows the round and the half', async () => {
    h = await createStartedHarness(review, { rounds: 3, topic: 'x' })
    expect(repaint()).toBe('⚔️¹▲₃')
    await h.advance('critic', 'Critique.\nStructural: 1 · Bounded: 0', 'request_changes')
    expect(repaint()).toBe('⚔️¹▼₃')
    await h.advance('owner', 'Fixed.')
    expect(repaint()).toBe('⚔️²▲₃')
  })

  test('after the run ends a repaint carries no badge', async () => {
    h = await createStartedHarness(review, { rounds: 3, topic: 'x' })
    expect(repaint()).toBe('⚔️¹▲₃')
    await h.cancel('test')
    expect(repaint()).toBeUndefined()
  })

  test('a run that has ended but is not yet cleaned up carries no badge', async () => {
    h = await createStartedHarness(review, { rounds: 3, topic: 'x' })
    expect(repaint()).toBe('⚔️¹▲₃')
    h.run.phase = review.cancelPhase!
    expect(isTerminal(h.run)).toBe(true)
    expect(repaint()).toBeUndefined()
  })

  test('a thread with no run has no badge', async () => {
    h = await createStartedHarness(review, { rounds: 3, topic: 'x' })
    painted.length = 0
    refreshSessionVisual('some-other-thread')
    expect(painted).toEqual([])
  })
})
