import type { SendType } from './tool-definitions.js'

// What a thread shows of the sends between sessions (`[threads] session_notes`). The full text always reaches the recipient session; this is
// only the line the people watching a thread are given.
//   "rolling" (default)  one message per thread, rewritten in place, one line per session this one talks with
//   "lines"              one line per question or result, as before
//   "off"                no line

export const SESSION_NOTES = ['rolling', 'lines', 'off'] as const
export type SessionNotes = (typeof SESSION_NOTES)[number]
export const DEFAULT_SESSION_NOTES: SessionNotes = 'rolling'

/** The mark a line puts before its text for what kind of send it is. Progress is the sessions' own traffic and shows no line (`noteWhere`). */
export const TYPE_MARK: Record<SendType, string> = { progress: '', question: '❓ ', result: '✅ ' }

/** The most session lines one rolling message holds: the most recent ones, so it stays inside the shortest message a gateway takes. */
export const ROLLING_MAX_PEERS = 8

/** A session a thread's rolling message has a line for. */
export type Peer = { key: string; name: string; emoji: string; url?: string; count: number; at: number; type: SendType; headline: string }

/** What one send adds to a thread's rolling message. */
export type NoteEntry = { peer: Omit<Peer, 'count' | 'at' | 'type' | 'headline'>; type: SendType; headline: string; at: number }

/**
 * Where a send shows in a thread: as a line of its own (`"lines"`), folded into the rolling message (`"rolling"`), or nowhere. A progress send
 * shows nothing. A question is a send like any other: it is its peer's rolling line (❓ while it is the latest exchange, the answer once that comes).
 */
export function noteWhere(mode: SessionNotes, type: SendType): 'line' | 'fold' | 'none' {
  if (mode === 'off' || type === 'progress') return 'none'
  return mode === 'lines' ? 'line' : 'fold'
}

/** The peers after one more send: the session's line counts it and shows its kind and headline; a new session gets a line after the others. */
export function foldPeer(peers: readonly Peer[], e: NoteEntry): Peer[] {
  const seen = peers.find(p => p.key === e.peer.key)
  const next: Peer = { ...e.peer, count: (seen?.count ?? 0) + 1, at: e.at, type: e.type, headline: e.headline }
  return seen ? peers.map(p => p === seen ? next : p) : [...peers, next]
}

/** The peers a rolling message shows: the most recently heard from, in the order they first appeared. */
export function shownPeers(peers: readonly Peer[]): Peer[] {
  if (peers.length <= ROLLING_MAX_PEERS) return [...peers]
  const keep = new Set([...peers].sort((a, b) => b.at - a.at).slice(0, ROLLING_MAX_PEERS).map(p => p.key))
  return peers.filter(p => keep.has(p.key))
}
