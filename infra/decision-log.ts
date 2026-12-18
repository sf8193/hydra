// decisions.jsonl: every decision a session asked the operator and how it closed, read whole on each use. app/decisions.ts writes it.
// Kept apart from app/ so a script can read it without a gateway.
import { appendFileSync, readFileSync } from 'fs'
import { join } from 'path'

export const DECISIONS_LOG = 'decisions.jsonl'
/** Options are lettered a-d: four buttons fit one row on every platform. */
export const LETTERS = ['a', 'b', 'c', 'd'] as const
export type Letter = typeof LETTERS[number]

/** Written once, after the card posted, so `messageId` is the card. `token`: the asking session's own, opaque, given back with the
 *  answer so it can tell whether its case moved on. */
type Posted = { id: string; session: string; thread: string; messageId: string; context?: string; token?: string; at: string }
/** A decision waiting on the operator, with 2 to 4 options and the session's pick, its guess at the operator's choice. `case`: the
 *  matter it belongs to (an incident, a ticket), across threads and sessions; `topic`: what about the case it asks. Both opaque to
 *  hydra, which only compares them: one case holds one open decision per topic. `expiresAt`: when hydra closes it unanswered
 *  (`expired`); absent, it waits until answered or voided. */
export type Asked = Posted & { event: 'asked'; case?: string; topic?: string; question: string; options: string[]; pick: Letter; expiresAt?: string }
/** A typed answer that rejects every option. */
export const NONE = 'none'
export type Choice = Letter | typeof NONE
/** `evidence`: what the platform says. A tap: who clicked, the option the button stands for, and when hydra handled it. A typed
 *  answer: the operator's message, its text as the platform holds it, and when it was sent. */
export type Evidence = { clickerId: string; text: string; at: string } | { operatorMessageId: string; text: string; at: string }
export type Answer = { event: 'closed'; id: string; how: 'tap' | 'typed'; choice: Choice; by: string; evidence: Evidence; at: string }
/** Written when a decision reaches its `expiresAt` unanswered: silence, never the operator's answer. An answer the operator gave
 *  before that time still outranks it. */
export type Expiry = { event: 'closed'; id: string; how: 'expired'; by: 'hydra'; evidence: { text: string; at: string }; at: string }
/** Written by the session in the decision's thread when its case moved on and the decision, or its answer, no longer stands. `by`:
 *  that session; `evidence.text`: its reason. Final: nothing after it counts. */
export type Voiding = { event: 'closed'; id: string; how: 'voided'; by: string; evidence: { text: string; at: string }; at: string }
export type Closed = Answer | Expiry | Voiding
export type Entry = Asked | Closed

/** The decision with this id. */
export const decisionOf = (log: Entry[], id: string): Asked | undefined => log.find((e): e is Asked => e.event === 'asked' && e.id === id)

/** Which close counts when a decision has several: the highest rank, and between two of one rank the newest evidence. So an operator's
 *  answer replaces another only if the operator gave it later, whatever order the lines were written in; an answer outranks hydra's
 *  closes (an expiry); and a void outranks everything. */
const RANK: Record<Closed['how'], number> = { expired: 0, tap: 1, typed: 1, voided: 2 }
/** The one definition of closed: the close that counts, by RANK. */
export function closedLine(log: Entry[], id: string): Closed | undefined {
  // A close of a kind this build does not know (a newer build wrote it) ranks with hydra's own closes: an answer still outranks it.
  const rank = (c: Closed) => RANK[c.how] ?? 0
  let counting: Closed | undefined
  for (const e of log) {
    if (e.event !== 'closed' || e.id !== id) continue
    if (!counting || rank(e) > rank(counting) || (rank(e) === rank(counting) && e.evidence.at > counting.evidence.at)) counting = e
  }
  return counting
}

/** Each line starts with its newline, so a line a crash cut short is followed by a whole one, never joined to it. A line that doesn't
 *  parse is such a cut-short write: it never happened, so it is skipped. */
export function readLog(stateDir: string): Entry[] {
  let text: string
  try { text = readFileSync(join(stateDir, DECISIONS_LOG), 'utf8') } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw e
  }
  return text.split('\n').flatMap(l => { try { return l ? [JSON.parse(l) as Entry] : [] } catch { return [] } })
}

export const appendLog = (stateDir: string, e: Entry) => appendFileSync(join(stateDir, DECISIONS_LOG), '\n' + JSON.stringify(e), { mode: 0o600 })

/** Whether silence has answered a decision by `at`: from its `expiresAt` on it is closed, whether or not the sweep has written the
 *  expiry yet. The one test of expiry, for a tap, a typed answer's message time, the sweep and the open list. */
export const expiredBy = (a: Asked, at: number): boolean => a.expiresAt !== undefined && Date.parse(a.expiresAt) <= at

/** Decisions still waiting on the operator, oldest first: asked, not closed, not past its expiry. The log alone decides; whether a
 *  session is in the thread is a matter of delivery (a notice no session can take is held for the next one, app/decision-notices.ts), never of being open. */
export function openDecisions(log: Entry[], now = Date.now()): Asked[] {
  return log.filter((e): e is Asked => e.event === 'asked' && !closedLine(log, e.id) && !expiredBy(e, now))
}

/** Only the closes this build knows as the operator's answers: a close a later build wrote (read after a revert) is never an answer. */
export const isAnswer = (c: Closed | undefined): c is Answer => c?.how === 'tap' || c?.how === 'typed'
