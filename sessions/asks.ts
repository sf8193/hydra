// Asks: which sessions a session has asked a question (send_to_thread, type question) and is still waiting on.
//
// The fact is made where the send lands (noteSend, called from the send_to_thread route once the target's session took the
// message) and ends where its answer lands: a result or a question back from the target. It also ends with either session: every
// read and write drops the asks of a session that is gone and those to one, so a kill or a death ends it with nothing stored to clear.
//
// Held in memory only, like the reply guard's pending replies: a daemon restart forgets what was asked, and the session's own
// word stands again until it asks anew. An ask is a wait, not a promise, so nothing acts on it; it is only read.
import { occupied } from './occupancy.js'
import { registry } from './registry.js'
import { occupancy } from './session-reachability.js'
import { nowMs } from '../shared/clock.js'

/** asker's session id → (target's session id → when it asked). */
const asked = new Map<string, Map<string, number>>()

/** A message `from` sent to `to` was taken: a question asks it something (and answers any question `to` had put to `from`); a result answers one; a progress does neither. */
export function noteSend(from: string, to: string, type: string, now: number = nowMs()): void {
  // send_to_thread does not refuse a session's own name, and a session cannot wait on itself.
  if (from === to || (type !== 'question' && type !== 'result')) return
  prune()
  const back = asked.get(to)
  if (back?.delete(from) && !back.size) asked.delete(to)
  if (type !== 'question') return
  const mine = asked.get(from) ?? asked.set(from, new Map()).get(from)!
  mine.delete(to)   // asking again moves the ask to the end: the oldest ask is the one longest unanswered
  mine.set(to, now)
}

const here = (id: string): boolean => { const s = registry.get(id); return !!s && occupied(occupancy(s)) }

/** Forget the asks of a session that is gone, and the asks of any session to one that is: nothing waits on or for the dead. */
function prune(): void {
  for (const [from, mine] of asked) {
    if (!here(from)) { asked.delete(from); continue }
    for (const to of [...mine.keys()]) if (!here(to)) mine.delete(to)
    if (!mine.size) asked.delete(from)
  }
}

/** The sessions `sessionId` asked that have not answered and are still there, oldest ask first. */
export function asksOf(sessionId: string): { sessionId: string; since: number }[] {
  prune()
  const mine = asked.get(sessionId)
  if (!mine) return []
  return [...mine].map(([to, since]) => ({ sessionId: to, since })).sort((a, b) => a.since - b.since)
}

/** Who has asks open (tests). */
export const _askersForTesting = (): string[] => [...asked.keys()]

/** Forget everything asked (tests). */
export function _clearAsks(): void { asked.clear() }
