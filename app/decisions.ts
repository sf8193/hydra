// `decision`: a session asks the operator to choose, as fields instead of prose. Hydra posts it in the session's own thread with one
// button per option and records it as open; an operator's click records the answer and tells the session. The log is the one owner of
// whether a decision is open: it survives a daemon restart, and it is what an inbox or a model of the operator will later read.
// A typed answer in the thread ("1a") does not close it; only a click does.
import { randomBytes } from 'crypto'
import { appendFileSync, readFileSync } from 'fs'
import { join } from 'path'
import { STATE_DIR, gateway } from '../infra/config.js'
import { safeSend } from '../infra/util.js'
import { operatorIds } from '../sessions/access.js'
import { registry } from '../sessions/registry.js'
import type { ButtonClick, ButtonDef } from '../gateways/gateway.js'
import { toThread } from './targets.js'

export const DECISIONS_LOG = 'decisions.jsonl'
/** Options are lettered a-d: four buttons fit one row on every platform. */
const LETTERS = ['a', 'b', 'c', 'd'] as const
const CLICK_RE = /^decision:([0-9a-f]{10}):([a-d])$/

/** `precedents`: ids of past answered decisions shown with this one as the operator's earlier rulings. */
export type Asked = { event: 'asked'; id: string; session: string; thread: string; question: string; context?: string; options: string[]; pick: string; at: string; precedents?: string[] }
export type Answered = { event: 'answered'; id: string; choice: string; by: string; at: string }
/** Recorded before the post, so a click that beats the post's return finds it; `unposted` closes one whose post failed. */
type Unposted = { event: 'unposted'; id: string }
type Entry = Asked | Answered | Unposted

function readLog(stateDir: string): Entry[] {
  let text = ''
  try { text = readFileSync(join(stateDir, DECISIONS_LOG), 'utf8') } catch { return [] }
  // A line cut short by a crash mid-append is skipped, so it closes nothing and blocks no other decision.
  return text.split('\n').flatMap(l => { try { return [JSON.parse(l) as Entry] } catch { return [] } })
}

const append = (stateDir: string, e: Entry) => appendFileSync(join(stateDir, DECISIONS_LOG), JSON.stringify(e) + '\n', { mode: 0o600 })

/** A past decision and the operator's answer to it. */
export type Precedent = { asked: Asked; choice: string }

// The past question goes in a code span: a mention in it pinged once when it was asked, and must not ping again on every replay.
const ruling = (p: Precedent) => `\`${p.asked.question.replace(/`/g, "'")}\` → you picked (${p.choice}) ${p.asked.options[LETTERS.indexOf(p.choice as typeof LETTERS[number])]}`

export function decisionMessage(a: Asked, before: Precedent[] = []): string {
  return [
    `🧭 **Decision** \`${a.id}\`: ${a.question}`,
    ...(a.context ? [a.context] : []),
    ...a.options.map((o, i) => `(${LETTERS[i]}) ${o}`),
    `[my pick: ${a.pick}]`,
    ...before.map(p => `_Before:_ ${ruling(p)}`),
  ].join('\n')
}

const PRECEDENT_MAX = 2
const PRECEDENT_MIN_OVERLAP = 0.25
const words = (t: string) => new Set(t.toLowerCase().match(/[a-z0-9]{4,}/g) ?? [])

/** The operator's answered decisions closest to `question`, most similar first.
 *  ponytail: word overlap (Jaccard on words of 4+ letters); swap for embeddings if it misses rephrased questions. */
export function precedentsFor(question: string, log: Entry[]): Precedent[] {
  const q = words(question)
  const choice = new Map(log.flatMap(e => e.event === 'answered' ? [[e.id, e.choice] as const] : []))
  return log
    .flatMap(e => e.event === 'asked' && choice.has(e.id) ? [{ asked: e, choice: choice.get(e.id)! }] : [])
    .map(p => { const w = words(p.asked.question); const shared = [...q].filter(x => w.has(x)).length; return { p, score: shared / (q.size + w.size - shared || 1) } })
    .filter(x => x.score >= PRECEDENT_MIN_OVERLAP)
    .sort((x, y) => y.score - x.score)
    .slice(0, PRECEDENT_MAX)
    .map(x => x.p)
}

/** Posts the decision in the caller's own thread and records it as open. Returns the tool's answer text; throws what the session got wrong. */
export async function askDecision(callerSessionId: string | undefined, args: { question: string; options: string[]; pick: string; context?: string }, stateDir = STATE_DIR, now = Date.now()): Promise<string> {
  const caller = callerSessionId ? registry.get(callerSessionId) : undefined
  if (!caller) throw new Error('decision: only a session with its own thread can ask one')
  const options = args.options.map(o => o.trim()).filter(Boolean)
  if (options.length < 2 || options.length > LETTERS.length) throw new Error(`decision: give 2 to ${LETTERS.length} options; got ${options.length}`)
  const pick = args.pick.trim().toLowerCase()
  if (!LETTERS.slice(0, options.length).includes(pick as typeof LETTERS[number])) throw new Error(`decision: pick is one of ${LETTERS.slice(0, options.length).join(', ')}`)
  const question = args.question.trim()
  const before = precedentsFor(question, readLog(stateDir))
  const a: Asked = { event: 'asked', id: randomBytes(5).toString('hex'), session: caller.tmuxName, thread: caller.threadId, question, ...(args.context?.trim() && { context: args.context.trim() }), options, pick, at: new Date(now).toISOString(), ...(before.length && { precedents: before.map(p => p.asked.id) }) }
  const text = decisionMessage(a, before)
  // One message, so the buttons sit under the question: a longer one would be chunked and the buttons go on the last chunk only.
  if (text.length > gateway.maxMessageLength) throw new Error(`decision: ${text.length} characters; one message holds ${gateway.maxMessageLength}. Shorten the question, context or options`)
  const buttons: ButtonDef[] = options.map((_, i) => ({ id: `decision:${a.id}:${LETTERS[i]}`, label: `(${LETTERS[i]})`, style: LETTERS[i] === pick ? 'success' : 'secondary' }))
  append(stateDir, a)
  const sent = await safeSend(a.thread, text, { buttons })
  if (!sent.length) {
    append(stateDir, { event: 'unposted', id: a.id })
    throw new Error('decision: the message could not be posted; nothing is open')
  }
  return `decision ${a.id} posted; the operator's click comes back to you as a message${before.length ? `. The operator's earlier rulings on similar questions, shown with it: ${before.map(ruling).join('; ')}` : ''}`
}

/** Decisions still waiting on the operator, oldest first: asked, and neither answered nor unposted. */
export function openDecisions(stateDir = STATE_DIR): Asked[] {
  const log = readLog(stateDir)
  const closed = new Set(log.filter(e => e.event !== 'asked').map(e => e.id))
  return log.filter((e): e is Asked => e.event === 'asked' && !closed.has(e.id))
}

/** How often the operator chose the asking session's own pick: how often auto-accepting it would have matched the answer. The card
 *  shows the pick, so this counts agreement with the pick in view, not the operator's unprompted choice. */
export function pickAgreement(stateDir = STATE_DIR): { agreed: number; answered: number } {
  const log = readLog(stateDir)
  const pick = new Map(log.flatMap(e => e.event === 'asked' ? [[e.id, e.pick] as const] : []))
  const answers = log.filter((e): e is Answered => e.event === 'answered' && pick.has(e.id))
  return { agreed: answers.filter(e => e.choice === pick.get(e.id)).length, answered: answers.length }
}

export type DecisionClick =
  | { kind: 'not-ours' }
  | { kind: 'refuse'; text: string }
  | { kind: 'answer'; asked: Asked; choice: string }

/** What a click means, from the log alone: only the operator answers, and only an open decision. */
export function decideDecisionClick(customId: string, userId: string, operators: string[], log: Entry[]): DecisionClick {
  const m = CLICK_RE.exec(customId)
  if (!m) return { kind: 'not-ours' }
  if (!operators.includes(userId)) return { kind: 'refuse', text: "Only hydra.toml's operator answers a decision." }
  const asked = log.find((e): e is Asked => e.event === 'asked' && e.id === m[1])
  if (!asked) return { kind: 'refuse', text: 'hydra has no record of this decision.' }
  if (log.some(e => e.event !== 'asked' && e.id === m[1])) return { kind: 'refuse', text: 'This decision is already answered.' }
  return { kind: 'answer', asked, choice: m[2] }
}

export async function decisionClick(click: ButtonClick, stateDir = STATE_DIR, now = Date.now()): Promise<void> {
  try {
    if (!CLICK_RE.test(click.customId)) return
    const d = decideDecisionClick(click.customId, click.userId, operatorIds(), readLog(stateDir))
    if (d.kind === 'not-ours') return
    if (d.kind === 'refuse') return await click.respond(d.text)
    // Recorded before any await, so a second click reads it as answered.
    append(stateDir, { event: 'answered', id: d.asked.id, choice: d.choice, by: click.userId, at: new Date(now).toISOString() })
    const option = d.asked.options[LETTERS.indexOf(d.choice as typeof LETTERS[number])]
    // The session is told first: the message edit below is only what the operator sees, and may fail on its own.
    const r = await toThread(d.asked.thread, `The operator picked (${d.choice}) on decision ${d.asked.id} ("${d.asked.question}"): ${option}`, { initiator: 'decision', source: 'decision', queue: true }, false)
    await click.clearButtons(`${click.messageContent}\n✅ <@${click.userId}> picked (${d.choice})${r.ok ? '' : `. ⚠️ ${d.asked.session} could not be told: ${r.reason}`}`)
  } catch (e) {
    process.stderr.write(`daemon: decision click ${click.customId}: ${(e as Error).message}\n`)
  }
}
