// decisions.jsonl: every decision a session asked the operator and how it closed, read whole on each use. app/decisions.ts writes
// decisions; app/config-proposals.ts and scripts/decision-misses.ts write `reviewed` lines. Kept apart from app/ so a schedule's check script can read it without a gateway.
import { appendFileSync, readFileSync, statSync } from 'fs'
import { join } from 'path'
import { nowMs } from '../shared/clock.js'

export const DECISIONS_LOG = 'decisions.jsonl'
/** Options are lettered a-d: four buttons fit one row on every platform. */
export const LETTERS = ['a', 'b', 'c', 'd'] as const
export type Letter = typeof LETTERS[number]

/** The kinds of decision, from the operator's most say to least: `ask`, the operator chooses among options; `confirm`, a prepared act
 *  behind one tap; `act`, the session acted on the operator's rule and reports it, and the operator may override. A rules file's
 *  ceiling (`[operator_rules] ask_only`, `confirm`) is the highest kind its rules may back. A kind is what the session chose to post;
 *  the log keeps the event: an ask and a confirm are `asked` lines (a question), an act is an `acted` line. Only the event is stored. */
export const KINDS = ['ask', 'confirm', 'act'] as const
export type Kind = typeof KINDS[number]

/** Written once, after the card posted, so `messageId` is the card. `rule`: the operator's rule the session relied on, its exact words,
 *  found once in one listed rules file. `ruleLine`: the whole line of that file the words were found on, so the measures count two
 *  quotes of one rule as one rule; absent when the rule was not found, and on a line written before it (then `rule` stands for it).
 *  `ruleFile`: that file's path, which the card names; absent where `ruleLine` is absent, and on a line written before it. `token`: the
 *  asking session's own, opaque, given back with the answer so it can tell whether its case moved on. */
type Posted = { id: string; session: string; thread: string; messageId: string; context?: string; token?: string; at: string }
/** A question (an ask or a confirm-first) waiting on the operator, with 2 to 4 options and the session's pick, its guess at the operator's choice.
 *  `kind` is absent on a line written before kinds: an ask. `rule` is required on a confirm. `case`: the matter the question belongs
 *  to (an incident, a ticket), across threads and sessions; `topic`: what about the case it asks. Both opaque to hydra, which only
 *  compares them: one case holds one open question per topic. (An act has neither: nothing waits on it, and a line written
 *  before that carries them, unread.) `expiresAt`: when hydra closes it unanswered (`expired`); absent, it waits until answered,
 *  voided or withdrawn. */
export type Asked = Posted & { event: 'asked'; kind?: 'ask' | 'confirm'; case?: string; topic?: string; question: string; options: string[]; pick: Letter; rule?: string; ruleLine?: string; ruleFile?: string; expiresAt?: string }
/** An act the session already did on a rule, reported with an Override button. Its own event, not an `asked` line: nothing waits on the
 *  operator, so no reader of what is asked (the open list, expiry, a case's open decision, answer_decision) meets it, and a build from
 *  before acts skips it and its closes whole. Its guess is that the operator lets it stand. `breach`: why its rule did not back an act
 *  (in no listed file, or in a file whose ceiling is lower). Hydra cannot undo an act it did not do, so it records and shows it, and
 *  it is a miss whatever the operator does. */
export type Acted = Posted & { event: 'acted'; did: string; rule?: string; ruleLine?: string; ruleFile?: string; breach?: string }
export type Decision = Asked | Acted
/** A typed answer that rejects every option: a learnable miss. */
export const NONE = 'none'
export type Choice = Letter | typeof NONE
/** `evidence`: what the platform says. A tap: who clicked, the option the button stands for, and when hydra handled it. A typed
 *  answer: the operator's message, its text as the platform holds it, and when it was sent. */
export type Evidence = { clickerId: string; text: string; at: string } | { operatorMessageId: string; text: string; at: string }
/** A tap on an option. `offered`: the why row the tap put on its card (whyOffer), when it put one. */
export type TapAnswer = { event: 'closed'; id: string; how: 'tap'; choice: Letter; by: string; evidence: Evidence; at: string; offered?: readonly WhyKind[] }
/** A typed answer: its words are in the thread, so it offers no why row. */
export type TypedAnswer = { event: 'closed'; id: string; how: 'typed'; choice: Choice; by: string; evidence: Evidence; at: string }
export type Answer = TapAnswer | TypedAnswer
/** Written when the decision's thread is destroyed, or decisions are turned off: the card's cleanup and the audit record. The open list reads
 *  the log alone, so this close is what takes the decision off it. A kill, a handoff or a crash writes none: the decision stays open for the next session.
 *  It is not the operator's: any answer the operator gave, typed or tapped, before or after the withdrawal, outranks it. */
export type Withdrawal = { event: 'closed'; id: string; how: 'withdrawn'; by: 'hydra'; evidence: { text: string; at: string }; at: string }
/** Written when a decision reaches its `expiresAt` unanswered: silence, never the operator's answer. An answer the operator gave
 *  before that time still outranks it. */
export type Expiry = { event: 'closed'; id: string; how: 'expired'; by: 'hydra'; evidence: { text: string; at: string }; at: string }
/** Written by the session in the decision's thread when its case moved on and the decision, or its answer, no longer stands. `by`:
 *  that session; `evidence.text`: its reason. Final: nothing after it counts, and the decision is in no rate. */
export type Voiding = { event: 'closed'; id: string; how: 'voided'; by: string; evidence: { text: string; at: string }; at: string }
/** The operator's Override on an act: a miss, and the session is told to reverse what it did. */
export type Override = { event: 'closed'; id: string; how: 'override'; by: string; evidence: { clickerId: string; text: string; at: string }; at: string; offered?: readonly WhyKind[] }
export type Closed = Answer | Withdrawal | Expiry | Voiding | Override
/** Misses a review has seen: cited by a proposed rule edit, or marked by hand. A miss is a decision whose guess did not hold (guessHeld). */
export type Reviewed = { event: 'reviewed'; ids: string[]; by: string; at: string }
/** Why the operator's choice was not the session's guess, in the operator's own tap on the closed card: optional, and only a tap
 *  writes it. `once`, this time only: no lesson, so the miss leaves the ones a review reads. `never`, never do this kind without
 *  asking: a review drafts the ask-only rule line; offered only on a confirm-first or an act, since an ask already asked (whyOffer).
 *  `other`, another reason, which the operator says in the thread. One per close: a second tap is refused. */
export const WHYS = ['once', 'never', 'other'] as const
export type WhyKind = typeof WHYS[number]
/** What the operator reads for each why: on the card's row and its footer. */
export const WHY_LABELS: Record<WhyKind, string> = { once: 'Not this time', never: 'Never this kind', other: 'Other reason…' }
/** The whys that carry a lesson: the session is told it, and the miss stays on the list a review reads. `once` carries none. */
export type Lesson = Exclude<WhyKind, 'once'>
export const isLesson = (w: WhyKind): w is Lesson => w !== 'once'
export type Why = { event: 'why'; id: string; why: WhyKind; by: string; at: string }
export type Entry = Asked | Acted | Closed | Reviewed | Why

/** The decision, ask or act, with this id. */
export const decisionOf = (log: Entry[], id: string): Decision | undefined => log.find((e): e is Decision => (e.event === 'asked' || e.event === 'acted') && e.id === id)

/** Which close counts when a decision has several: the highest rank, and between two of one rank the newest evidence. So an operator's
 *  answer replaces another only if the operator gave it later, whatever order the lines were written in; an answer outranks hydra's
 *  closes (a withdrawal, an expiry); and a void outranks everything. */
const RANK: Record<Closed['how'], number> = { withdrawn: 0, expired: 0, tap: 1, typed: 1, override: 1, voided: 2 }
/** The one definition of closed: the close that counts, by RANK. */
export function closedLine(log: Entry[], id: string): Closed | undefined {
  const rank = (c: Closed) => RANK[c.how]
  let counting: Closed | undefined
  for (const e of log) {
    if (e.event !== 'closed' || e.id !== id) continue
    if (!counting || rank(e) > rank(counting) || (rank(e) === rank(counting) && e.evidence.at > counting.evidence.at)) counting = e
  }
  return counting
}

/** The close that counts for a decision's why, the one definition the why tap, the card and the measures read: an ask's is the operator's
 *  answer (answerOf), so a void after it does not take the why away; an act's is the close that counts (an Override). */
export const whyCloseOf = (log: Entry[], d: Decision): Closed | undefined =>
  d.event === 'asked' ? answerOf(log, d.id) ?? closedLine(log, d.id) : closedLine(log, d.id)

/** What the operator said of a decision's miss, if a kind this build knows, given since the close that counts for a why (whyCloseOf): a
 *  why given before a later answer, whatever its choice, was said of a close that no longer counts, so it is dropped (the later close
 *  offers its own row, or none). */
export function whyOf(log: Entry[], id: string): WhyKind | undefined {
  const d = decisionOf(log, id)
  const since = d && whyCloseOf(log, d)?.at
  return since === undefined ? undefined : log.find((e): e is Why => e.event === 'why' && e.id === id && e.at >= since && (WHYS as readonly string[]).includes(e.why))?.why
}

/** The why row a tap or an Override puts on its card, decided once as the close is written and recorded on its line (`offered`): a
 *  close that makes the guess a miss (guessHeld, the one rule of a miss) offers one, a held guess none. Every other close (a typed
 *  answer, whose words are in the thread, an expiry, a void, a withdrawal) never calls this. `never` only where the session did not
 *  already ask: a confirm-first (a prepared act) or an act. */
export function whyOffer(d: Decision, c: TapAnswer | Override): readonly WhyKind[] {
  if (guessHeld([d, c], d) !== false) return []
  return d.event === 'acted' || d.kind === 'confirm' ? WHYS : WHYS.filter(w => w !== 'never')
}

/** The why row the close that counts put on its card, as its line records it: none for a close written before the row existed, or one
 *  that offered none. A why value this build does not know is left out. */
export const whyRow = (c: Closed | undefined): readonly WhyKind[] =>
  (offersWhy(c) ? c.offered ?? [] : []).filter(w => (WHYS as readonly string[]).includes(w))
/** The closes that may carry a why row: a tap and an Override. */
export const offersWhy = (c: Closed | undefined): c is TapAnswer | Override => c?.how === 'tap' || c?.how === 'override'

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

/** The decisions asked and the ids closed, kept in memory per state folder so a board build reads no file: built from the log once, kept up to
 *  date by `appendLog`, and rebuilt only when the file changed underneath (another process wrote it, or it was replaced), which its
 *  size, modification time and inode show. The log is never trimmed, so reading it whole on every build would grow with every decision ever asked. */
type Index = { sig: string; asked: Asked[]; closed: Set<string> }
const indexes = new Map<string, Index>()
let indexBuilds = 0
const sigOf = (stateDir: string): string => {
  try { const st = statSync(join(stateDir, DECISIONS_LOG)); return `${st.ino}:${st.size}:${st.mtimeMs}` } catch { return 'none' }
}
const indexIn = (ix: Index, e: Entry): void => { if (e.event === 'asked') ix.asked.push(e); else if (e.event === 'closed') ix.closed.add(e.id) }
function indexOf(stateDir: string): Index {
  const sig = sigOf(stateDir), have = indexes.get(stateDir)
  if (have && have.sig === sig) return have
  const ix: Index = { sig, asked: [], closed: new Set() }
  for (const e of readLog(stateDir)) indexIn(ix, e)
  indexBuilds++
  indexes.set(stateDir, ix)
  return ix
}
/** The decisions waiting on the operator now, oldest first: the same set `openDecisions` finds in the whole log, from the index. The cards are the
 *  index's own objects, not copies: a reader does not change one. */
export const openCards = (stateDir: string, now = nowMs()): Asked[] => { const ix = indexOf(stateDir); return ix.asked.filter(a => !ix.closed.has(a.id) && !expiredBy(a, now)) }
/** How many times the log was read to build an index: a test reads it to see that a build with nothing changed reads nothing. */
export const _indexBuildsForTesting = (): number => indexBuilds
export const _forgetIndexesForTesting = (): void => { indexes.clear() }

export function appendLog(stateDir: string, e: Entry): void {
  const have = indexes.get(stateDir), fresh = have !== undefined && have.sig === sigOf(stateDir)
  appendFileSync(join(stateDir, DECISIONS_LOG), '\n' + JSON.stringify(e), { mode: 0o600 })
  if (have && fresh) { indexIn(have, e); have.sig = sigOf(stateDir) } else indexes.delete(stateDir)
}

/** Whether silence has answered a decision by `at`: from its `expiresAt` on it is closed, whether or not the sweep has written the
 *  expiry yet. The one test of expiry, for a tap, a typed answer's message time, the sweep and the open list. */
export const expiredBy = (a: Asked, at: number): boolean => a.expiresAt !== undefined && Date.parse(a.expiresAt) <= at

/** Decisions still waiting on the operator, oldest first: asked (an act is done already), not closed, not past its expiry. The log alone
 *  decides; whether a session is in the thread is a matter of delivery (a notice no session can take is held for the next one, app/decision-notices.ts), never of being open. */
export function openDecisions(log: Entry[], now = nowMs()): Asked[] {
  return log.filter((e): e is Asked => e.event === 'asked' && !closedLine(log, e.id) && !expiredBy(e, now))
}

/** Only the closes this build knows as the operator's answers: a close a later build wrote (read after a revert) is never an answer. */
export const isAnswer = (c: Closed | undefined): c is Answer => c?.how === 'tap' || c?.how === 'typed'

/** The operator's answer to an ask, whatever closed it after: the newest tap or typed answer. A void ends the decision (closedLine) but
 *  not what the operator chose, so the measures still read it. */
export function answerOf(log: Entry[], id: string): Answer | undefined {
  let answer: Answer | undefined
  for (const e of log) if (e.event === 'closed' && e.id === id && isAnswer(e) && (!answer || e.evidence.at >= answer.evidence.at)) answer = e
  return answer
}

/** Whether the session's guess held, the one rule every rate reads: on an ask or a confirm, whether the operator chose its pick, even
 *  if the session voided it after; on an act, whether the operator let it stand. Undefined when there is nothing to count: an ask the
 *  operator never answered (open, expired or voided unanswered), or an act withdrawn (its thread destroyed or decisions turned off, so no Override was left to
 *  tap). An act outside its rule is a miss regardless. */
export function guessHeld(log: Entry[], d: Decision): boolean | undefined {
  if (d.event === 'acted') { const c = closedLine(log, d.id); return d.breach ? false : !c ? true : c.how === 'override' ? false : undefined }
  const a = answerOf(log, d.id)
  return a ? a.choice === d.pick : undefined
}

/** How many reported acts were outside their rule: each a miss whatever the operator did, counted apart so it is seen after its card
 *  scrolls away. */
export const outsideRule = (log: Entry[]): number => log.filter(e => e.event === 'acted' && e.breach).length

/** A count of guesses: `held` of `of` held (guessHeld). */
export type Held = { held: number; of: number }
/** The measures the brief asks the operator to read together: success is fewer asks while overrides stay low, and the rate of held guesses alone
 *  misleads. All derived from the log, every count through guessHeld or closedLine. `weeks`: decisions posted by kind in the 7 days up
 *  to `now`, and the 7 before, so the trend shows. `held`: guesses held by kind. `byHow`: an ask's or a confirm's, by how the operator
 *  answered (a typed answer's letter is the session's reading of the operator's words, so it is shown apart). `overridden`: acts the operator overrode, of those
 *  guessHeld judges (so not one withdrawn (its thread destroyed, or decisions turned off), unless it was outside its rule and a miss regardless). `byRule`: guesses held per rule cited, by the line it is on (`ruleLine`, else its
 *  words). `expired`, `voided`: closes that count, of each. `outside`: acts outside their rule. `toAnswer`: the median time from an ask
 *  or a confirm to the operator's answer that counts (isAnswer: a tap or a typed reply, by its evidence's time), and of how many;
 *  absent with none. A decision of a kind this build does not
 *  know (written by a newer one) is in no measure: its meaning is not this build's to count. */
export type DecisionMeasures = {
  weeks: [Record<Kind, number>, Record<Kind, number>]
  held: Record<Kind, Held>
  byHow: Partial<Record<Answer['how'], Held>>
  overridden: Held
  byRule: Map<string, Held>
  /** Misses the operator said why on, by why (whyOf), of `whyAsked`: the closes whose line records a why row offered (whyRow). */
  why: Record<WhyKind, number>
  whyAsked: number
  expired: number
  voided: number
  outside: number
  toAnswer?: { median: number; of: number }
}
const WEEK_MS = 7 * 86_400_000
/** A decision's kind, or undefined for a kind this build does not know. */
function kindOf(d: Decision): Kind | undefined {
  const k: string = d.event === 'acted' ? 'act' : d.kind ?? 'ask'
  return (KINDS as readonly string[]).includes(k) ? k as Kind : undefined
}
/** The middle of `ns`, or the mean of the two middles. `ns` is not empty. */
function median(ns: number[]): number {
  const s = [...ns].sort((a, b) => a - b), mid = s.length >> 1
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}
export function decisionMeasures(log: Entry[], now: number): DecisionMeasures {
  const zero = <T>(f: () => T) => Object.fromEntries(KINDS.map(k => [k, f()])) as Record<Kind, T>
  const m: DecisionMeasures = { weeks: [zero(() => 0), zero(() => 0)], held: zero(() => ({ held: 0, of: 0 })), byHow: {}, overridden: { held: 0, of: 0 }, byRule: new Map(), why: { once: 0, never: 0, other: 0 }, whyAsked: 0, expired: 0, voided: 0, outside: outsideRule(log) }
  const waits: number[] = []
  for (const d of log) {
    if (d.event !== 'asked' && d.event !== 'acted') continue
    const kind = kindOf(d)
    if (!kind) continue
    const age = now - Date.parse(d.at)
    if (age >= 0 && age < 2 * WEEK_MS) m.weeks[age < WEEK_MS ? 0 : 1][kind]++
    const closed = closedLine(log, d.id)
    if (closed?.how === 'expired') m.expired++
    if (closed?.how === 'voided') m.voided++
    // What the operator chose still counts after a void (guessHeld), so the rates read the answer, not the close that outranks it.
    const c = whyCloseOf(log, d)
    if (isAnswer(c)) waits.push(Date.parse(c.evidence.at) - Date.parse(d.at))
    const held = guessHeld(log, d)
    if (held === undefined) continue
    if (whyRow(c).length) {
      m.whyAsked++
      const why = whyOf(log, d.id)
      if (why) m.why[why]++
    }
    // The acts guessHeld can judge, and of those the ones the operator overrode: the rate counts what every other rate counts.
    if (d.event === 'acted') { m.overridden.of++; if (c?.how === 'override') m.overridden.held++ }
    const how = isAnswer(c) ? [m.byHow[c.how] ??= { held: 0, of: 0 }] : []
    const key = d.ruleLine ?? d.rule
    const rule = key ? [m.byRule.get(key) ?? m.byRule.set(key, { held: 0, of: 0 }).get(key)!] : []
    for (const n of [m.held[kind], ...how, ...rule]) { n.of++; if (held) n.held++ }
  }
  if (waits.length) m.toAnswer = { median: median(waits), of: waits.length }
  return m
}

/** Decisions whose guess did not hold (an answer other than the pick, an overridden act, an act outside its rule), that no `reviewed`
 *  line names yet and that the operator did not call a one-off (`once`). A one-off speaks of the operator's preference, not of the
 *  rule: an act outside its rule stays, with its `once`. `why`: what the operator said of it, when they did. */
export type Miss = ({ decision: Asked; closed: Answer } | { decision: Acted; closed: Closed | undefined }) & { why?: WhyKind }
/** A miss in one line, as the operator reads it when a rules edit cites it: the question and what they answered, or the act and what happened to it. */
export function missLine(m: Miss): string {
  const one = (t: string) => t.replace(/\s+/g, ' ').trim()
  if (m.decision.event === 'acted') return `${m.decision.id}: "${one(m.decision.did)}", ${m.closed?.how === 'override' ? 'which you overrode' : 'done outside its rule'}`
  const { decision: d, closed } = m as { decision: Asked; closed: Answer }
  const option = (c: Choice) => c === NONE ? 'none of the options' : `"${one(d.options[LETTERS.indexOf(c)] ?? c)}"`
  return `${d.id}: "${one(d.question)}", you answered ${option(closed.choice)}, not the pick ${option(d.pick)}`
}
export function unreviewedMisses(stateDir: string): Miss[] {
  const log = readLog(stateDir)
  const reviewed = new Set(log.flatMap(e => e.event === 'reviewed' ? e.ids : []))
  return log.flatMap(d => {
    if ((d.event !== 'asked' && d.event !== 'acted') || reviewed.has(d.id) || guessHeld(log, d) !== false) return []
    const why = whyOf(log, d.id)
    return why && !isLesson(why) && !(d.event === 'acted' && d.breach) ? [] : [{ decision: d, closed: whyCloseOf(log, d), ...(why && { why }) } as Miss]
  })
}
