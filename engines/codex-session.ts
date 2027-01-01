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
  model?: string
  /** When the turn ended, ms: only on 'idle'. */
  endedAt?: number
}

function resolveSnapshot(sessionId: string): { state: CodexState; last: CodexLastTurn | null } | null {
  let said: CodexState
  let saidAt: number
  try {
    const file = codexStateFile(sessionId)
    ;({ said, saidAt } = metered('codex state file', () => ({
      said: JSON.parse(readFileSync(file, 'utf8')) as CodexState,
      saidAt: statSync(file).mtimeMs,
    })))
  } catch { return null }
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

export function codexSnapshot(sessionId: string): { state: CodexState; last: CodexLastTurn | null } | null {
  return resolveSnapshot(sessionId)
}

/** The hook's record for a session, read as idle once Escape/turn_aborted or task_complete closes the turn after the last hook. Null before codex's first event. */
export function codexState(sessionId: string): CodexState | null {
  return resolveSnapshot(sessionId)?.state ?? null
}

/** The model codex's hook file last reported, without reading the rollout. */
export function codexModel(sessionId: string): string | undefined {
  try { return (JSON.parse(readFileSync(codexStateFile(sessionId), 'utf8')) as CodexState).model } catch { return undefined }
}

/**
 * Is the turn answering a message delivered at `sinceMs` over, and what did it say?
 * Over when codex is idle and the rollout ends in a closed boundary (task_complete / turn_aborted) at or after `sinceMs`.
 */
export function codexTurn(sessionId: string, sinceMs: number): { complete: boolean; text: string | null } {
  const snap = resolveSnapshot(sessionId)
  if (!snap || snap.state.live !== 'idle') return { complete: false, text: null }
  const { last } = snap
  if (last?.boundary !== 'closed' || last.at == null || last.at < sinceMs) return { complete: false, text: null }
  return { complete: true, text: last.answer }
}
