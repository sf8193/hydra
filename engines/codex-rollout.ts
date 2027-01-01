// The thread's rollout JSONL: where it lives, and its latest turn boundary. Observation only:
// nothing here orders turns or keeps a cursor.

import { closeSync, fstatSync, openSync, readdirSync, readSync } from 'fs'
import { join } from 'path'
import { unchangedRead } from '../infra/unchanged-read.js'
import { metered } from '../shared/loop-watch.js'

const TAIL_CHUNK_BYTES = 64 * 1024
const MAX_TAIL_BYTES = 16 * 1024 * 1024

const isInjectedUserItem = (content: unknown): boolean => {
  const first = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map(c => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : '')).join('')
      : ''
  return /^\s*<(?:subagent_notification|turn_aborted)\b/.test(first)
}

const rolloutMemo = new Map<string, string>()

// <home>/sessions/YYYY/MM/DD/rollout-<ts>-<threadId>.jsonl. Only hits are memoized:
// a thread whose first turn hasn't flushed yet is looked for again next time.
export function findRollout(homeDir: string, threadId: string): string | undefined {
  const key = `${homeDir}\0${threadId}`
  const hit = rolloutMemo.get(key)
  if (hit) return hit
  const suffix = `-${threadId}.jsonl`
  const root = join(homeDir, 'sessions')
  const desc = (dir: string): string[] => { try { return readdirSync(dir).sort().reverse() } catch { return [] } }
  for (const y of desc(root)) for (const m of desc(join(root, y))) for (const d of desc(join(root, y, m))) {
    const name = desc(join(root, y, m, d)).find(f => f.startsWith('rollout-') && f.endsWith(suffix))
    if (name) {
      const path = join(root, y, m, d, name)
      rolloutMemo.set(key, path)
      return path
    }
  }
  return undefined
}

export function _resetRolloutMemoForTesting(): void { rolloutMemo.clear() }

// ---- Turn boundary: task_started / task_complete / turn_aborted ------------------------------
// The same rollout's event_msg task_started / task_complete / turn_aborted records are a durable turn
// boundary independent of hooks (Escape/abort fires no Stop hook). A CLOSED boundary is
// definitive; an OPEN one is not proof of work (a killed session ends its file open).

export type TurnBoundary = 'open' | 'closed'

// The latest turn boundary in the thread's rollout tail, or null when unknown (no file, no boundary in view).
// `answer`/`at` are the boundary line's own: a task_complete's last_agent_message and its timestamp (epoch ms);
// null for an open boundary, an abort, or a line without them.
// Latest boundary is searched in the last 64 KB (returning null if none is in view); once a closed boundary is found,
// the backwards walk widens up to MAX_TAIL_BYTES (16 MB) to locate its task_started / user message.
export type CodexLastTurn = { boundary: TurnBoundary; answer: string | null; at: number | null; startedAt?: number | null; userAt?: number | null; turnId?: string }

export function codexLastTurn(homeDir: string, threadId: string): CodexLastTurn | null {
  const path = findRollout(homeDir, threadId)
  return path ? codexLastTurnAtPath(path) : null
}

function readRolloutTailLines(path: string, maxBytes = TAIL_CHUNK_BYTES): { lines: string[]; size: number; read: number } | null {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const size = fstatSync(fd).size
    const read = Math.min(size, maxBytes)
    const buf = Buffer.alloc(read)
    readSync(fd, buf, 0, read, size - read)
    return { lines: buf.toString('utf8').split('\n'), size, read }
  } catch { return null } finally { if (fd !== undefined) try { closeSync(fd) } catch {} }
}

/** Latest turn boundary at an explicit rollout path; widens the tail (up to MAX_TAIL_BYTES) when a closed turn's start falls before 64 KB. */
export function codexLastTurnAtPath(path: string): CodexLastTurn | null {
  return metered('codex rollout tail', () => {
    for (let maxBytes = TAIL_CHUNK_BYTES; ; maxBytes = Math.min(maxBytes * 4, MAX_TAIL_BYTES)) {
      const tail = readRolloutTailLines(path, maxBytes)
      if (!tail) return null
      const { lines, size, read } = tail
      let closed: CodexLastTurn | null = null
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]
        if (!line.includes('"event_msg"') && !(closed && line.includes('"response_item"'))) continue
        let raw: unknown
        try { raw = JSON.parse(line) } catch { continue }
        if (!raw || typeof raw !== 'object') continue
        const m = raw as { type?: unknown; timestamp?: unknown; payload?: { type?: unknown; role?: unknown; content?: unknown; turn_id?: unknown; last_agent_message?: unknown } }
        const at = typeof m.timestamp === 'string' ? Date.parse(m.timestamp) : NaN
        const ts = Number.isFinite(at) ? at : null
        if (!closed) {
          const type = m.type === 'event_msg' ? m.payload?.type : undefined
          if (type !== 'task_started' && type !== 'task_complete' && type !== 'turn_aborted') continue
          const text = type === 'task_complete' ? m.payload?.last_agent_message : undefined
          const turnId = typeof m.payload?.turn_id === 'string' && m.payload.turn_id ? m.payload.turn_id : undefined
          const entry: CodexLastTurn = {
            boundary: type === 'task_started' ? 'open' : 'closed',
            answer: typeof text === 'string' && text.trim() ? text : null,
            at: ts,
            ...(turnId && { turnId }),
          }
          if (type === 'task_started') return entry
          closed = entry
          continue
        }
        if (m.type === 'event_msg' && m.payload?.type === 'user_message' && closed.userAt == null) closed.userAt = ts
        if (m.type === 'response_item' && m.payload?.type === 'message' && m.payload?.role === 'user' && !isInjectedUserItem(m.payload.content) && closed.userAt == null) closed.userAt = ts
        if (m.type === 'event_msg' && m.payload?.type === 'task_started') {
          closed.startedAt = ts
          return closed
        }
        // Reached an earlier closed turn before seeing task_started: stop so we don't borrow the previous turn's start.
        if (m.type === 'event_msg' && (m.payload?.type === 'task_complete' || m.payload?.type === 'turn_aborted')) return closed
      }
      if (!closed || read >= size || maxBytes >= MAX_TAIL_BYTES) return closed
    }
  })
}

export type CodexContextUsage = { usedTokens: number; contextWindow: number; percent: number }

const readContextUsageCached = unchangedRead((path: string): CodexContextUsage | null =>
  metered('codex context usage', () => {
    const tail = readRolloutTailLines(path)
    if (!tail) return null
    const { lines } = tail
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"token_count"')) continue
      let raw: unknown
      try { raw = JSON.parse(lines[i]) } catch { continue }
      if (!raw || typeof raw !== 'object') continue
      const m = raw as {
        type?: unknown
        payload?: { type?: unknown; info?: { model_context_window?: unknown; last_token_usage?: { total_tokens?: unknown } } }
      }
      if (m.type !== 'event_msg' || m.payload?.type !== 'token_count') continue
      const contextWindow = m.payload.info?.model_context_window
      const usedTokens = m.payload.info?.last_token_usage?.total_tokens
      if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) continue
      if (typeof usedTokens !== 'number' || !Number.isFinite(usedTokens) || usedTokens < 0) continue
      return { usedTokens, contextWindow, percent: Math.min(100, Math.max(0, Math.round(usedTokens * 100 / contextWindow))) }
    }
    return null
  }),
)

/** Latest context usage from a rollout path, re-read only when the file changes. */
export function codexContextUsageAtPath(path: string): CodexContextUsage | null {
  return readContextUsageCached(path)
}

/** Latest context usage for a Codex thread inside `homeDir`. */
export function codexContextUsage(homeDir: string, threadId: string): CodexContextUsage | null {
  const path = findRollout(homeDir, threadId)
  return path ? codexContextUsageAtPath(path) : null
}

