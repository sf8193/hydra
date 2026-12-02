import { readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from './config.js'
import { atomicWriteFileSync } from './util.js'

export type IdempotencyEntry = {
  key: string
  sessionId: string
  /** A keyed Slack post: `partial` while its text has landed only in part (and stays so if it stopped there), then `completed`. */
  status: 'pending' | 'spawned' | 'completed' | 'failed' | 'timed_out' | 'partial'
  createdAt: number
  expiresAt: number
  /** A Slack reply sent with an `idempotency_key`: where its first message landed, so a repeat returns this instead of posting again. */
  posted?: PostedReply
}

/**
 * Where a keyed Slack reply's first message is: its channel, its thread when it was posted in one, its ts, and a link to it when the workspace's address is known.
 * `files`: the files hydra has sent with it so far, matched by name; absent when they are not known (the post was found by its key in Slack, not here).
 * Whether its text landed whole is its entry's `status` (`partial` or `completed`).
 */
export type PostedReply = { channel: string; threadTs?: string; ts: string; permalink?: string; files?: PostedFile[] }

/** A file a keyed post sent: its name, and Slack's id for it (when Slack gave one); `unknown` when Slack gave no clear answer (it may be there: never sent again). */
export type PostedFile = { name: string; id?: string; unknown?: true }

const REGISTRY_PATH = join(STATE_DIR, 'idempotency.json')
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000
/** How long a `reply`'s `idempotency_key` is remembered. */
export const REPLY_IDEMPOTENCY_TTL_MS = 30 * 24 * 60 * 60 * 1000
/** How long a `hydra deliver` key is remembered, unless the sender says (`--idempotency-ttl`). */
export const DELIVER_IDEMPOTENCY_TTL_MS = 15 * 60 * 1000

let entries: Map<string, IdempotencyEntry> = new Map()

function load(): void {
  try {
    if (existsSync(REGISTRY_PATH)) {
      const data = JSON.parse(readFileSync(REGISTRY_PATH, 'utf8')) as IdempotencyEntry[]
      entries = new Map(data.map(e => [e.key, e]))
      let orphaned = false
      for (const entry of entries.values()) {
        if (entry.status === 'pending') { entry.status = 'failed'; orphaned = true }
      }
      if (orphaned) persist()
    }
  } catch {
    entries = new Map()
  }
}

function persist(): void {
  atomicWriteFileSync(REGISTRY_PATH, JSON.stringify([...entries.values()], null, 2))
}

function prune(): void {
  const now = Date.now()
  let changed = false
  for (const [key, entry] of entries) {
    if (entry.expiresAt < now) {
      entries.delete(key)
      changed = true
    }
  }
  if (changed) persist()
}

export function checkIdempotency(key: string): { blocked: true; entry: IdempotencyEntry } | { blocked: false } {
  prune()
  const existing = entries.get(key)
  if (!existing) return { blocked: false }
  if (existing.status === 'failed' || existing.status === 'timed_out') return { blocked: false }
  return { blocked: true, entry: existing }
}

export function registerIdempotency(key: string, sessionId: string, ttlMs?: number, status?: IdempotencyEntry['status']): void {
  const now = Date.now()
  entries.set(key, {
    key,
    sessionId,
    status: status ?? 'spawned',
    createdAt: now,
    expiresAt: now + (ttlMs ?? DEFAULT_TTL_MS),
  })
  persist()
}

/** A keyed reply's first part landed (`partial`), or it was found whole: remembered for REPLY_IDEMPOTENCY_TTL_MS. */
export function recordPostedReply(key: string, sessionId: string, posted: PostedReply, status: 'partial' | 'completed' = 'completed'): void {
  const now = Date.now()
  entries.set(key, { key, sessionId, status, createdAt: now, expiresAt: now + REPLY_IDEMPOTENCY_TTL_MS, posted })
  persist()
}

/** A keyed reply's record changed (a file sent, its text finished), keeping who posted it and when it expires. */
export function updatePostedReply(key: string, posted: PostedReply, status?: 'completed'): void {
  const entry = entries.get(key)
  if (!entry) return
  entry.posted = posted
  if (status) entry.status = status
  persist()
}

/** The reply a key already posted, while it is remembered, and whether its text landed whole. */
export function postedReply(key: string): { posted: PostedReply; partial: boolean } | undefined {
  prune()
  const e = entries.get(key)
  return e?.posted && { posted: e.posted, partial: e.status === 'partial' }
}

export function updateIdempotency(key: string, update: Partial<Pick<IdempotencyEntry, 'status' | 'sessionId'>>): void {
  const entry = entries.get(key)
  if (entry) {
    if (update.status) entry.status = update.status
    if (update.sessionId) entry.sessionId = update.sessionId
    persist()
  }
}

export function getIdempotencyEntry(key: string): IdempotencyEntry | undefined {
  return entries.get(key)
}

export function getBySessionId(sessionId: string): IdempotencyEntry | undefined {
  for (const entry of entries.values()) {
    if (entry.sessionId === sessionId && (entry.status === 'spawned' || entry.status === 'pending')) return entry
  }
  return undefined
}

export function clearIdempotency(key: string): boolean {
  if (!entries.has(key)) return false
  entries.delete(key)
  persist()
  return true
}

export function listIdempotencyEntries(): IdempotencyEntry[] {
  prune()
  return [...entries.values()]
}

load()
