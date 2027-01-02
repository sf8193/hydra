import { readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from './config.js'
import { atomicWriteFileSync } from './util.js'
import { nowMs } from '../shared/clock.js'

export type IdempotencyEntry = {
  key: string
  sessionId: string
  status: 'pending' | 'spawned' | 'completed' | 'failed' | 'timed_out'
  createdAt: number
  expiresAt: number
}

const REGISTRY_PATH = join(STATE_DIR, 'idempotency.json')
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000
/** How long a `hydra deliver` key is remembered, unless the sender says (`--idempotency-ttl`). */
export const DELIVER_IDEMPOTENCY_TTL_MS = 15 * 60 * 1000

let entries: Map<string, IdempotencyEntry> = new Map()
/** Records an older build kept for its keyed Slack posts (they carry `posted`): never read here, kept on disk until they expire so a build put back still finds them. */
let olderPosts: IdempotencyEntry[] = []

function load(): void {
  try {
    if (existsSync(REGISTRY_PATH)) {
      const data = JSON.parse(readFileSync(REGISTRY_PATH, 'utf8')) as (IdempotencyEntry & { posted?: unknown })[]
      olderPosts = data.filter(e => e.posted !== undefined)
      entries = new Map(data.filter(e => e.posted === undefined).map(e => [e.key, e]))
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
  olderPosts = olderPosts.filter(e => e.expiresAt >= nowMs())
  atomicWriteFileSync(REGISTRY_PATH, JSON.stringify([...entries.values(), ...olderPosts], null, 2))
}

function prune(): void {
  const now = nowMs()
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
  const now = nowMs()
  entries.set(key, {
    key,
    sessionId,
    status: status ?? 'spawned',
    createdAt: now,
    expiresAt: now + (ttlMs ?? DEFAULT_TTL_MS),
  })
  persist()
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
