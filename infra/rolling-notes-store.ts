import { existsSync, readFileSync } from 'fs'
import { atomicWriteFileSync } from './atomic-write.js'
import { ROLLING_MAX_PEERS, isMessageId, type Peer } from '../shared/rolling-notes.js'

// Where each thread's rolling message stands (app/rolling-notes.ts), kept across a daemon restart so the same message goes on being edited.
// A build that does not know the file ignores it; this build starts empty without it, or with one it cannot read.

/** One thread's stretch: the message and the lines. */
export type SavedRolling = { messageId: string; peers: Peer[]; at: number }

/** A saved stretch untouched this long is dropped at the next load: its thread is not in use. */
export const SAVED_TTL_MS = 14 * 24 * 60 * 60 * 1000

const isPeer = (p: unknown): p is Peer => {
  const o = p as Record<string, unknown> | null
  return !!o && typeof o.key === 'string' && typeof o.name === 'string' && typeof o.emoji === 'string' && typeof o.headline === 'string'
    && typeof o.sent === 'number' && typeof o.received === 'number' && typeof o.at === 'number'
    && (o.dir === 'sent' || o.dir === 'received') && (o.type === 'question' || o.type === 'result')
}

/** Every thread's stretch in the file; an entry that does not read right is left out, and a missing or unreadable file is none. */
export function loadRolling(path: string, now: number): Record<string, SavedRolling> {
  if (!existsSync(path)) return {}
  let doc: { threads?: Record<string, Partial<SavedRolling>> }
  try { doc = JSON.parse(readFileSync(path, 'utf8')) } catch { return {} }
  const out: Record<string, SavedRolling> = {}
  for (const [threadId, e] of Object.entries(doc?.threads ?? {})) {
    if (!e || !isMessageId(e.messageId) || typeof e.at !== 'number' || now - e.at > SAVED_TTL_MS) continue
    if (!Array.isArray(e.peers) || e.peers.length === 0 || e.peers.length > ROLLING_MAX_PEERS || !e.peers.every(isPeer)) continue
    out[threadId] = { messageId: e.messageId, peers: e.peers, at: e.at }
  }
  return out
}

export function saveRolling(path: string, threads: Record<string, SavedRolling>): void {
  atomicWriteFileSync(path, JSON.stringify({ threads }, null, 1), 0o600)
}
