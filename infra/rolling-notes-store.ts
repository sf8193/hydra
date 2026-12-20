import { existsSync, readFileSync } from 'fs'
import { atomicWriteFileSync } from './atomic-write.js'
import { ROLLING_MAX_PEERS, isMessageId, type Peer } from '../shared/rolling-notes.js'

// Where each thread's rolling message stands (app/rolling-notes.ts), kept across a daemon restart so the same message goes on being edited.
// A build that does not know the file ignores it; this build starts empty without it, or with one it cannot read. The file of the build before this one (it also kept a `closes` map) is read as is.

/**
 * One thread's message and its lines (`at`: when the last line was noted; a build before this one read the file with an age limit).
 * `operatorAt`: the newest message the operator wrote there, which the message moves for; a build before this one ignores it.
 * `leftover`: older notes messages of the thread that could not be deleted yet (their thread was archived when a new one was posted); a build before this one ignores it.
 */
export type SavedRolling = { messageId: string; peers: Peer[]; at: number; leftover?: string[]; operatorAt?: string }

const isPeer = (p: unknown): p is Peer => {
  const o = p as Record<string, unknown> | null
  return !!o && typeof o.key === 'string' && typeof o.name === 'string' && typeof o.emoji === 'string' && typeof o.headline === 'string'
    && typeof o.sent === 'number' && typeof o.received === 'number' && typeof o.at === 'number'
    && (o.dir === 'sent' || o.dir === 'received') && (o.type === 'question' || o.type === 'result')
}

/** Every thread's message and lines in the file (however old: the app lets an entry go, not this); an entry that does not read right is left out, a key this build does not know is ignored, and a missing or unreadable file is none. */
export function loadRolling(path: string): Record<string, SavedRolling> {
  if (!existsSync(path)) return {}
  let doc: { threads?: Record<string, Partial<Record<keyof SavedRolling, unknown>>> }
  try { doc = JSON.parse(readFileSync(path, 'utf8')) } catch { return {} }
  const out: Record<string, SavedRolling> = {}
  for (const [threadId, e] of Object.entries(doc?.threads ?? {})) {
    if (!e || !isMessageId(e.messageId) || typeof e.at !== 'number') continue
    if (!Array.isArray(e.peers) || e.peers.length === 0 || e.peers.length > ROLLING_MAX_PEERS || !e.peers.every(isPeer)) continue
    const leftover = Array.isArray(e.leftover) ? e.leftover.filter(isMessageId) : []
    out[threadId] = { messageId: e.messageId, peers: e.peers, at: e.at, ...(leftover.length > 0 && { leftover }), ...(isMessageId(e.operatorAt) && { operatorAt: e.operatorAt }) }
  }
  return out
}

export function saveRolling(path: string, threads: Record<string, SavedRolling>): void {
  atomicWriteFileSync(path, JSON.stringify({ threads }, null, 1), 0o600)
}
