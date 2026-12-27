// engines/omp-session.ts
//
// Reads omp's own session file: one JSONL per hydra session, in the directory OmpEngine passes as --session-dir.
// omp appends each message as it happens: an assistant message with stopReason 'toolUse' means the turn is still
// running, 'stop' is its final answer. Each assistant message carries the token usage of its request.

import { closeSync, openSync, readdirSync, readSync, statSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from '../infra/config.js'
import { closingAfter, type ClosingTurn } from '../shared/closing-turn.js'
import { pasted, POSTS, textOf, wholeLines, type ToolInput } from './claude-chat.js'

export const ompSessionDir = (sessionId: string): string => join(STATE_DIR, 'omp-sessions', sessionId)

type OmpMessage = {
  role?: string
  stopReason?: string
  timestamp?: number
  content?: Array<{ text?: string }> // text blocks carry `text`; thinking and tool-call blocks do not
  usage?: { input?: number; cacheRead?: number; cacheWrite?: number }
}

// Only the tail is read: a message line longer than this reads as absent, so the turn reads not-complete.
const TAIL_BYTES = 256 * 1024

// The `message` entries in the last TAIL_BYTES of the session's file, oldest first (a cut first line or one omp is still writing fails to parse and is skipped).
// Empty before omp has written one.
function tailMessages(sessionId: string): OmpMessage[] {
  const dir = ompSessionDir(sessionId)
  let text: string
  try {
    const file = join(dir, readdirSync(dir).find(n => n.endsWith('.jsonl'))!) // one session file per directory
    const size = statSync(file).size
    const from = Math.max(0, size - TAIL_BYTES)
    const buf = Buffer.alloc(size - from)
    const fd = openSync(file, 'r')
    try { readSync(fd, buf, 0, buf.length, from) } finally { closeSync(fd) }
    text = buf.toString('utf8')
  } catch { return [] }
  const out: OmpMessage[] = []
  for (const line of text.split('\n')) {
    if (!line.includes('"type":"message"')) continue
    try { const e = JSON.parse(line); if (e.type === 'message' && e.message) out.push(e.message) } catch { continue }
  }
  return out
}

export function ompTurn(sessionId: string, sinceMs: number): { complete: boolean; text: string | null } {
  const last = tailMessages(sessionId).pop()
  if (last?.stopReason !== 'stop' || (last.timestamp ?? 0) < sinceMs) return { complete: false, text: null }
  return { complete: true, text: (last.content ?? []).map(c => c.text ?? '').join('') }
}

/** When the last turn ended (ms), or undefined while omp is in one. */
export function ompTurnEndedAt(sessionId: string): number | undefined {
  const last = tailMessages(sessionId).pop()
  return last?.role === 'assistant' && ['stop', 'aborted', 'error'].includes(last.stopReason ?? '') ? last.timestamp : undefined
}

type Block = { type?: string; text?: string; id?: string; name?: string; arguments?: Record<string, unknown> }
type Entry = { type?: string; id?: string; timestamp?: string; message?: { role?: string; stopReason?: string; content?: unknown; toolCallId?: string; isError?: boolean; details?: { isError?: boolean } } }

/** A call of one of hydra's tools: by its name, or through omp's `write` to `xd://<tool>`, whose content is the arguments. */
function hydraTool({ name, arguments: args = {} }: Block): { tool: string; input: ToolInput } | null {
  if (name !== 'write' || !String(args.path).startsWith('xd://')) return { tool: name ?? '', input: args as ToolInput }
  try { return { tool: String(args.path).slice(5), input: JSON.parse(String(args.content)) as ToolInput } } catch { return null }
}

/** Pure. The closing words of the last turn that ended in `chat`, from omp's session file; omp has no timers of its own. */
export function ompClosingFrom(lines: readonly string[], chat: string): ClosingTurn | null {
  let closing: ClosingTurn | undefined
  const calls = new Map<string, { tool: string; input: ToolInput }>()
  let open = false, here = true, unanswered = false, acked = false, posted = false
  for (const raw of lines) {
    let e: Entry
    try { e = JSON.parse(raw) as Entry } catch { continue }
    // omp's own news of a finished background job: it goes on with the turn before, in its chat.
    if (e?.type === 'custom_message' && !open) { open = true; unanswered = acked = posted = false; continue }
    const m = e?.type === 'message' ? e.message : undefined
    if (!m || !e.id || !e.timestamp) continue
    if (m.role === 'user') {
      const got = pasted(textOf(m.content), e.id, e.timestamp)
      const mine = (got?.chat ?? chat) === chat
      if (!open) { here = mine; unanswered = acked = posted = false }
      else here ||= mine
      open = true
      if (got?.chat === chat) { closing = undefined; if (got.person) unanswered = true }
    } else if (m.role === 'toolResult') {
      const call = calls.get(m.toolCallId ?? '')
      if (!call || m.isError || m.details?.isError) continue
      const elsewhere = call.input.chat_id !== undefined && call.input.chat_id !== chat
      if (call.tool === 'react' && !elsewhere) acked = true
      if (call.tool !== 'reply' && !POSTS.has(call.tool)) continue
      posted = true
      if (!elsewhere) { closing = undefined; if (call.tool === 'reply') unanswered = false }
    } else if (m.role === 'assistant') {
      const blocks = Array.isArray(m.content) ? m.content as Block[] : []
      for (const b of blocks) { const call = b.type === 'toolCall' && b.id ? hydraTool(b) : null; if (call) calls.set(b.id!, call) }
      if (!['stop', 'aborted', 'error'].includes(m.stopReason ?? '')) continue
      open = false
      const text = textOf(blocks.filter(b => b.type === 'text')).trim()
      const cut = m.stopReason !== 'stop'
      if (here && (text || cut)) closing = closingAfter(closing, { id: e.id, at: e.timestamp, text, ...((posted || (unanswered && !acked)) && { posted: true }), ...(cut && { interrupted: true }) })
    }
  }
  return closing ?? null
}

export function ompClosingTurn(sessionId: string, chat: string): ClosingTurn | null {
  const dir = ompSessionDir(sessionId)
  let name: string | undefined
  try { name = readdirSync(dir).find(n => n.endsWith('.jsonl')) } catch { return null }
  const lines = name ? wholeLines(join(dir, name)) : null
  return lines ? ompClosingFrom(lines, chat) : null
}

// Tokens in context after the last request: its input plus both cache counters (as for Claude, infra/usage.ts).
export function ompContextTokens(sessionId: string): number | null {
  const msgs = tailMessages(sessionId)
  for (let i = msgs.length - 1; i >= 0; i--) {
    const u = msgs[i].usage
    if (msgs[i].role === 'assistant' && u) return (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0)
  }
  return null
}
