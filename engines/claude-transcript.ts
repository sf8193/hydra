// engines/claude-transcript.ts
//
// A Claude turn's answer is its transcript: Claude has no push signal for turn
// end, so the reply guard reads the JSONL back.

import type { ConversationForensics } from './conversation-forensics.js'
import type { TurnOutcome } from './engine-adapter.js'
import { liveStateOf, type ClaudeLiveStatus } from './claude-status.js'
import type { LiveState, LoginFailedTurn } from './engine-adapter.js'

// The two transcript sources a turn outcome reads — injected so tests can fake them.
export type TranscriptSources = {
  transcriptPathFor: (claudeSessionId: string) => string | undefined
  readConversationForensics: (transcriptPath: string) => ConversationForensics | null
  // Optional so a test that fakes only the transcript needs no live status.
  readClaudeStatus?: (tmuxName: string) => ClaudeLiveStatus | null
}

// The last assistant text in a transcript's forensics, if complete and given after sinceMs.
function answerFrom(forensics: ConversationForensics | null, sinceMs: number): string | null {
  if (
    forensics?.lastAssistantFullText &&
    forensics.lastAssistantTurnComplete &&
    !forensics.lastToolPending &&
    (!forensics.lastAssistantTs || new Date(forensics.lastAssistantTs).getTime() >= sinceMs)
  ) {
    return forensics.lastAssistantFullText
  }
  return null
}

export function transcriptAnswer(claudeSessionId: string, sinceMs: number, src: TranscriptSources): string | null {
  const transcriptPath = src.transcriptPathFor(claudeSessionId)
  return answerFrom(transcriptPath ? src.readConversationForensics(transcriptPath) : null, sinceMs)
}

type TurnInfo = { sessionId: string; claudeSessionId?: string; tmuxName?: string }

// A completed answer ends the turn that consumed this message only if a consume is in view
// (none means the log format drifted, or the enqueue was cut from the tail: unknown,
// not "nothing queued"), nothing is still queued, and the answer post-dates it.
function settledAfterConsume(f: ConversationForensics): boolean {
  if (f.queueBacklog > 0 || !f.lastConsumeTs || !f.lastAssistantTs) return false
  return new Date(f.lastAssistantTs).getTime() > new Date(f.lastConsumeTs).getTime()
}

// The answer is the transcript, and so is turn end: a completed (non-tool_use) answer after the
// consume of this message. Status is not consulted (background shells hold it at `shell` long after
// the turn ends). The transcript id comes from the status file when present (it follows /clear);
// the registry's is the fallback.
// One snapshot per outcome, taken on first use: `live`, confirmedComplete and answer() describe
// the same status and transcript, and the poller builds an outcome every tick just for
// activityAt, so nothing is read before it is asked (the transcript only when its answer is).
export function claudeTurnOutcome(info: TurnInfo, sinceMs: number, src: TranscriptSources): TurnOutcome & { readonly live: LiveState | null; readonly backgroundWork: boolean; readonly liveSince: number | undefined } {
  let status: { sessionId: string | undefined; status: string | undefined; statusUpdatedAt: number | undefined } | undefined
  let forensics: ConversationForensics | null | undefined
  const st = () => status ??= (() => {
    const s = info.tmuxName ? src.readClaudeStatus?.(info.tmuxName) ?? null : null
    return { sessionId: s?.sessionId ?? info.claudeSessionId, status: s?.status, statusUpdatedAt: s?.statusUpdatedAt }
  })()
  const f = () => {
    if (forensics === undefined) {
      const id = st().sessionId
      const path = id ? src.transcriptPathFor(id) : undefined
      forensics = path ? src.readConversationForensics(path) : null
    }
    return forensics
  }
  return {
    get live() { const s = st().status; return s ? liveStateOf(s) : null },
    get backgroundWork() { return st().status === 'shell' },
    get liveSince() { return st().statusUpdatedAt },
    get confirmedComplete() {
      return !!f() && answerFrom(f(), sinceMs) !== null && settledAfterConsume(f()!)
    },
    answer: () => answerFrom(f(), sinceMs),
  }
}

// ---------------------------------------------------------------------------
// A turn that failed on login
// ---------------------------------------------------------------------------

export type { LoginFailedTurn }

type QueuedCommandAttachment = {
  type?: string; commandMode?: string; isMeta?: boolean; origin?: { kind?: string }
}

type Entry = {
  type?: string; isSidechain?: boolean; uuid?: string; timestamp?: string
  isApiErrorMessage?: boolean; error?: string
  wakeupSource?: string; turnCompanion?: boolean; isCompactSummary?: boolean
  attachment?: QueuedCommandAttachment
  message?: { content?: unknown }
}

const blocks = (e: Entry): Array<{ type?: string; text?: unknown }> =>
  Array.isArray(e.message?.content) ? e.message!.content as Array<{ type?: string; text?: unknown }> : []

// A prompt: a user entry that is not a tool result (a channel message, a typed line, a scheduled prompt).
function promptText(e: Entry): string | null {
  if (e.type !== 'user') return null
  const c = e.message?.content
  if (typeof c === 'string') return c
  const bs = blocks(e)
  if (!bs.length || bs.some(b => b.type === 'tool_result')) return null
  return bs.map(b => typeof b.text === 'string' ? b.text : '').join('\n')
}

// Claude writes the failure as a synthetic assistant entry: isApiErrorMessage, error "authentication_failed"
// (its text is the screen's "Login reached its time limit · Please run /login").
const isLoginFailure = (e: Entry) => e.type === 'assistant' && e.isApiErrorMessage === true && e.error === 'authentication_failed'

/**
 * From a transcript's lines, oldest first: the login failure that the session's last assistant entry is, or null when it
 * is anything else. A prompt after the failure does not clear it: until something answers, the session has not moved
 * on (a new prompt under an expired login fails the same way).
 */
export function loginFailedTurn(lines: readonly string[]): LoginFailedTurn | null {
  return scanLoginFailure(lines).turn
}

// `complete` is false when the lines start too late to show the last assistant entry or the failed turn's prompt.
function scanLoginFailure(lines: readonly string[]): { turn: LoginFailedTurn | null; complete: boolean } {
  const entries: Entry[] = []
  for (const l of lines) { try { const e = JSON.parse(l) as Entry; if (e && !e.isSidechain) entries.push(e) } catch {} }
  let i = entries.length - 1
  while (i >= 0 && entries[i].type !== 'assistant') i--
  if (i < 0) return { turn: null, complete: false }
  if (!isLoginFailure(entries[i])) return { turn: null, complete: true }
  const failure = entries[i]
  let didWork = false
  let prompt: string | null = null
  for (let j = i - 1; j >= 0 && prompt === null; j--) {
    const e = entries[j]
    if (e.type === 'assistant' && blocks(e).some(b => b.type === 'tool_use')) didWork = true
    prompt = promptText(e)
  }
  const messageId = prompt?.match(/^<channel [^>]*\bmessage_id="([^"]+)"/m)?.[1] ?? null
  return { turn: { id: failure.uuid ?? failure.timestamp ?? '', at: failure.timestamp ?? null, didWork, messageId }, complete: prompt !== null }
}

// Most transcripts end well inside the first read; a long turn of tool output doubles it, up to the cap.
const LOGIN_TAIL_BYTES = 64 * 1024
const LOGIN_TAIL_MAX_BYTES = 4 * 1024 * 1024

/** The transcript's last-turn login failure; null when there is none or the file cannot be read. */
export function readLoginFailedTurn(transcriptPath: string, readTail: (path: string, bytes: number) => string | null): LoginFailedTurn | null {
  for (let bytes = LOGIN_TAIL_BYTES; ; bytes *= 2) {
    const text = readTail(transcriptPath, bytes)
    if (text === null) return null
    const { turn, complete } = scanLoginFailure(text.split('\n'))
    // A read shorter than asked for is the whole file: nothing further back to find.
    if (complete || Buffer.byteLength(text) < bytes || bytes >= LOGIN_TAIL_MAX_BYTES) return turn
  }
}

/**
 * Whether the login worked after `sinceIso`: any transcript has a model answer (an assistant entry that is not an API
 * error) newer than it. The credential is shared, so an answer in any session proves it is back, however the login was
 * renewed. `paths` are the transcripts written since then; only their tails are read, where newer entries are.
 */
export function answeredSince(sinceIso: string, paths: readonly string[], readTail: (path: string, bytes: number) => string | null): boolean {
  const since = Date.parse(sinceIso)
  if (Number.isNaN(since)) return false
  return paths.some(p => (readTail(p, LOGIN_TAIL_BYTES) ?? '').split('\n').some(l => {
    let e: Entry
    try { e = JSON.parse(l) as Entry } catch { return false }
    return e?.type === 'assistant' && !e.isApiErrorMessage && !!e.timestamp && Date.parse(e.timestamp) > since
  }))
}

const WAKEUP_TAIL_BYTES = 256 * 1024
const WAKEUP_TAIL_MAX_BYTES = 8 * 1024 * 1024
/** Slack for a call with no result yet (in its turn): the scheduler rounds a wakeup up to the next minute. */
const WAKEUP_ROUNDING_MS = 60_000

/**
 * When the session's pending ScheduleWakeup fires (epoch ms), from the last ScheduleWakeup call in its transcript: its result
 * says "Next wakeup scheduled for HH:MM:SS (in Ns)", counted from the result's time; a call with `stop`, or an error, leaves none.
 * A call whose result is not written yet is pending at its delay. 'none': no call in the transcript (or in its last
 * WAKEUP_TAIL_MAX_BYTES). 'unknown': the transcript cannot be read. A wakeup that vanished without firing still reads as pending
 * until its time passes. The caller compares the time with now.
 */
export function readPendingWakeup(transcriptPath: string, readTail: (path: string, bytes: number) => string | null): number | 'none' | 'unknown' {
  for (let bytes = WAKEUP_TAIL_BYTES; ; bytes *= 2) {
    const text = readTail(transcriptPath, bytes)
    if (text === null) return 'unknown'
    const found = scanWakeup(text.split('\n'))
    if (found !== undefined) return found
    if (Buffer.byteLength(text) < bytes || bytes >= WAKEUP_TAIL_MAX_BYTES) return 'none'
  }
}

/** The last ScheduleWakeup call's fire time in these lines, 'none' for a stop, or undefined when there is no call. */
export function scanWakeup(lines: readonly string[]): number | 'none' | undefined {
  let call: { id: string; at: number; delayMs: number; stop: boolean } | undefined
  let fires: number | 'none' | undefined
  for (const line of lines) {
    if (!line.includes('ScheduleWakeup') && !(call && line.includes(call.id))) continue
    let e: Entry
    try { e = JSON.parse(line) } catch { continue }
    const at = Date.parse(e.timestamp ?? '')
    if (e.isSidechain || Number.isNaN(at)) continue
    for (const b of blocks(e) as Array<{ type?: string; name?: string; id?: string; input?: { delaySeconds?: number; stop?: boolean }; tool_use_id?: string; content?: unknown; is_error?: boolean }>) {
      if (b.type === 'tool_use' && b.name === 'ScheduleWakeup' && b.id) {
        call = { id: b.id, at, delayMs: (b.input?.delaySeconds ?? 0) * 1000, stop: b.input?.stop === true }
        fires = call.stop ? 'none' : at + call.delayMs + WAKEUP_ROUNDING_MS
      } else if (b.type === 'tool_result' && call && b.tool_use_id === call.id) {
        const said = typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '')
        const inS = /\(in (\d+)s\)/.exec(said)
        fires = call.stop || b.is_error ? 'none' : inS ? at + Number(inS[1]) * 1000 : fires
      }
    }
  }
  return fires
}

export const TIMER_WAKEUP_SOURCES = new Set(['schedule_wakeup', 'loop_wakeup'])
const TIMER_TAIL_BYTES = 64 * 1024
const TIMER_TAIL_MAX_BYTES = 4 * 1024 * 1024

/**
 * A mid-turn message delivered as an attachment (`queued_command`), excluding Claude Code's own
 * hook notices (`commandMode: "task-notification"`, `isMeta: true`, no `origin`).
 */
function isQueuedPrompt(e: Entry): boolean {
  const a = e.type === 'attachment' ? e.attachment : undefined
  if (!a || a.type !== 'queued_command') return false
  if (a.commandMode === 'task-notification' && a.isMeta === true && !a.origin) return false
  return true
}

/**
 * Whether the last prompt in these transcript lines (oldest first) was a session timer fire
 * (`schedule_wakeup` from CronCreate / static /loop, or `loop_wakeup` from ScheduleWakeup / dynamic /loop).
 * Mid-turn `queued_command` attachments (channel, human, peer, task-notification) count as non-timer prompts;
 * Claude Code's own hook notices, tool results, synthetic turn companions (skill bodies, post-compaction
 * tool reminders), compaction summaries and sidechain rows are skipped. Returns 'unknown' when the slice
 * holds no prompt.
 */
export function scanTimerTurn(lines: readonly string[]): boolean | 'unknown' {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line.includes('"user"') && !line.includes('"queued_command"')) continue
    let e: Entry
    try { e = JSON.parse(line) as Entry } catch { continue }
    if (!e || e.isSidechain) continue
    if (isQueuedPrompt(e)) return false
    if (e.turnCompanion || e.isCompactSummary) continue
    if (promptText(e) === null) continue
    return typeof e.wakeupSource === 'string' && TIMER_WAKEUP_SOURCES.has(e.wakeupSource)
  }
  return 'unknown'
}

/**
 * Whether the transcript's last turn was started by a session timer with no later non-timer prompt,
 * or 'unknown' when the file cannot be read or no prompt lies within the tail cap.
 */
export function readLastTurnWasTimer(transcriptPath: string, readTail: (path: string, bytes: number) => string | null): boolean | 'unknown' {
  for (let bytes = TIMER_TAIL_BYTES; ; bytes *= 2) {
    const text = readTail(transcriptPath, bytes)
    if (text === null) return 'unknown'
    const verdict = scanTimerTurn(text.split('\n'))
    if (verdict !== 'unknown') return verdict
    // A read shorter than asked for is the whole file: nothing further back to find.
    if (Buffer.byteLength(text) < bytes || bytes >= TIMER_TAIL_MAX_BYTES) return 'unknown'
  }
}
