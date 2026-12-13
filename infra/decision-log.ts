// decisions.jsonl: every decision a session asked the operator and how it closed, read whole on each use. app/decisions.ts writes
// decisions; app/config-proposals.ts and scripts/decision-misses.ts write `reviewed` lines. Kept apart from app/ so a schedule's check script can read it without a gateway.
import { appendFileSync, readFileSync } from 'fs'
import { join } from 'path'

export const DECISIONS_LOG = 'decisions.jsonl'
/** Options are lettered a-d: four buttons fit one row on every platform. */
export const LETTERS = ['a', 'b', 'c', 'd'] as const
export type Letter = typeof LETTERS[number]

/** Written once, after the card posted, so `messageId` is the card. `rule`: the operator's rule the pick relied on; never shown. */
export type Asked = { event: 'asked'; id: string; session: string; thread: string; messageId: string; question: string; context?: string; options: string[]; pick: Letter; rule?: string; at: string }
/** A typed answer that rejects every option: a learnable miss. */
export const NONE = 'none'
export type Choice = Letter | typeof NONE
/** `evidence`: what the platform says. A tap: who clicked, the option the button stands for, and when hydra handled it. A typed
 *  answer: the operator's message, its text as the platform holds it, and when it was sent. */
export type Evidence = { clickerId: string; text: string; at: string } | { operatorMessageId: string; text: string; at: string }
export type Closed = { event: 'closed'; id: string; how: 'tap' | 'typed'; choice: Choice; by: string; evidence: Evidence; at: string }
/** Misses a review has seen: cited by a proposed rule edit, or marked by hand. A miss is a closed decision whose choice was not the pick. */
export type Reviewed = { event: 'reviewed'; ids: string[]; by: string; at: string }
export type Entry = Asked | Closed | Reviewed

/** The one definition of closed: the decision's `closed` line with the newest evidence, so an answer replaces another only if the
 *  operator gave it later, whatever order the lines were written in. */
export function closedLine(log: Entry[], id: string): Closed | undefined {
  let counting: Closed | undefined
  for (const e of log) if (e.event === 'closed' && e.id === id && (!counting || e.evidence.at > counting.evidence.at)) counting = e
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

/** Decisions still waiting on the operator, oldest first. */
export function openDecisions(stateDir: string): Asked[] {
  const log = readLog(stateDir)
  return log.filter((e): e is Asked => e.event === 'asked' && !closedLine(log, e.id))
}

/** How often the session's pick, its guess at what the operator would choose, was what the operator chose, for each way of answering. */
export function pickHits(stateDir: string): Partial<Record<Closed['how'], { hits: number; answered: number }>> {
  const log = readLog(stateDir)
  const out: Partial<Record<Closed['how'], { hits: number; answered: number }>> = {}
  for (const a of log) {
    if (a.event !== 'asked') continue
    const c = closedLine(log, a.id)
    if (!c) continue
    const n = out[c.how] ??= { hits: 0, answered: 0 }
    n.answered++
    if (c.choice === a.pick) n.hits++
  }
  return out
}

/** Closed decisions whose choice was not the session's pick, that no `reviewed` line names yet. */
export function unreviewedMisses(stateDir: string): Array<{ asked: Asked; closed: Closed }> {
  const log = readLog(stateDir)
  const reviewed = new Set(log.flatMap(e => e.event === 'reviewed' ? e.ids : []))
  return log.flatMap(a => {
    if (a.event !== 'asked' || reviewed.has(a.id)) return []
    const c = closedLine(log, a.id)
    return c && c.choice !== a.pick ? [{ asked: a, closed: c }] : []
  })
}
