// EngineAdapter.recoveryPlan (S8): pure, spawns nothing. Ported from
// fork-strategy.test.ts (canNativeFork); the cross-engine half now lives in
// handleForkIntercept (thread-recovery.test.ts "cross-engine: continuation…").

import { describe, expect, test, afterEach } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { ClaudeEngine } from '../../engines/claude-engine.js'
import { codexStateDir, codexStateFile } from '../../engines/codex-session.js'
import { fakeCodexAdapter } from './test-harness.js'

const claude = new ClaudeEngine({} as any)
const codex = fakeCodexAdapter()
const stateIds: string[] = []
afterEach(() => { while (stateIds.length) rmSync(codexStateFile(stateIds.pop()!), { force: true }) })

describe('native fork (ported from canNativeFork)', () => {
  test('only Claude forks natively; Codex has forkable: false', () => {
    expect(codex.recoveryPlan({ tmuxName: 'p', codexThreadId: 'thr_parent' }).fork).toBeNull()
    expect(claude.recoveryPlan({ tmuxName: 'p', claudeSessionId: 'claude-parent' }).fork).not.toBeNull()
  })

  test('the other engine\'s id is not native history', () => {
    expect(codex.recoveryPlan({ tmuxName: 'p', claudeSessionId: 'claude-parent' }).fork).toBeNull()
    expect(claude.recoveryPlan({ tmuxName: 'p', codexThreadId: 'thr_parent' }).fork).toBeNull()
  })
})

describe('recoveryPlan', () => {
  test('Claude: resume awaits the bridge; fork from the session id', () => {
    expect(claude.recoveryPlan({ tmuxName: 'dead', claudeSessionId: 'C' })).toEqual({
      generic: true,
      resume: { kind: 'await-bridge', resumeFrom: 'C' },
      fork: { claudeSessionId: 'C', parentName: 'dead' },
    })
  })

  test('Codex: post-switch session with hook state resumes by sessionId (matching agy/omp)', () => {
    const sid = 'rp-codex-hook-1'
    stateIds.push(sid)
    mkdirSync(codexStateDir(), { recursive: true, mode: 0o700 })
    writeFileSync(codexStateFile(sid), JSON.stringify({ threadId: 'T-hook', transcriptPath: '/tmp/r.jsonl', live: 'idle' }))
    expect(codex.recoveryPlan({ tmuxName: 'dead', sessionId: sid, codexThreadId: 'T-old', codexHomeName: 'home' })).toEqual({
      generic: true,
      resume: { kind: 'at-launch', resumeSession: { fromSessionId: sid } },
      fork: null,
    })
  })

  test('Codex: pre-switch record without hook state resumes at launch in the original home, no fork', () => {
    expect(codex.recoveryPlan({ tmuxName: 'dead', codexThreadId: 'T', codexHomeName: 'home' })).toEqual({
      generic: true,
      resume: { kind: 'at-launch', resumeCodex: { threadId: 'T', homeName: 'home' } },
      fork: null,
    })
  })

  test('Codex home defaults to the tmux name', () => {
    const p = codex.recoveryPlan({ tmuxName: 'dead', codexThreadId: 'T' })
    expect(p.resume).toEqual({ kind: 'at-launch', resumeCodex: { threadId: 'T', homeName: 'dead' } })
    expect(p.fork).toBeNull()
  })

  test('no native id → nothing to resume or fork', () => {
    expect(claude.recoveryPlan({ tmuxName: 'dead' })).toEqual({ generic: true, resume: null, fork: null })
    expect(codex.recoveryPlan({ tmuxName: 'dead' })).toEqual({ generic: true, resume: null, fork: null })
  })

  // PINNED R9 (PR-IDENT): Codex ignores a stray Claude id, as thread.ts did before S8.
  test('PINNED R9: Codex record with only a claudeSessionId → no plan', () => {
    expect(codex.recoveryPlan({ tmuxName: 'dead', claudeSessionId: 'C' })).toEqual({ generic: true, resume: null, fork: null })
  })
})
