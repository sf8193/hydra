import { readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from './config.js'
import { atomicWriteFileSync } from './util.js'

export type IdempotencyEntry = {
  key: string
  sessionId: string
  /** A keyed Slack post: `partial` from its first part landing until its last (and for good, if it stopped there), then `completed`. */
  status: 'pending' | 'spawned' | 'completed' | 'failed' | 'timed_out' | 'partial'
  createdAt: number
  expiresAt: number
  /** A Slack reply sent with an `idempotency_key`: where its first message landed, so a repeat returns this instead of posting again. */
  posted?: PostedReply
}

/**
 * Where a keyed Slack reply's first message is: its channel, its thread when it was posted in one, its ts, and a link to it when the workspace's address is known.
 * `files`: the files hydra has sent with it so far, matched by name. Present when hydra recorded the post as its first part landed, and then the entry's
 * status says whether all of its text did; absent when the post was found by its key in Slack, or recorded by an older build: then neither its files
 * nor whether its text is whole is known.
 */
export type PostedReply = { channel: string; threadTs?: string; ts: string; permalink?: string; files?: PostedFile[] }

/** Whether all of a keyed post's text landed: `unknown` when hydra did not see it post (its `files` are not known either). */
export type PostedText = 'complete' | 'partial' | 'unknown'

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

/**
 * A keyed reply's first part landed (`partial`, with `files: []`), or it was found in Slack (`completed`, with no `files`: nothing more is posted
 * under the key, and its text is not known): remembered for REPLY_IDEMPOTENCY_TTL_MS.
 */
export function recordPostedReply(key: string, sessionId: string, posted: PostedReply, status: 'partial' | 'completed'): void {
  const now = Date.now()
  entries.set(key, { key, sessionId, status, createdAt: now, expiresAt: now + REPLY_IDEMPOTENCY_TTL_MS, posted: structuredClone(posted) })
  persist()
}

/** All of a keyed reply's text landed. Who posted it and when it expires stay as they were. */
export function completePostedReply(key: string): void {
  const entry = entries.get(key)
  if (entry?.status !== 'partial') return
  entry.status = 'completed'
  persist()
}

/** A keyed reply's file went (or may have: `unknown`), on a reply whose files are known. Who posted it and when it expires stay as they were. */
export function addPostedFile(key: string, file: PostedFile): void {
  const files = entries.get(key)?.posted?.files
  if (!files) return
  files.push({ ...file })
  persist()
}

/** The reply a key already posted, while it is remembered, and whether all of its text landed: a copy, so only the functions above change it. */
export function postedReply(key: string): { posted: PostedReply; text: PostedText } | undefined {
  prune()
  const e = entries.get(key)
  if (!e?.posted) return undefined
  return { posted: structuredClone(e.posted), text: !e.posted.files ? 'unknown' : e.status === 'partial' ? 'partial' : 'complete' }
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
