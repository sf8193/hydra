import { describe, test, expect, afterEach, beforeEach, spyOn } from 'bun:test'
import { engines } from '../../sessions/engine-instances.js'
import { createStartedHarness, type TestHarness } from './test-harness.js'
import { runHeader } from '../../app/protocol/notify.js'
import { resolveSpawnTarget, DEFAULT_MODEL } from '../../shared/constants.js'
import type { SessionInfo } from '../../sessions/registry.js'
import review from '../../protocols/review.js'
import build from '../../protocols/build.js'
import spike from '../../protocols/spike.js'
import delegatedBuild from '../../protocols/delegated-build.js'
import './arm-gate.js'

// A run's header says which model its spawned session runs on, resolved the way the launch resolves it, so a model the sender
// mistyped (and so never reached the run) shows as the default instead of passing in silence.

const savedModel = process.env.HYDRA_MODEL
beforeEach(() => { delete process.env.HYDRA_MODEL })
afterEach(() => { if (savedModel === undefined) delete process.env.HYDRA_MODEL; else process.env.HYDRA_MODEL = savedModel })

/** A session record shaped as the registry stores one: the launched model is in `sessionMetadata`, not a field of its own. */
const ownerRecord = (model: string) => ({ sessionId: 'o', tmuxName: 'o', engine: 'claude', sessionMetadata: { model } }) as unknown as SessionInfo

describe('runHeader names who runs the spawned session', () => {
  test('review: the default, a named model on another engine, a named Claude model', () => {
    expect(runHeader(review, {}, 20)).toBe(`⚔️ **Adversarial Review** · up to 20 rounds · reviewer: ${DEFAULT_MODEL} (claude)`)
    expect(runHeader(review, { model: 'gemini-4-neon-high', engine: 'agy' }, 20)).toBe('⚔️ **Adversarial Review** · up to 20 rounds · reviewer: gemini-4-neon-high (agy)')
    expect(runHeader(review, { model: 'claude-sonnet-5-5[1m]', engine: 'claude' }, 3)).toBe('⚔️ **Adversarial Review** · up to 3 rounds · reviewer: claude-sonnet-5-5[1m] (claude)')
  })

  test('the default follows HYDRA_MODEL, as the launch does', () => {
    process.env.HYDRA_MODEL = 'claude-opus-5-5[1m]'
    expect(runHeader(review, {}, 3)).toContain('reviewer: claude-opus-5-5[1m] (claude)')
  })

  test('an engine that picks its own model says so', () => {
    expect(runHeader(review, { engine: 'codex' }, 3)).toContain('reviewer: default model (codex)')
  })

  test('the header and the launch resolve one way (resolveSpawnTarget)', () => {
    for (const p of [{}, { engine: 'agy' }, { engine: 'codex' }, { model: 'gemini-4-neon-high' }, { model: 'claude-opus-5-5[1m]', engine: 'claude' }] as const) {
      const t = resolveSpawnTarget((p as any).model, (p as any).engine)
      expect(runHeader(review, p, 3)).toContain(`reviewer: ${t.model ?? 'default model'} (${t.engine})`)
    }
  })

  test('other protocols name the role they spawn', () => {
    expect(runHeader(build, {}, 3)).toBe(`🔨 **Build** · up to 3 rounds · critic: ${DEFAULT_MODEL} (claude)`)
    expect(runHeader(spike, {}, 1)).toContain(`explorer: ${DEFAULT_MODEL} (claude)`)
    expect(runHeader(delegatedBuild, {}, 1)).toContain(`builder: ${DEFAULT_MODEL} (claude)`)
  })

  test('the subagent review says what it runs on when the owner is known, and is silent when not', () => {
    expect(runHeader(review, { directSubagent: true }, 3, ownerRecord('claude-opus-5-5[1m]')))
      .toBe('⚔️ **Subagent Review** · owner-run, no rounds · on claude-opus-5-5[1m] (claude)\n- `+subagent`: the owner reviews with fresh subagents; no critic')
    expect(runHeader(review, { directSubagent: true }, 3)).toBe('⚔️ **Subagent Review** · owner-run, no rounds\n- `+subagent`: the owner reviews with fresh subagents; no critic')
  })
})

describe('the posted header', () => {
  let h: TestHarness
  let aliveSpy: ReturnType<typeof spyOn>
  beforeEach(() => { aliveSpy = spyOn(engines.claude, 'liveness').mockReturnValue('alive') })
  afterEach(() => { aliveSpy.mockRestore(); h?.dispose() })

  test('a started review posts it, with the model the run was given', async () => {
    h = await createStartedHarness(review, { rounds: 20, topic: 'x', params: { model: 'gemini-4-neon-high', engine: 'agy' } })
    expect(h.threadMessages[0].text.split('\n')[0]).toBe('⚔️ **Adversarial Review** · up to 20 rounds · reviewer: gemini-4-neon-high (agy)')
  })

  test('a subagent review posts what the owner runs on, read from its record', async () => {
    h = await createStartedHarness(review, { rounds: 3, topic: 'x', params: { directSubagent: true }, ownerMetadata: { model: 'claude-opus-5-5[1m]' } })
    expect(h.threadMessages[0].text.split('\n')[0]).toBe('⚔️ **Subagent Review** · owner-run, no rounds · on claude-opus-5-5[1m] (claude)')
  })
})
