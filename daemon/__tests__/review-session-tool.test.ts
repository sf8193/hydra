import { describe, test, expect, mock } from 'bun:test'
import { engines } from '../../sessions/engine-instances.js'
import { registry } from '../../sessions/registry.js'
import { registerProtocol, _resetForTesting } from '../../sessions/protocol-registry.js'
import './arm-gate.js'

process.stderr.write = (() => true) as any

const started: any[][] = []
const realRunner = await import('../../app/protocol-runner.js')
mock.module('../../app/protocol-runner.js', () => ({ ...realRunner, startProtocolRun: async (...args: any[]) => { started.push(args) } }))
const { executeTool } = await import('../../app/bridge-dispatch.js')

const session = (id: string, tmuxName: string, parentId?: string) => registry.set(id, {
  sessionId: id, topic: 't', threadId: `thread-${id}`, createdAt: Date.now(), lastActive: Date.now(),
  tmuxName, listening: false, engine: 'claude', adapter: engines.claude, sessionType: 'thread_owner' as const,
  ...(parentId ? { parentId, originType: 'spawn' } : {}),
} as any)

describe('review_session', () => {
  // Guards: a session starting a review (up to 20 critic rounds) in a thread that is not its own child's.
  test('a sibling cannot start a review of another session\'s child', async () => {
    session('rv-child', 'rv-child', 'rv-parent')
    session('rv-sibling', 'rv-sibling', 'rv-parent')
    try {
      const result = await executeTool('review_session', { name: 'rv-child' }, 'rv-sibling')
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('cannot review rv-child')
      expect(started).toHaveLength(0)
    } finally {
      registry.delete('rv-child'); registry.delete('rv-sibling')
    }
  })

  // Guards: a caller the registry does not know passed the gate (peek's read rule failed open for an act that costs money).
  test('a caller with no session record is refused', async () => {
    session('rv-orphan-target', 'rv-orphan-target')
    try {
      const result = await executeTool('review_session', { name: 'rv-orphan-target' }, 'no-such-session')
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('cannot review')
    } finally {
      registry.delete('rv-orphan-target')
    }
  })

  // Guards: a protocol participant (e.g. a review's critic) belongs to its protocol, so its spawner may not start a review of it.
  test('a protocol participant is refused', async () => {
    session('rv-p-parent', 'rv-p-parent')
    session('rv-participant', 'rv-participant', 'rv-p-parent')
    registerProtocol('test-protocol', { isParticipant: (id: string) => id === 'rv-participant' } as any)
    try {
      const result = await executeTool('review_session', { name: 'rv-participant' }, 'rv-p-parent')
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('protocol participant')
      expect(started).toHaveLength(0)
    } finally {
      _resetForTesting(); registry.delete('rv-p-parent'); registry.delete('rv-participant')
    }
  })

  // Guards: the parent's request runs the chat command's checks and starts the run with the resolved model, engine and rounds.
  test('the parent starts the run with its request, and an unknown model is refused', async () => {
    session('rv-parent', 'rv-parent')
    session('rv-kid', 'rv-kid', 'rv-parent')
    try {
      const bad = await executeTool('review_session', { name: 'rv-kid', model: 'no-such-model' }, 'rv-parent')
      expect(bad.isError).toBe(true)
      expect(started).toHaveLength(0)

      const ok = await executeTool('review_session', { name: 'rv-kid', rounds: 3, model: 'opus', topic: 'the hedge path' }, 'rv-parent')
      expect(ok.isError).toBeFalsy()
      // A plain review has no check to answer: the reply says nothing of one, and does not claim the parent can never cancel.
      expect(ok.content[0].text).not.toContain('answer')
      expect(ok.content[0].text).toContain('Once the review itself has started you cannot cancel it')
      expect(started).toHaveLength(1)
      const [, threadId, sessionId, params] = started[0]
      expect(threadId).toBe('thread-rv-kid')
      expect(sessionId).toBe('rv-kid')
      expect(params).toMatchObject({ rounds: 3, topic: 'the hedge path', strike: true })
      expect(params.model).toBeString()
      expect(params.engine).toBeString()
    } finally {
      registry.delete('rv-parent'); registry.delete('rv-kid')
    }
  })

  // Guards: a review that names no model is decided once, at its start: HYDRA_REVIEW_MODEL on its own engine, else the spawn default.
  test('a review that names no model runs on HYDRA_REVIEW_MODEL, else on the spawn default', async () => {
    session('rv-m-parent', 'rv-m-parent')
    session('rv-m-kid', 'rv-m-kid', 'rv-m-parent')
    const saved = { spawn: process.env.HYDRA_MODEL, review: process.env.HYDRA_REVIEW_MODEL }
    const restore = (k: 'HYDRA_MODEL' | 'HYDRA_REVIEW_MODEL', v: string | undefined) => { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    try {
      process.env.HYDRA_MODEL = 'neon'
      process.env.HYDRA_REVIEW_MODEL = 'sonnet'
      started.length = 0
      expect((await executeTool('review_session', { name: 'rv-m-kid' }, 'rv-m-parent')).isError).toBeFalsy()
      expect(started.at(-1)![3]).toMatchObject({ model: 'claude-sonnet-5-6[1m]', engine: 'claude' })
      delete process.env.HYDRA_REVIEW_MODEL
      expect((await executeTool('review_session', { name: 'rv-m-kid' }, 'rv-m-parent')).isError).toBeFalsy()
      expect(started.at(-1)![3]).toMatchObject({ engine: 'agy' })
      process.env.HYDRA_REVIEW_MODEL = 'sonnet'
      expect((await executeTool('review_session', { name: 'rv-m-kid', model: 'neon' }, 'rv-m-parent')).isError).toBeFalsy()
      expect(started.at(-1)![3]).toMatchObject({ engine: 'agy' })
    } finally {
      restore('HYDRA_MODEL', saved.spawn); restore('HYDRA_REVIEW_MODEL', saved.review)
      registry.delete('rv-m-parent'); registry.delete('rv-m-kid')
    }
  })

  // Guards: `op!` reaches the run as the one param `+op` sets, with the value the protocol reads; `op` is still true.
  test('`op!` starts the run approved in advance; `op` starts it checked', async () => {
    session('rv-b-parent', 'rv-b-parent')
    session('rv-b-kid', 'rv-b-kid', 'rv-b-parent')
    try {
      for (const [mod, want] of [['op!', 'approved'], ['op', true]] as const) {
        started.length = 0
        await executeTool('review_session', { name: 'rv-b-kid', modifiers: [mod] }, 'rv-b-parent')
        expect(started[0][3].ownerPrompted).toBe(want)
      }
    } finally {
      registry.delete('rv-b-parent'); registry.delete('rv-b-kid')
    }
  })

  // Guards: the starter is recorded when review_session starts the run (and only then): it is the one session that may answer the prelude.
  test('the run records the calling session as its starter; the operator\'s `review` records none', async () => {
    session('rv-s-parent', 'rv-s-parent')
    session('rv-s-kid', 'rv-s-kid', 'rv-s-parent')
    const { startReview } = await import('../../app/review-start.js')
    try {
      started.length = 0
      await executeTool('review_session', { name: 'rv-s-kid', modifiers: ['op'] }, 'rv-s-parent')
      expect(started[0][4]).toBe('rv-s-parent')
      started.length = 0
      expect(await startReview('rv-s-kid', { rounds: 3 })).toBeUndefined()
      expect(started[0][4]).toBeUndefined()
    } finally {
      registry.delete('rv-s-parent'); registry.delete('rv-s-kid')
    }
  })

  // Guards: a session may start a review of itself, and it is no starter: the owner-prompted check stays the operator's.
  test('a session may review itself', async () => {
    session('rv-self', 'rv-self')
    try {
      started.length = 0
      const result = await executeTool('review_session', { name: 'rv-self', modifiers: ['op'] }, 'rv-self')
      expect(result.isError).toBeFalsy()
      expect(started[0][1]).toBe('thread-rv-self')
      expect(started[0][4]).toBeUndefined()
      expect(result.content[0].text).toContain('your own thread')
    } finally {
      registry.delete('rv-self')
    }
  })

  // Guards: a self-reviewer is told of a check only when there is one to leave to the operator (`+op`, not `+op!`).
  test('the self-review note names the operator\'s check only for `+op`', async () => {
    const { selfReviewNote } = await import('../../app/review-start.js')
    expect(selfReviewNote('t', true)).toContain('Only the operator can answer its check')
    expect(selfReviewNote('t', 'approved')).not.toContain('check')
    expect(selfReviewNote('t', undefined)).not.toContain('check')
  })

  // Guards: the self case is for review only; a session killing itself would destroy or end its own thread.
  test('a session may not kill itself', async () => {
    session('rv-self-k', 'rv-self-k')
    try {
      const result = await executeTool('kill_session', { session_id: 'rv-self-k' }, 'rv-self-k')
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('you can only kill sessions you spawned')
    } finally {
      registry.delete('rv-self-k')
    }
  })

  // Guards: a protocol participant (a review's critic) cannot start a review of itself.
  test('a protocol participant may not review itself', async () => {
    session('rv-self-p', 'rv-self-p')
    registerProtocol('test-protocol', { isParticipant: (id: string) => id === 'rv-self-p', getByThread: () => false } as any)
    try {
      started.length = 0
      const result = await executeTool('review_session', { name: 'rv-self-p' }, 'rv-self-p')
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('protocol participant')
      expect(started).toHaveLength(0)
    } finally {
      _resetForTesting(); registry.delete('rv-self-p')
    }
  })
})
