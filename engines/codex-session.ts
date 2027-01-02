// engines/codex-session.ts
//
// What codex's own files say about a hydra session. Mirrors engines/agy-session.ts: codex-hook.ts writes
// <state>/codex-sessions/<session id>.json (thread id, rollout path, working or idle, model); the rollout JSONL
// owns turn completion, timestamps, answers, and token counts (codex-rollout.ts). Escape ends a turn with no Stop
// hook, so codexState() checks the rollout tail for a closed boundary (turn_aborted / task_complete) newer than the hook.

import { readFileSync, statSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from '../infra/config.js'
import { metered } from '../shared/loop-watch.js'
import { codexLastTurnAtPath, type CodexLastTurn } from './codex-rollout.js'

export const codexStateDir = () => join(STATE_DIR, 'codex-sessions')
export const codexStateFile = (sessionId: string): string => join(codexStateDir(), `${sessionId}.json`)

export type CodexState = {
  threadId: string
  transcriptPath: string
  live: 'working' | 'idle'
  homeName?: string
  model?: string
  /** When the turn ended, ms: only on 'idle'. */
  endedAt?: number
}

function readHookFile(sessionId: string): { said: CodexState; saidAt: number } | null {
  try {
    const file = codexStateFile(sessionId)
    return metered('codex state file', () => ({
      said: JSON.parse(readFileSync(file, 'utf8')) as CodexState,
      saidAt: statSync(file).mtimeMs,
    }))
  } catch { return null }
}

/** Hook file only (no rollout read): for threadId, homeName, transcriptPath, and readiness checks. */
export function codexHookState(sessionId: string): CodexState | null {
  return readHookFile(sessionId)?.said ?? null
}

function resolveSnapshot(sessionId: string): { state: CodexState; last: CodexLastTurn | null } | null {
  const hook = readHookFile(sessionId)
  if (!hook) return null
  const { said, saidAt } = hook
  const last = codexLastTurnAtPath(said.transcriptPath)
  if (said.live === 'idle') {
    const endedAt = last?.boundary === 'closed' && last.at != null ? last.at : saidAt
    return { state: { ...said, endedAt }, last }
  }
  if (last?.boundary === 'closed' && last.at != null && last.at > saidAt) {
    return { state: { ...said, live: 'idle', endedAt: last.at }, last }
  }
  return { state: said, last }
}

/** The hook's record for a session, read as idle once Escape/turn_aborted or task_complete closes the turn after the last hook. Null before codex's first event. */
export function codexState(sessionId: string): CodexState | null {
  return resolveSnapshot(sessionId)?.state ?? null
}

/**
 * Single read of hook state + rollout tail for `turn()`: over when codex is idle and the rollout ends in a closed
 * boundary (task_complete / turn_aborted) at or after `sinceMs`.
 */
export function codexTurn(sessionId: string, sinceMs: number): { state: CodexState | null; complete: boolean; text: string | null } {
  const snap = resolveSnapshot(sessionId)
  if (!snap) return { state: null, complete: false, text: null }
  const { state, last } = snap
  if (state.live !== 'idle' || last?.boundary !== 'closed' || last.at == null || last.at < sinceMs) {
    return { state, complete: false, text: null }
  }
  if (sinceMs > 0) {
    const full = codexLastTurnAtPath(state.transcriptPath, { includeStart: true }) ?? last
    const turnBeganAt = Math.max(full.startedAt ?? -Infinity, full.userAt ?? -Infinity)
    if (turnBeganAt < sinceMs) {
      return { state, complete: false, text: null }
    }
  }
  return { state, complete: true, text: last.answer }
}
