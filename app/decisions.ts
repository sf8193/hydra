// `decision`: a session asks the operator to choose, as fields instead of prose. Hydra posts it in the session's own thread with one
// button per option, then records it in decisions.jsonl; an operator's click records the answer and tells the session. The log is the
// one owner of whether a decision is closed, and it survives a daemon restart.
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
type Letter = typeof LETTERS[number]
const CLICK_RE = /^decision:([0-9a-f]{10}):([a-d])$/

/** Written once, after the card posted, so `messageId` is the card. `rule`: the operator's rule the pick relied on; never shown. */
export type Asked = { event: 'asked'; id: string; session: string; thread: string; messageId: string; question: string; context?: string; options: string[]; pick: Letter; rule?: string; at: string }
/** `evidence`: who the platform says clicked, and the option the clicked button stands for. */
export type Closed = { event: 'closed'; id: string; how: 'tap'; choice: Letter; by: string; evidence: { clickerId: string; text: string; at: string }; at: string }
export type Entry = Asked | Closed

/** The one definition of closed: the decision's latest `closed` line, if any. */
export const closedLine = (log: Entry[], id: string): Closed | undefined => log.filter((e): e is Closed => e.event === 'closed' && e.id === id).at(-1)

/** Each line starts with its newline, so a line a crash cut short is followed by a whole one, never joined to it. A line that doesn't
 *  parse is such a cut-short write: it never happened, so it is skipped. */
function readLog(stateDir: string): Entry[] {
  let text: string
  try { text = readFileSync(join(stateDir, DECISIONS_LOG), 'utf8') } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw e
  }
  return text.split('\n').flatMap(l => { try { return l ? [JSON.parse(l) as Entry] : [] } catch { return [] } })
}

const append = (stateDir: string, e: Entry) => appendFileSync(join(stateDir, DECISIONS_LOG), '\n' + JSON.stringify(e), { mode: 0o600 })

export function decisionMessage(a: Pick<Asked, 'id' | 'question' | 'context' | 'options' | 'pick'>): string {
  return [
    `🧭 **Decision** \`${a.id}\`: ${a.question}`,
    ...(a.context ? [a.context] : []),
    ...a.options.map((o, i) => `(${LETTERS[i]}) ${o}`),
    `[my pick: ${a.pick}]`,
  ].join('\n')
}

/** Posts the decision in the caller's own thread, then records it. Returns the tool's answer text; throws what the session got wrong. */
export async function askDecision(callerSessionId: string | undefined, args: { question: string; options: string[]; pick: string; rule?: string; context?: string }, stateDir = STATE_DIR, now = Date.now()): Promise<string> {
  const caller = callerSessionId ? registry.get(callerSessionId) : undefined
  if (!caller) throw new Error('decision: only a session with its own thread can ask one')
  const options = args.options.map(o => o.trim()).filter(Boolean)
  if (options.length < 2 || options.length > LETTERS.length) throw new Error(`decision: give 2 to ${LETTERS.length} options; got ${options.length}`)
  const valid: readonly string[] = LETTERS.slice(0, options.length)
  const pick = args.pick.trim().toLowerCase()
  if (!valid.includes(pick)) throw new Error(`decision: pick is one of ${valid.join(', ')}`)
  const id = randomBytes(5).toString('hex')
  const fields = { question: args.question.trim(), ...(args.context?.trim() && { context: args.context.trim() }), options }
  const text = decisionMessage({ id, ...fields, pick: pick as Letter })
  const buttons: ButtonDef[] = options.map((_, i) => ({ id: `decision:${id}:${LETTERS[i]}`, label: `(${LETTERS[i]})`, style: LETTERS[i] === pick ? 'success' : 'secondary' }))
  // One message, never chunked, so the buttons sit under the question; formatting can grow it past the length checked here.
  if (text.length > gateway.maxMessageLength) throw new Error(`decision: ${text.length} characters; one message holds ${gateway.maxMessageLength}. Shorten the question, context or options`)
  const [sent] = await safeSend(caller.threadId, text, { buttons, oneMessage: true })
  if (!sent) throw new Error('decision: the message could not be posted as one message (too long once formatted, or the post failed); nothing is open')
  // A crash between the post and this line leaves buttons that refuse ("no record"): accepted.
  append(stateDir, { event: 'asked', id, session: caller.tmuxName, thread: caller.threadId, messageId: sent, ...fields, pick: pick as Letter, ...(args.rule?.trim() && { rule: args.rule.trim() }), at: new Date(now).toISOString() })
  return `decision ${id} posted; the operator's click comes back to you as a message`
}

/** Decisions still waiting on the operator, oldest first. */
export function openDecisions(stateDir = STATE_DIR): Asked[] {
  const log = readLog(stateDir)
  return log.filter((e): e is Asked => e.event === 'asked' && !closedLine(log, e.id))
}

/** How often the session's pick, its guess at what the operator would choose, was what the operator chose, for each way of answering. */
export function pickHits(stateDir = STATE_DIR): Partial<Record<Closed['how'], { hits: number; answered: number }>> {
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

export type DecisionClick =
  | { kind: 'not-ours' }
  | { kind: 'refuse'; text: string }
  | { kind: 'answer'; asked: Asked; choice: Letter }

/** What a click means, from the log alone: only the operator answers, and only an open decision. */
export function decideDecisionClick(customId: string, userId: string, operators: string[], log: Entry[], edited: boolean | undefined): DecisionClick {
  const m = CLICK_RE.exec(customId)
  if (!m) return { kind: 'not-ours' }
  if (!operators.includes(userId)) return { kind: 'refuse', text: "Only hydra.toml's operator answers a decision." }
  const asked = log.find((e): e is Asked => e.event === 'asked' && e.id === m[1])
  if (!asked) return { kind: 'refuse', text: 'hydra has no record of this decision.' }
  if (closedLine(log, m[1])) return { kind: 'refuse', text: 'This decision is already answered.' }
  if (edited !== false) return { kind: 'refuse', text: edited ? 'This card was edited after hydra posted it, so it may not show what you would be choosing. Nothing was recorded; ask the session to post it again.' : "hydra can't tell whether this card was edited after it was posted. Nothing was recorded; ask the session to post it again." }
  return { kind: 'answer', asked, choice: m[2] as Letter }
}

export async function decisionClick(click: ButtonClick, stateDir = STATE_DIR, now = Date.now()): Promise<void> {
  try {
    if (!CLICK_RE.test(click.customId)) return
    // hydra edits a card only to close it, so one edited before the tap may not show what the operator is choosing (the asking session
    // can edit its own messages). Asked before the log is read: nothing may await between that read and the append.
    const edited = await (click.edited?.() ?? Promise.resolve(undefined)).catch(() => undefined)
    const d = decideDecisionClick(click.customId, click.userId, operatorIds(), readLog(stateDir), edited)
    if (d.kind === 'not-ours') return
    if (d.kind === 'refuse') return await click.respond(d.text)
    // Recorded before any await, so a second click reads it as answered.
    const option = d.asked.options[LETTERS.indexOf(d.choice)]
    const at = new Date(now).toISOString()
    append(stateDir, { event: 'closed', id: d.asked.id, how: 'tap', choice: d.choice, by: click.userId, evidence: { clickerId: click.userId, text: option, at }, at })
    // The card first: the platform gives a click's update a few seconds, and telling the session can take longer.
    await click.clearButtons(`${click.messageContent}\n✅ <@${click.userId}> picked (${d.choice})`)
      .catch(e => process.stderr.write(`daemon: decision ${d.asked.id}: card not updated: ${(e as Error).message}\n`))
    const r = await toThread(d.asked.thread, `The operator picked (${d.choice}) on decision ${d.asked.id} ("${d.asked.question}"): ${option}`, { initiator: 'decision', source: 'decision', queue: true }, false)
    if (!r.ok) await safeSend(d.asked.thread, `⚠️ ${d.asked.session} could not be told the answer to decision ${d.asked.id}: ${r.reason}`)
  } catch (e) {
    process.stderr.write(`daemon: decision click ${click.customId}: ${(e as Error).message}\n`)
  }
}
