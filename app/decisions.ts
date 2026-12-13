// `decision`: a session asks the operator to choose, as fields instead of prose. Hydra posts a card in the session's own thread with one
// button per option (the session's guess at the operator's pick in green) and records the decision once the card is up; the
// operator's tap records the answer and tells the session. The record in decisions.json is the one owner of a decision's state.
import { randomBytes } from 'crypto'
import { STATE_DIR, gateway } from '../infra/config.js'
import { safeSend } from '../infra/util.js'
import { operatorIds } from '../sessions/access.js'
import { registry } from '../sessions/registry.js'
import type { ButtonClick, ButtonDef } from '../gateways/gateway.js'
import { toThread } from './targets.js'
import { LETTERS, optionOf, readDecisions, writeDecisions, type Decision, type Letter } from '../infra/decision-store.js'

const CLICK_RE = /^decision:([0-9a-f]{10}):([a-d])$/
/** Room kept on a card for the line a tap adds, which is the only place the operator sees the outcome. */
const OUTCOME_ROOM = 300

/** An option as its button shows it: whole, or cut to the platform's label limit, by code point. */
export const label = (o: string) => { const cps = [...o]; return cps.length > gateway.maxButtonLabel ? `${cps.slice(0, gateway.maxButtonLabel - 1).join('')}…` : o }

/** The card: the question, its context, and the options listed above the buttons only when one is too long for its button. No id or
 *  bold: the id is the session's, and button messages render no markdown bold on every platform. */
export function decisionMessage(d: Pick<Decision, 'question' | 'context' | 'options'>): string {
  return [
    `🧭 ${d.question}`,
    ...(d.context ? [d.context] : []),
    ...(d.options.some(o => label(o) !== o) ? d.options.map((o, i) => `(${LETTERS[i]}) ${o}`) : []),
  ].join('\n')
}

/** `decision`: posts the card in the caller's own thread, then records the decision with the card's message id. Throws what the
 *  session got wrong. */
export async function askDecision(callerSessionId: string | undefined, args: { question: string; options: string[]; pick: string; rule?: string; context?: string }, stateDir = STATE_DIR, now = Date.now()): Promise<string> {
  const caller = callerSessionId ? registry.get(callerSessionId) : undefined
  if (!caller) throw new Error('decision: only a session with its own thread can use it')
  const options = args.options.map(o => o.trim()).filter(Boolean)
  if (options.length < 2 || options.length > LETTERS.length) throw new Error(`decision: give 2 to ${LETTERS.length} options; got ${options.length}`)
  const valid = LETTERS.slice(0, options.length) as readonly string[]
  const pick = args.pick.trim().toLowerCase()
  if (!valid.includes(pick)) throw new Error(`decision: pick is one of ${valid.join(', ')}`)
  const fields = { question: args.question.trim(), ...(args.context?.trim() && { context: args.context.trim() }), options }
  const text = decisionMessage(fields)
  const room = gateway.maxMessageLength - OUTCOME_ROOM
  if (text.length > room) throw new Error(`decision: ${text.length} characters; one card holds ${room}. Shorten it`)
  const id = randomBytes(5).toString('hex')
  const buttons: ButtonDef[] = options.map((o, i) => ({ id: `decision:${id}:${LETTERS[i]}`, label: label(o), style: LETTERS[i] === pick ? 'success' : 'secondary' }))
  const sent = await safeSend(caller.threadId, text, { buttons })
  if (!sent.length) throw new Error('decision: the card could not be posted; nothing is open')
  try {
    const all = readDecisions(stateDir)
    all[id] = { id, session: caller.tmuxName, thread: caller.threadId, ...fields, pick: pick as Letter, ...(args.rule?.trim() && { rule: args.rule.trim() }), askedAt: new Date(now).toISOString(), state: 'open', answers: [] }
    writeDecisions(stateDir, all)
  } catch (e) {
    // The card is up but nothing records it: its buttons come off, so no tap can land on a decision hydra doesn't know.
    await gateway.edit(caller.threadId, sent[sent.length - 1], `${text}\n⚠️ Not recorded: ${(e as Error).message}`, { clearButtons: true }).catch(() => {})
    throw new Error(`decision: the card posted but could not be recorded (${(e as Error).message}); its buttons were taken off`)
  }
  return `decision ${id} posted; the operator's tap comes back to you as a message`
}

export type DecisionClick =
  | { kind: 'refuse'; text: string }
  | { kind: 'answer'; decision: Decision; choice: Letter }

/** What a click means: only the operator answers, and only an open decision. */
export function decideDecisionClick(choice: Letter, userId: string, operators: string[], d: Decision | undefined): DecisionClick {
  if (!operators.includes(userId)) return { kind: 'refuse', text: "Only hydra.toml's operator answers a decision." }
  if (!d) return { kind: 'refuse', text: 'hydra has no record of this decision.' }
  if (d.state === 'answered') return { kind: 'refuse', text: 'This decision is already answered. To change it, say so in the thread.' }
  return { kind: 'answer', decision: d, choice }
}

export async function decisionClick(click: ButtonClick, stateDir = STATE_DIR, now = Date.now()): Promise<void> {
  const m = CLICK_RE.exec(click.customId)
  if (!m) return
  try {
    const all = readDecisions(stateDir)
    const d = decideDecisionClick(m[2] as Letter, click.userId, operatorIds(), all[m[1]])
    if (d.kind === 'refuse') return await click.respond(d.text)
    // Recorded before any await, so a second click reads it as answered.
    all[d.decision.id] = { ...d.decision, state: 'answered', answers: [...d.decision.answers, { choice: d.choice, by: 'tap', userId: click.userId, at: new Date(now).toISOString() }] }
    writeDecisions(stateDir, all)
    const option = optionOf(d.decision, d.choice)
    // The session is told first: the card's edit below is only what the operator sees, and may fail on its own.
    const r = await toThread(d.decision.thread, `The operator picked (${d.choice}) on decision ${d.decision.id} ("${d.decision.question}"): ${option}`, { initiator: 'decision', source: 'decision', queue: true }, false)
    const guess = d.choice === d.decision.pick ? ' (my pick)' : ` (my pick was ${label(optionOf(d.decision, d.decision.pick))})`
    await click.clearButtons(`${click.messageContent}\n✅ You picked ${label(option)}${guess}${r.ok ? '' : `. ⚠️ ${d.decision.session} could not be told: ${r.reason}`}`)
  } catch (e) {
    process.stderr.write(`daemon: decision click ${click.customId}: ${(e as Error).message}\n`)
  }
}
