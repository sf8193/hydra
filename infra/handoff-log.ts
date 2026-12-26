// handoffs.jsonl: one JSON record per handoff in STATE_DIR (updated atomically across transitions:
// ask -> pre-handoff check refusals -> start -> finish/fail/abandon/superseded). Hydra adds no message
// text, handoff note, or letter text; up to the last 300 characters of the pre-handoff hook's own output
// are kept on a refusal. No recorder throws into its caller.
import { randomBytes } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import type { HandoffProtocol } from '../config/types.js'
import type { ProviderId } from '../engines/engine-adapter.js'
import type { PreHandoffAnswer } from '../shared/host-protocol.js'
import { nowDate } from '../shared/clock.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { STATE_DIR } from './config.js'
import { on } from './event-bus.js'

export const HANDOFFS_LOG = 'handoffs.jsonl'

export type HandoffTrigger = 'manual' | 'auto-full' | 'auto-cache' | 'self'
export type HandoffOutcome = 'pending' | 'in_progress' | 'completed' | 'failed' | 'abandoned' | 'superseded'
export type HandoffRefusal = { at: string; kind: 'letter' | 'hook'; reason: string }

export type HandoffRecord = {
  id: string
  session: string
  sessionId: string
  threadId: string
  engine: ProviderId
  protocol: HandoffProtocol
  trigger: HandoffTrigger
  contextPct: number | null
  askedAt: string | null
  startedAt: string | null
  finishedAt: string | null
  outcome: HandoffOutcome
  refusals: HandoffRefusal[]
  error: string | null
}

export type HandoffSubject = {
  session: string
  sessionId: string
  threadId: string
  engine: ProviderId
  contextPct: number | null
}

type LogEntry = { kind: 'record'; rec: HandoffRecord } | { kind: 'raw'; line: string }

const MAX_REASON_CHARS = 300

export const handoffLogPath = (stateDir = STATE_DIR): string => join(stateDir, HANDOFFS_LOG)

/** Parse a formatted context percent string (e.g. "42%") into an integer 0..100, or null when unreadable. */
export function parseContextPct(formatted: string | null | undefined): number | null {
  if (!formatted) return null
  const n = parseInt(formatted, 10)
  return Number.isNaN(n) ? null : n
}

/** Flatten whitespace and keep the tail (last 300 chars), matching infra/hooks.ts (hooks print their reason last). */
function sanitizeReason(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > MAX_REASON_CHARS ? `…${flat.slice(-(MAX_REASON_CHARS - 1))}` : flat
}

function isHandoffRecord(v: unknown): v is HandoffRecord {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const r = v as Record<string, unknown>
  return typeof r.id === 'string' && typeof r.sessionId === 'string' && typeof r.outcome === 'string' && Array.isArray(r.refusals)
}

/** Read handoffs.jsonl into typed records + preserved unparseable lines. Only ENOENT is empty; any other error returns ok: false so callers skip writing. */
function loadEntries(stateDir: string): { ok: true; entries: LogEntry[] } | { ok: false } {
  const path = handoffLogPath(stateDir)
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { ok: true, entries: [] }
    process.stderr.write(`daemon: failed to read ${HANDOFFS_LOG}: ${err instanceof Error ? err.message : err}\n`)
    return { ok: false }
  }
  const entries: LogEntry[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (isHandoffRecord(parsed)) entries.push({ kind: 'record', rec: parsed })
      else entries.push({ kind: 'raw', line: trimmed })
    } catch {
      entries.push({ kind: 'raw', line: trimmed })
    }
  }
  return { ok: true, entries }
}

function writeEntries(entries: LogEntry[], stateDir: string): void {
  const body = entries.map(e => e.kind === 'record' ? JSON.stringify(e.rec) : e.line).join('\n') + (entries.length ? '\n' : '')
  atomicWriteFileSync(handoffLogPath(stateDir), body, 0o600)
}

/** Single guard for every log mutation: never throws into a caller, skips writes on read failure, and preserves unparseable lines. */
function mutateLog<T>(stateDir: string, fallback: T, fn: (entries: LogEntry[]) => { changed: boolean; result: T }): T {
  try {
    const loaded = loadEntries(stateDir)
    if (!loaded.ok) return fallback
    const { changed, result } = fn(loaded.entries)
    if (changed) writeEntries(loaded.entries, stateDir)
    return result
  } catch (err) {
    process.stderr.write(`daemon: ${HANDOFFS_LOG} update failed: ${err instanceof Error ? err.message : err}\n`)
    return fallback
  }
}

export function readHandoffLog(stateDir = STATE_DIR): HandoffRecord[] {
  try {
    const loaded = loadEntries(stateDir)
    if (!loaded.ok) return []
    return loaded.entries.filter((e): e is Extract<LogEntry, { kind: 'record' }> => e.kind === 'record').map(e => e.rec)
  } catch (err) {
    process.stderr.write(`daemon: failed to read ${HANDOFFS_LOG}: ${err instanceof Error ? err.message : err}\n`)
    return []
  }
}

function findLastPending(entries: LogEntry[], sessionId: string, trigger?: HandoffTrigger): HandoffRecord | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!
    if (e.kind !== 'record') continue
    if (e.rec.sessionId === sessionId && e.rec.outcome === 'pending' && (trigger === undefined || e.rec.trigger === trigger)) return e.rec
  }
  return undefined
}

function findById(entries: LogEntry[], id: string): HandoffRecord | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!
    if (e.kind === 'record' && e.rec.id === id) return e.rec
  }
  return undefined
}

function makeRecord(subject: HandoffSubject, opts: { protocol: HandoffProtocol; trigger: HandoffTrigger; askedAt: string | null; startedAt: string | null; outcome: HandoffOutcome }): HandoffRecord {
  return {
    id: randomBytes(5).toString('hex'),
    session: subject.session,
    sessionId: subject.sessionId,
    threadId: subject.threadId,
    engine: subject.engine,
    protocol: opts.protocol,
    trigger: opts.trigger,
    contextPct: subject.contextPct,
    askedAt: opts.askedAt,
    startedAt: opts.startedAt,
    finishedAt: null,
    outcome: opts.outcome,
    refusals: [],
    error: null,
  }
}

/** Record a handoff ask (or an immediate kill_and_respawn start). Any prior pending record for this session is marked superseded. */
export function recordHandoffAsked(
  input: HandoffSubject & { protocol: HandoffProtocol; trigger: HandoffTrigger; startedNow?: boolean },
  stateDir = STATE_DIR,
): string {
  return mutateLog(stateDir, '', entries => {
    const now = nowDate().toISOString()
    for (const e of entries) {
      if (e.kind === 'record' && e.rec.sessionId === input.sessionId && e.rec.outcome === 'pending') {
        e.rec.outcome = 'superseded'
        e.rec.finishedAt = now
      }
    }
    const rec = makeRecord(input, {
      protocol: input.protocol,
      trigger: input.trigger,
      askedAt: now,
      startedAt: input.startedNow ? now : null,
      outcome: input.startedNow ? 'in_progress' : 'pending',
    })
    entries.push({ kind: 'record', rec })
    return { changed: true, result: rec.id }
  })
}

/** Record one pre-handoff check refusal on the session's pending handoff record (creating a trigger="self" record if unprompted). */
export function recordHandoffRefusal(
  subject: HandoffSubject,
  answer: Exclude<PreHandoffAnswer, { ok: true }>,
  stateDir = STATE_DIR,
): void {
  mutateLog(stateDir, undefined, entries => {
    const now = nowDate().toISOString()
    let rec = findLastPending(entries, subject.sessionId)
    if (!rec) {
      rec = makeRecord(subject, { protocol: 'letter', trigger: 'self', askedAt: null, startedAt: null, outcome: 'pending' })
      entries.push({ kind: 'record', rec })
    }
    const reason = answer.kind === 'letter' ? 'letter missing or empty' : sanitizeReason(answer.output || 'refused by pre-handoff hook')
    rec.refusals.push({ at: now, kind: answer.kind, reason })
    return { changed: true, result: undefined }
  })
}

/** Record that a handoff passed the pre-handoff check and is now executing (kill + successor spawn, or main /clear). Returns its record id. */
export function recordHandoffStarted(
  subject: HandoffSubject & { fallbackTrigger?: HandoffTrigger },
  stateDir = STATE_DIR,
): string {
  return mutateLog(stateDir, '', entries => {
    const now = nowDate().toISOString()
    let rec = findLastPending(entries, subject.sessionId)
    if (!rec) {
      rec = makeRecord(subject, { protocol: 'letter', trigger: subject.fallbackTrigger ?? 'self', askedAt: null, startedAt: now, outcome: 'in_progress' })
      entries.push({ kind: 'record', rec })
    } else {
      rec.startedAt = now
      rec.outcome = 'in_progress'
      if (rec.contextPct === null && subject.contextPct !== null) rec.contextPct = subject.contextPct
    }
    return { changed: true, result: rec.id }
  })
}

/** Record that a started handoff completed (looked up strictly by its record id). */
export function recordHandoffFinished(id: string, stateDir = STATE_DIR): void {
  if (!id) return
  mutateLog(stateDir, undefined, entries => {
    const rec = findById(entries, id)
    if (!rec) return { changed: false, result: undefined }
    rec.finishedAt = nowDate().toISOString()
    rec.outcome = 'completed'
    return { changed: true, result: undefined }
  })
}

/** Record that a started handoff failed (including refused-before-kill like HandoffNotStarted / NotReplaced), looked up strictly by id. */
export function recordHandoffFailed(id: string, err: unknown, stateDir = STATE_DIR): void {
  if (!id) return
  mutateLog(stateDir, undefined, entries => {
    const rec = findById(entries, id)
    if (!rec) return { changed: false, result: undefined }
    rec.finishedAt = nowDate().toISOString()
    rec.outcome = 'failed'
    rec.error = sanitizeReason(err instanceof Error ? err.message : String(err))
    return { changed: true, result: undefined }
  })
}

/**
 * Close a pending (unstarted) handoff as abandoned when its session ends or (with `trigger`) when an automatic ask's
 * climb mark clears (session marked complete or context fell below the line). Never touches in_progress or a non-matching trigger.
 */
export function abandonPendingHandoff(sessionId: string, trigger?: HandoffTrigger, stateDir = STATE_DIR): void {
  mutateLog(stateDir, undefined, entries => {
    const rec = findLastPending(entries, sessionId, trigger)
    if (!rec) return { changed: false, result: undefined }
    rec.finishedAt = nowDate().toISOString()
    rec.outcome = 'abandoned'
    return { changed: true, result: undefined }
  })
}

/** Close pending handoffs as abandoned when their session ends without completing the handoff. Called once by bindDaemon(). */
export function bindHandoffLog(): () => void {
  const offs = [
    on('session:death', ({ sessionId }) => abandonPendingHandoff(sessionId), 'handoff-log: abandon pending on death'),
    on('session:marked-dead', ({ sessionId }) => abandonPendingHandoff(sessionId), 'handoff-log: abandon pending on crash'),
  ]
  return () => { for (const off of offs) off() }
}
