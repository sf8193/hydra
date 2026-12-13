// decisions.jsonl: every decision a session asked the operator and how it closed, read whole on each use. app/decisions.ts writes
// decisions; app/config-proposals.ts and scripts/decision-misses.ts write `reviewed` lines. Kept apart from app/ so a schedule's check script can read it without a gateway.
import { appendFileSync, readFileSync } from 'fs'
import { join } from 'path'

export const DECISIONS_LOG = 'decisions.jsonl'
/** Options are lettered a-d: four buttons fit one row on every platform. */
export const LETTERS = ['a', 'b', 'c', 'd'] as const
export type Letter = typeof LETTERS[number]

/** Written once, after the card posted, so `messageId` is the card. `rule`: the operator's rule the pick relied on; never shown.
 *  `case`: the matter the decision belongs to (an incident, a ticket), across threads and sessions; `topic`: what about the case it
 *  asks. Both opaque to hydra, which only compares them: one case holds one open decision per topic. */
/** `token`: the asking session's own, opaque, given back with the answer so it can tell whether its case moved on since it asked.
 *  `expiresAt`: when hydra closes the decision unanswered (`expired`); absent, it waits until answered, voided or withdrawn. */
export type Asked = { event: 'asked'; id: string; session: string; thread: string; messageId: string; case?: string; topic?: string; question: string; context?: string; options: string[]; pick: Letter; rule?: string; token?: string; expiresAt?: string; at: string }
/** A typed answer that rejects every option: a learnable miss. */
export const NONE = 'none'
export type Choice = Letter | typeof NONE
/** `evidence`: what the platform says. A tap: who clicked, the option the button stands for, and when hydra handled it. A typed
 *  answer: the operator's message, its text as the platform holds it, and when it was sent. */
export type Evidence = { clickerId: string; text: string; at: string } | { operatorMessageId: string; text: string; at: string }
export type Answer = { event: 'closed'; id: string; how: 'tap' | 'typed'; choice: Choice; by: string; evidence: Evidence; at: string }
/** Written when the session in the decision's thread is killed on purpose: the audit record and the card's cleanup. The kill already
 *  closed the decision by leaving the thread without a session; this keeps it off the open list if a new session takes the thread.
 *  It is not the operator's: any answer the operator gave, typed or tapped, before or after the kill, outranks it. */
export type Withdrawal = { event: 'closed'; id: string; how: 'withdrawn'; by: 'hydra'; evidence: { text: string; at: string }; at: string }
/** Written when a decision reaches its `expiresAt` unanswered: silence, never the operator's answer. An answer the operator gave
 *  before that time still outranks it. */
export type Expiry = { event: 'closed'; id: string; how: 'expired'; by: 'hydra'; evidence: { text: string; at: string }; at: string }
/** Written by the session in the decision's thread when its case moved on and the decision, or its answer, no longer stands. `by`:
 *  that session; `evidence.text`: its reason. Final: nothing after it counts, and the decision is in no count. */
export type Voiding = { event: 'closed'; id: string; how: 'voided'; by: string; evidence: { text: string; at: string }; at: string }
export type Closed = Answer | Withdrawal | Expiry | Voiding
/** Misses a review has seen: cited by a proposed rule edit, or marked by hand. A miss is a closed decision whose choice was not the pick. */
export type Reviewed = { event: 'reviewed'; ids: string[]; by: string; at: string }
export type Entry = Asked | Closed | Reviewed

/** Which close counts when a decision has several: the highest rank, and between two of one rank the newest evidence. So an operator's
 *  answer replaces another only if the operator gave it later, whatever order the lines were written in; an answer outranks hydra's
 *  closes (a withdrawal, an expiry); and a void outranks everything. */
const RANK: Record<Closed['how'], number> = { withdrawn: 0, expired: 0, tap: 1, typed: 1, voided: 2 }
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

/** Decisions still waiting on the operator, oldest first: not closed, not past their expiry, and a session is in the thread to act on
 *  the answer. A thread that lost its session any way hydra did not see (deleted by hand, say) leaves nothing open. */
export function openDecisions(stateDir: string, hasSession: (thread: string) => boolean, now = Date.now()): Asked[] {
  const log = readLog(stateDir)
  return log.filter((e): e is Asked => e.event === 'asked' && !closedLine(log, e.id) && !expiredBy(e, now) && hasSession(e.thread))
}

/** Only the closes this build knows as the operator's answers: a close a later build wrote (read after a revert) is never an answer. */
export const isAnswer = (c: Closed | undefined): c is Answer => c?.how === 'tap' || c?.how === 'typed'
/** The operator's answer to a decision, if the counting close is one. */
const answerOf = (log: Entry[], id: string): Answer | undefined => { const c = closedLine(log, id); return isAnswer(c) ? c : undefined }

/** How often the session's pick, its guess at what the operator would choose, was what the operator chose, for each way of answering. */
export function pickHits(stateDir: string): Partial<Record<Answer['how'], { hits: number; answered: number }>> {
  const log = readLog(stateDir)
  const out: Partial<Record<Answer['how'], { hits: number; answered: number }>> = {}
  for (const a of log) {
    if (a.event !== 'asked') continue
    const c = answerOf(log, a.id)
    if (!c) continue
    const n = out[c.how] ??= { hits: 0, answered: 0 }
    n.answered++
    if (c.choice === a.pick) n.hits++
  }
  return out
}

/** Closed decisions whose choice was not the session's pick, that no `reviewed` line names yet. */
export function unreviewedMisses(stateDir: string): Array<{ asked: Asked; closed: Answer }> {
  const log = readLog(stateDir)
  const reviewed = new Set(log.flatMap(e => e.event === 'reviewed' ? e.ids : []))
  return log.flatMap(a => {
    if (a.event !== 'asked' || reviewed.has(a.id)) return []
    const c = answerOf(log, a.id)
    return c && c.choice !== a.pick ? [{ asked: a, closed: c }] : []
  })
}
