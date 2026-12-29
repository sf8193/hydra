// engines/agy-session.ts
//
// What agy's own files say about a hydra session. agy-hook.ts writes <state>/agy-sessions/<session id>.json (the conversation, its transcript, working or idle);
// the transcript is agy's JSONL, one step per line, and holds the turn's answer and each model call's token counts:
// (the hook names transcript_full.jsonl: the same steps with each tool's whole output; transcript.jsonl cuts them)
//   {"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","created_at":"2026-11-21T04:55:17Z","content":"..."}
//   {"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","created_at":"...","input_tokens":2358,"cache_read_tokens":7635,"output_tokens":171,"content":"done"}
// A PLANNER_RESPONSE with tool_calls is the model asking for a tool; one with content and no tool_calls is its answer. created_at has whole-second resolution.

import { readFileSync, statSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from '../infra/config.js'
import { unchangedRead } from '../infra/unchanged-read.js'
import { readRange } from '../infra/usage.js'
import type { ChatResponse, StopError } from '../shared/web-api.js'
import { agy, AGY_HELIUM, AGY_HELIUM_BY_KEY } from '../shared/engines/agy.js'
import { errorWords } from '../shared/stop-error.js'
import { metered } from '../shared/loop-watch.js'

export const agyStateDir = () => join(STATE_DIR, 'agy-sessions')
export const agyStateFile = (sessionId: string): string => join(agyStateDir(), `${sessionId}.json`)

export type AgyState = { conversationId: string; transcriptPath: string; live: 'working' | 'idle'; backgroundWork: boolean; /** The Stop hook's `error`, when the turn ended on one. */ error?: string; /** The model agy says it runs (`modelName`). */ model?: string; /** When the turn ended, ms: only on 'idle'. */ endedAt?: number }
type Step = { type?: string; status?: string; created_at?: string; content?: string; tool_calls?: unknown[]; input_tokens?: number; cache_read_tokens?: number; output_tokens?: number }

/** The hook's record for a session, read as idle once Escape has ended the turn; null before agy has sent its first event. */
export function agyState(sessionId: string): AgyState | null {
  try {
    const file = agyStateFile(sessionId)
    const { said, saidAt } = metered('agy state file', () => ({ said: JSON.parse(readFileSync(file, 'utf8')) as AgyState, saidAt: statSync(file).mtimeMs }))
    if (said.live === 'idle') return { ...said, endedAt: saidAt }
    const at = interruptedAt(said.transcriptPath, saidAt)
    return at === undefined ? said : { ...said, live: 'idle', endedAt: at, backgroundWork: taskRunning(tailSteps(said.transcriptPath, 4 * TAIL_BYTES)) }
  } catch { return null }
}

/** The model agy's hook file last reported (`modelName`), without reading the transcript. */
export function agyModel(sessionId: string): string | undefined {
  try { return (JSON.parse(readFileSync(agyStateFile(sessionId), 'utf8')) as AgyState).model } catch { return undefined }
}

/** Escape ends a turn and agy runs no hook for it: only its transcript says so, ending in a CANCELED step written after the last hook. */
function interruptedAt(path: string, saidAt: number): number | undefined {
  // A background task can report after the Escape, so its messages are looked past.
  if (tailSteps(path).findLast(s => s.type !== 'SYSTEM_MESSAGE')?.status !== 'CANCELED') return undefined
  const at = statSync(path).mtimeMs
  return at > saidAt ? at : undefined   // an older one: the model has been called again since, so the turn goes on
}

/**
 * Is a background command or subagent still unannounced? Only a stop says so, and Escape brings none. A SYSTEM_MESSAGE ends one: the command's
 * "finished" or "was canceled" (its "still running" reminders are not one), the subagent's own message, or agy's word that a restart stopped them
 * all. One started further back than the tail is not seen, nor is new work sent to a subagent that has reported.
 */
function taskRunning(steps: Step[]): boolean {
  return steps.some((s, i) => endsOf(s).some(end =>
    !steps.slice(i + 1).some(later => later.type === 'SYSTEM_MESSAGE' && new RegExp(`${end}|background tasks have been stopped due to server restart`).test(later.content ?? ''))))
}

/** For a step that started background work, what the message ending each piece of it says. */
function endsOf({ status, content = '' }: Step): string[] {
  const task = status === 'RUNNING' && /background task with task id: \S*?(task-\d+)/.exec(content)?.[1]
  if (task) return [`/${task}" (finished|was canceled)`]
  if (!/^(?:Created At: [^\n]*\nCompleted At: [^\n]*\n)+Created the following subagents?:/.test(content)) return []
  return [...content.matchAll(/"conversationId":\s*"([\w-]+)"/g)].map(([, id]) => `sender=${id}(?![\\w/-])`)
}

// Only the tail is read (a cut first line, or one agy is still writing, is skipped). The hook names agy's full transcript, where a tool's whole output is a line:
// so a turn's tail can hold more than the 256 KB first read, and the read widens until it holds a user input or the whole file.
const TAIL_BYTES = 256 * 1024
// The widening stops here: turn() runs on the daemon's event loop at every health poll, and a turn whose input is further back than this reads as not over (its silence limit ends it).
const MAX_TAIL_BYTES = 16 * 1024 * 1024

const tailSteps = (path: string, bytes = TAIL_BYTES): Step[] => metered('agy transcript tail', () => {
  let text: string
  try {
    const size = statSync(path).size
    const from = Math.max(0, size - bytes)
    text = readRange(path, from, size - from).toString('utf8')
  } catch { return [] }
  const out: Step[] = []
  for (const line of text.split('\n')) { try { out.push(JSON.parse(line)) } catch { continue } }
  return out
})

/** The steps from the last user input on (or, with no input in the file, all of it). */
function stepsFromLastAsk(path: string): Step[] {
  for (let bytes = TAIL_BYTES; ; bytes = Math.min(bytes * 4, MAX_TAIL_BYTES)) {
    const steps = tailSteps(path, bytes)
    const i = steps.findLastIndex(s => s.type === 'USER_INPUT')
    if (i >= 0) return steps.slice(i)
    let size = 0
    try { size = statSync(path).size } catch { return [] }
    if (bytes >= size || bytes >= MAX_TAIL_BYTES) return steps
  }
}

/** agy's error, from a Stop at `atMs`. Its quota error gives the time left ("Resets in 158h3m14s"), not a date. */
export function agyError(text: string, atMs: number): StopError {
  if (!/quota reached/i.test(text)) return { words: errorWords(text) }
  const [, h = 0, m = 0, s = 0] = /Resets in (?=\d)(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)(?:\.\d+)?s)?/.exec(text) ?? []
  const left = (Number(h) * 3600 + Number(m) * 60 + Number(s)) * 1000
  return { usageOf: 'Antigravity', ...(left > 0 && { resetsAt: new Date(atMs + left).toISOString() }) }
}

/** agy starts another model without a word when it does not know the one asked for; its hooks say which one runs. */
export function agyOtherModel(asked: string | undefined, model: string | undefined): ChatResponse['otherModel'] {
  const id = (name: string) => name === AGY_HELIUM_BY_KEY ? AGY_HELIUM : name
  if (!asked || !model) return undefined
  const running = id(model)
  // Only a model id says which one runs: anything else agy might put there (`auto`) is not compared.
  return running.startsWith(agy.idPrefix!) && running !== id(asked) ? { asked: id(asked), running } : undefined
}

const isAnswer = (s: Step | undefined): s is Step => s?.type === 'PLANNER_RESPONSE' && s.status !== 'CANCELED' && !s.tool_calls?.length && !!s.content?.trim()

/**
 * Is the turn that answers a message delivered at `sinceMs` over, and what did it say? Over: agy has stopped with nothing running, and the
 * transcript ends in an answer that follows a user input from at or after `sinceMs` (so a stop from before the message is never read as its answer).
 */
export function agyTurn(sessionId: string, sinceMs: number): { complete: boolean; text: string | null } {
  const state = agyState(sessionId)
  if (state?.live !== 'idle' || state.backgroundWork) return { complete: false, text: null }
  const steps = stepsFromLastAsk(state.transcriptPath)
  const last = steps.at(-1)
  const asked = steps[0]?.type === 'USER_INPUT' ? steps[0] : undefined
  // created_at is whole seconds: the second the message arrived in counts as at or after it.
  if (!isAnswer(last) || !asked || !(Date.parse(asked.created_at ?? '') >= Math.floor(sinceMs / 1000) * 1000)) return { complete: false, text: null }   // no readable time: not its answer
  return { complete: true, text: last.content! }
}

const lastCall = unchangedRead((path): Step | null => {
  const call = tailSteps(path).findLast(s => s.type === 'PLANNER_RESPONSE')
  return call ? { input_tokens: call.input_tokens, cache_read_tokens: call.cache_read_tokens } : null
})

/** Tokens in context after the last model call: its input plus what came from cache. Null before the first call. */
export function agyContextTokens(sessionId: string): number | null {
  const state = agyState(sessionId)
  if (!state) return null
  let call: Step | null
  try { call = lastCall(state.transcriptPath) } catch { return null }
  return call ? (call.input_tokens ?? 0) + (call.cache_read_tokens ?? 0) : null
}
