// handoffs.jsonl: one JSON record per handoff in STATE_DIR (updated atomically across transitions:
// ask -> pre-handoff gate refusals -> start -> finish/fail/abandon/superseded). Holds timing, trigger,
// context % and gate refusal reasons only — never message text, handoff notes or letter contents.
import { randomBytes } from 'crypto'
import { existsSync, readFileSync } from 'fs'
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
  successor: string | null
  error: string | null
}

export type HandoffSubject = {
  session: string
  sessionId: string
  threadId: string
  engine: ProviderId
  contextPct: number | null
}

const MAX_REASON_CHARS = 300

export const handoffLogPath = (stateDir = STATE_DIR): string => join(stateDir, HANDOFFS_LOG)

/** Parse a formatted context percent string (e.g. "42%") into an integer 0..100, or null when unreadable. */
export function parseContextPct(formatted: string | null | undefined): number | null {
  if (!formatted) return null
  const n = parseInt(formatted, 10)
  return Number.isNaN(n) ? null : n
}

function sanitizeReason(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > MAX_REASON_CHARS ? `${flat.slice(0, MAX_REASON_CHARS - 1)}…` : flat
}

export function readHandoffLog(stateDir = STATE_DIR): HandoffRecord[] {
  const path = handoffLogPath(stateDir)
  if (!existsSync(path)) return []
  let raw: string
  try { raw = readFileSync(path, 'utf8') } catch { return [] }
  const out: HandoffRecord[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try { out.push(JSON.parse(trimmed) as HandoffRecord) } catch { /* skip corrupt line */ }
  }
  return out
}

function writeHandoffLog(records: HandoffRecord[], stateDir = STATE_DIR): void {
  const body = records.map(r => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '')
  try {
    atomicWriteFileSync(handoffLogPath(stateDir), body, 0o600)
  } catch (err) {
    process.stderr.write(`daemon: failed to write ${HANDOFFS_LOG}: ${err instanceof Error ? err.message : err}\n`)
  }
}

function findLast(records: HandoffRecord[], sessionId: string, outcomes: readonly HandoffOutcome[]): HandoffRecord | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]!
    if (r.sessionId === sessionId && outcomes.includes(r.outcome)) return r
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
    successor: null,
    error: null,
  }
}

/** Record a handoff ask (or an immediate kill_and_respawn start). Any prior pending record for this session is marked superseded. */
export function recordHandoffAsked(
  input: HandoffSubject & { protocol: HandoffProtocol; trigger: HandoffTrigger; startedNow?: boolean },
  stateDir = STATE_DIR,
): string {
  const now = nowDate().toISOString()
  const records = readHandoffLog(stateDir)
  for (const r of records) {
    if (r.sessionId === input.sessionId && r.outcome === 'pending') {
      r.outcome = 'superseded'
      r.finishedAt = now
    }
  }
  const rec = makeRecord(input, {
    protocol: input.protocol,
    trigger: input.trigger,
    askedAt: now,
    startedAt: input.startedNow ? now : null,
    outcome: input.startedNow ? 'in_progress' : 'pending',
  })
  records.push(rec)
  writeHandoffLog(records, stateDir)
  return rec.id
}

/** Record one pre-handoff gate refusal on the session's pending handoff record (creating a trigger="self" record if unprompted). */
export function recordHandoffRefusal(
  subject: HandoffSubject,
  answer: Exclude<PreHandoffAnswer, { ok: true }>,
  stateDir = STATE_DIR,
): void {
  const now = nowDate().toISOString()
  const records = readHandoffLog(stateDir)
  let rec = findLast(records, subject.sessionId, ['pending'])
  if (!rec) {
    rec = makeRecord(subject, { protocol: 'letter', trigger: 'self', askedAt: null, startedAt: null, outcome: 'pending' })
    records.push(rec)
  }
  const reason = answer.kind === 'letter' ? 'letter missing or empty' : sanitizeReason(answer.output || 'refused by pre-handoff hook')
  rec.refusals.push({ at: now, kind: answer.kind, reason })
  writeHandoffLog(records, stateDir)
}

function findByIdOrSession(records: HandoffRecord[], idOrSession: string, outcomes: readonly HandoffOutcome[]): HandoffRecord | undefined {
  return records.find(r => r.id === idOrSession) ?? findLast(records, idOrSession, outcomes)
}

/** Record that a handoff passed the pre-handoff gate and is now executing (kill + successor spawn, or main /clear). Returns its record id. */
export function recordHandoffStarted(
  subject: HandoffSubject & { fallbackTrigger?: HandoffTrigger },
  stateDir = STATE_DIR,
): string {
  const now = nowDate().toISOString()
  const records = readHandoffLog(stateDir)
  let rec = findLast(records, subject.sessionId, ['pending'])
  if (!rec) {
    rec = makeRecord(subject, { protocol: 'letter', trigger: subject.fallbackTrigger ?? 'self', askedAt: null, startedAt: now, outcome: 'in_progress' })
    records.push(rec)
  } else {
    rec.startedAt = now
    rec.outcome = 'in_progress'
    if (rec.contextPct === null && subject.contextPct !== null) rec.contextPct = subject.contextPct
  }
  writeHandoffLog(records, stateDir)
  return rec.id
}

/** Record that an in-progress (or pending) handoff completed with its successor's name. */
export function recordHandoffFinished(idOrSession: string, successor: string | null, stateDir = STATE_DIR): void {
  const records = readHandoffLog(stateDir)
  const rec = findByIdOrSession(records, idOrSession, ['in_progress', 'pending'])
  if (!rec) return
  rec.finishedAt = nowDate().toISOString()
  rec.outcome = 'completed'
  rec.successor = successor
  writeHandoffLog(records, stateDir)
}

/** Record that an in-progress handoff failed, with a short sanitized error reason. */
export function recordHandoffFailed(idOrSession: string, err: unknown, stateDir = STATE_DIR): void {
  const records = readHandoffLog(stateDir)
  const rec = findByIdOrSession(records, idOrSession, ['in_progress', 'pending'])
  if (!rec) return
  rec.finishedAt = nowDate().toISOString()
  rec.outcome = 'failed'
  rec.error = sanitizeReason(err instanceof Error ? err.message : String(err))
  writeHandoffLog(records, stateDir)
}

/** Close a pending (unstarted) handoff as abandoned when the session dies or is killed outside a handoff. Never touches in_progress. */
export function abandonPendingHandoff(sessionId: string, stateDir = STATE_DIR): void {
  const records = readHandoffLog(stateDir)
  const rec = findLast(records, sessionId, ['pending'])
  if (!rec) return
  rec.finishedAt = nowDate().toISOString()
  rec.outcome = 'abandoned'
  writeHandoffLog(records, stateDir)
}

/** Close an in-progress handoff as abandoned when kill_and_respawn was not started (NotReplaced: session untouched). */
export function abandonInProgressHandoff(idOrSession: string, reason?: string, stateDir = STATE_DIR): void {
  const records = readHandoffLog(stateDir)
  const rec = findByIdOrSession(records, idOrSession, ['in_progress'])
  if (!rec) return
  rec.finishedAt = nowDate().toISOString()
  rec.outcome = 'abandoned'
  if (reason) rec.error = sanitizeReason(reason)
  writeHandoffLog(records, stateDir)
}

/** Close pending handoffs as abandoned when their session ends without completing the handoff. Called once by bindDaemon(). */
export function bindHandoffLog(): () => void {
  const offs = [
    on('session:death', ({ sessionId }) => abandonPendingHandoff(sessionId), 'handoff-log: abandon pending on death'),
    on('session:marked-dead', ({ sessionId }) => abandonPendingHandoff(sessionId), 'handoff-log: abandon pending on crash'),
  ]
  return () => { for (const off of offs) off() }
}
