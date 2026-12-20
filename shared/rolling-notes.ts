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

/** The most session lines one rolling message holds: the most recently active ones, so it stays inside the shortest message a gateway takes. */
export const ROLLING_MAX_PEERS = 8

/** Which way a send went, from the thread's session: `received` (📨, from the peer) or `sent` (📤, to the peer). */
export type NoteDir = 'sent' | 'received'

/** A session a thread's rolling message has a line for: what has passed between it and the thread's session, and the latest of it. */
export type Peer = {
  key: string; name: string; emoji: string; url?: string
  sent: number; received: number
  at: number; dir: NoteDir; type: SendType; headline: string
}

/** What one send adds to a thread's rolling message. */
export type NoteEntry = { peer: Pick<Peer, 'key' | 'name' | 'emoji' | 'url'>; dir: NoteDir; type: SendType; headline: string; at: number }

/**
 * Where a send shows in a thread: as a line of its own (`"lines"`), folded into the rolling message (`"rolling"`), or nowhere. A progress send
 * shows nothing. A question is a send like any other: it is its peer's rolling line (❓ while it is the latest exchange, the answer once that comes).
 */
export function noteWhere(mode: SessionNotes, type: SendType): 'line' | 'fold' | 'none' {
  if (mode === 'off' || type === 'progress') return 'none'
  return mode === 'lines' ? 'line' : 'fold'
}

/**
 * The peers after one more send: the session's line counts it in its direction and shows its direction, kind and headline, and moves to the
 * end (the most recently active line is last, at the bottom). Past ROLLING_MAX_PEERS the least recently active is dropped from the top.
 */
export function foldPeer(peers: readonly Peer[], e: NoteEntry): Peer[] {
  const seen = peers.find(p => p.key === e.peer.key)
  const next: Peer = {
    ...e.peer,
    sent: (seen?.sent ?? 0) + (e.dir === 'sent' ? 1 : 0), received: (seen?.received ?? 0) + (e.dir === 'received' ? 1 : 0),
    at: e.at, dir: e.dir, type: e.type, headline: e.headline,
  }
  return [...peers.filter(p => p !== seen), next].slice(-ROLLING_MAX_PEERS)
}

/** A message id as a platform issues it: a Discord snowflake (digits) or a Slack ts (digits, a dot, digits). */
export const isMessageId = (id: unknown): id is string => typeof id === 'string' && /^\d+(\.\d+)?$/.test(id)

/** Whether message `a` was posted after `b`: snowflakes and Slack timestamps both grow with time, compared as numbers (never as floats: a snowflake is past 2^53). */
export function newerMessage(a: string, b: string): boolean {
  const [ai = '', af = ''] = a.split('.'), [bi = '', bf = ''] = b.split('.')
  const w = Math.max(af.length, bf.length)
  return BigInt(ai + af.padEnd(w, '0')) > BigInt(bi + bf.padEnd(w, '0'))
}
