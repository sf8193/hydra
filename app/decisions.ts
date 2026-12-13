// `decision`: a session asks the operator to choose, as fields instead of prose. Hydra posts it in the session's own thread with one
// button per option, then records it in decisions.jsonl; an operator's click records the answer and tells the session. The log is the
// one owner of whether a decision is closed, and it survives a daemon restart.
// The thread's session records a typed answer (`answer_decision`) by the operator's message id; hydra reads that message itself.
import { randomBytes } from 'crypto'
import { STATE_DIR, gateway } from '../infra/config.js'
import { formatDuration, safeSend } from '../infra/util.js'
import { operatorIds } from '../sessions/access.js'
import { registry } from '../sessions/registry.js'
import type { ButtonClick, ButtonDef } from '../gateways/gateway.js'
import { toThread } from './targets.js'
import { on } from '../infra/event-bus.js'
import { LETTERS, NONE, appendLog as append, closedLine, expiredBy, isAnswer, openDecisions, readLog, type Asked, type Closed, type Entry, type Letter } from '../infra/decision-log.js'
import { parseDuration } from '../shared/constants.js'

const CLICK_RE = /^decision:([0-9a-f]{10}):([a-d])$/

/** The card: the question, its context, the session's pick by its text (its button is also green, which not every client shows),
 *  and how long it waits for an answer, if it expires. The options are on the buttons. No id: the id is the session's. */
export function decisionMessage(a: Pick<Asked, 'question' | 'context' | 'options' | 'pick' | 'expiresAt'>): string {
  return [`🧭 ${a.question}`, ...(a.context ? [a.context] : []), `[my pick: ${a.options[LETTERS.indexOf(a.pick)]}]`,
    ...(a.expiresAt ? [`⏳ Expires unanswered at ${a.expiresAt.slice(0, 16).replace('T', ' ')} UTC.`] : [])].join('\n')
}

/** The longest a decision may wait before it expires: a case that needs longer asks again. */
export const MAX_DECISION_EXPIRY_MS = 7 * 86_400_000

/** Room kept on a card for the outcome line its close adds, which is where the operator sees how it ended. */
const OUTCOME_ROOM = 300
const optionOf = (a: Asked, choice: Letter) => a.options[LETTERS.indexOf(choice)]

/** Takes a card's buttons off when something other than a tap closes it (a tap clears its own), saying how it ended. */
function closeCard(a: Asked, outcome: string): void {
  gateway.edit(a.thread, a.messageId, `${decisionMessage(a)}\n${outcome}`, { clearButtons: true })
    .catch(e => process.stderr.write(`daemon: decision ${a.id}: card not updated: ${(e as Error).message}\n`))
}

/** Whether a session is in the thread to act on an answer: what makes a decision open (openDecisions). */
export const threadHasSession = (thread: string): boolean => registry.getByThread(thread) !== undefined

/** One case holds one open decision per topic. The keys whose card is being posted now: the post is awaited before the asked line is
 *  written, so two asks in one turn (parallel tool calls) would otherwise both pass the log's check. */
const posting = new Set<string>()
/** No topic is a topic of its own: a decision about the whole case and one about its refund can be open together. */
const caseKey = (kase: string, topic: string | undefined) => JSON.stringify([kase, topic ?? null])

/** Posts the decision in the caller's own thread, then records it. Returns the tool's answer text; throws what the session got wrong. */
export async function askDecision(callerSessionId: string | undefined, args: { question: string; options: string[]; pick: string; case?: string; topic?: string; rule?: string; context?: string; token?: string; expires_in?: string }, stateDir = STATE_DIR, now = Date.now()): Promise<string> {
  const caller = callerSessionId ? registry.get(callerSessionId) : undefined
  if (!caller) throw new Error('decision: only a session with its own thread can ask one')
  const options = args.options.map(o => o.trim()).filter(Boolean)
  if (options.length < 2 || options.length > LETTERS.length) throw new Error(`decision: give 2 to ${LETTERS.length} options; got ${options.length}`)
  const valid: readonly string[] = LETTERS.slice(0, options.length)
  const pick = args.pick.trim().toLowerCase()
  if (!valid.includes(pick)) throw new Error(`decision: pick is one of ${valid.join(', ')}`)
  // Each option is its button's whole label: one too long for the platform is refused, never cut.
  const long = options.flatMap((o, i) => [...o].length > gateway.maxButtonLabel ? [`(${LETTERS[i]}) is ${[...o].length}`] : [])
  if (long.length) throw new Error(`decision: an option is its button's label, at most ${gateway.maxButtonLabel} characters here; ${long.join(', ')}. Shorten it, or put the detail in context`)
  const kase = args.case?.trim() || undefined, topic = args.topic?.trim() || undefined
  if (topic && !kase) throw new Error('decision: topic says what about a case the decision asks; give the case too')
  const expiresIn = args.expires_in?.trim() ? parseDuration(args.expires_in, MAX_DECISION_EXPIRY_MS) : undefined
  if (expiresIn === null) throw new Error(`decision: expires_in is a duration like 90m, 12h or 2d, at most ${formatDuration(MAX_DECISION_EXPIRY_MS)}; got "${args.expires_in}"`)
  const at = new Date(now).toISOString()
  const id = randomBytes(5).toString('hex')
  const fields = { ...(kase && { case: kase }), ...(topic && { topic }), question: args.question.trim(), ...(args.context?.trim() && { context: args.context.trim() }), options,
    ...(expiresIn && { expiresAt: new Date(now + expiresIn).toISOString() }), at }
  const text = decisionMessage({ ...fields, pick: pick as Letter })
  const buttons: ButtonDef[] = options.map((o, i) => ({ id: `decision:${id}:${LETTERS[i]}`, label: o, style: LETTERS[i] === pick ? 'success' : 'secondary' }))
  // One message, never chunked, so the buttons sit under the question; formatting can grow it past the length checked here.
  const room = gateway.maxMessageLength - OUTCOME_ROOM
  if (text.length > room) throw new Error(`decision: ${text.length} characters; one card holds ${room}. Shorten the question or context`)
  const key = kase ? caseKey(kase, topic) : undefined
  if (key) {
    const same = openDecisions(stateDir, threadHasSession, now).find(a => a.case !== undefined && caseKey(a.case, a.topic) === key)
    if (same) throw new Error(`decision: case ${kase} already has an open decision${topic ? ` on topic ${topic}` : ' with no topic'}: ${same.id} "${same.question}", asked by ${same.session}. Wait for its answer${topic ? ', or ask about another topic' : ''}`)
    if (posting.has(key)) throw new Error(`decision: a decision on case ${kase}${topic ? `, topic ${topic},` : ''} is being posted now, and one case holds one open decision per topic. Wait for that decision's answer, or ask about another topic`)
    posting.add(key)
  }
  try {
    const [sent] = await safeSend(caller.threadId, text, { buttons, oneMessage: true })
    if (!sent) throw new Error('decision: the message could not be posted as one message (too long once formatted, or the post failed); nothing is open')
    // A crash between the post and this line leaves buttons that refuse ("no record"): accepted.
    append(stateDir, { event: 'asked', id, session: caller.tmuxName, thread: caller.threadId, messageId: sent, ...fields, pick: pick as Letter, ...(args.rule?.trim() && { rule: args.rule.trim() }), ...(args.token?.trim() && { token: args.token.trim() }) })
  } finally {
    if (key) posting.delete(key)
  }
  return `decision ${id} posted; the operator's click comes back to you as a message${expiresIn ? `. Unanswered by ${fields.expiresAt}, it expires and you are told: apply your own default` : ''}`
}

/** `answer_decision`: the thread's session records the operator's typed reply to a decision asked in its thread (a successor may record
 *  one its predecessor asked). Hydra reads the message by id from the thread and stores the platform's text, never the session's. */
export async function answerDecision(callerSessionId: string | undefined, args: { id: string; choice: string; message_id: string }, stateDir = STATE_DIR, now = Date.now()): Promise<string> {
  const caller = callerSessionId ? registry.get(callerSessionId) : undefined
  if (!caller) throw new Error('answer_decision: only a session with its own thread can use it')
  const asked = readLog(stateDir).find((e): e is Asked => e.event === 'asked' && e.id === args.id)
  if (!asked || asked.thread !== caller.threadId) {
    const open = openDecisions(stateDir, t => t === caller.threadId, now).map(a => `${a.id} "${a.question}" (${a.options.map((o, i) => `${LETTERS[i]}: ${o}`).join(', ')})`)
    throw new Error(`answer_decision: no decision ${args.id} was asked in your thread. Open here: ${open.join('; ') || 'none'}`)
  }
  const valid: readonly string[] = [...LETTERS.slice(0, asked.options.length), NONE]
  const choice = args.choice.trim().toLowerCase()
  if (!valid.includes(choice)) throw new Error(`answer_decision: choice is one of ${valid.join(', ')}`)
  const m = await gateway.fetchMessageById(asked.thread, args.message_id)
  if (!m) throw new Error(`answer_decision: no message ${args.message_id} in your thread`)
  if (!operatorIds().includes(m.authorId)) throw new Error(`answer_decision: message ${args.message_id} is not the operator's`)
  if (m.createdAt.getTime() < Date.parse(asked.at)) throw new Error(`answer_decision: message ${args.message_id} was sent before decision ${asked.id} was asked`)
  // Silence is never the operator's answer: a reply sent at or after the expiry answers nothing (an expiry has been or will be written).
  if (expiredBy(asked, m.createdAt.getTime())) throw new Error(`answer_decision: message ${args.message_id} was sent after decision ${asked.id} expired (${asked.expiresAt}); if it still needs a choice, ask again`)
  const evidence = { operatorMessageId: m.id, text: m.content, at: m.createdAt.toISOString() }
  // Read again after the fetch: a tap or another answer may have landed meanwhile. Nothing awaits between this read and the append.
  const current = closedLine(readLog(stateDir), asked.id)
  if (current?.how === 'voided') throw new Error(`answer_decision: decision ${asked.id} was voided by ${current.by}; nothing after a void counts`)
  const answered = isAnswer(current) ? current : undefined
  if (answered && answered.evidence.at >= evidence.at) throw new Error(`answer_decision: decision ${asked.id} already has an answer the operator gave at or after this message (${answered.how}, ${answered.evidence.at})`)
  append(stateDir, { event: 'closed', id: asked.id, how: 'typed', choice: choice as Letter | typeof NONE, by: m.authorId, evidence, at: new Date(now).toISOString() })
  closeCard(asked, `✅ Answered in the thread: ${choice === NONE ? 'none of these' : optionOf(asked, choice as Letter)}`)
  // A reply sent before the expiry outranks it, though the sweep closed the decision first and told this session to apply its default.
  const reconcile = current?.how === 'expired' ? '. It had expired and you were told to apply your default; the operator replied before the expiry, so this answer stands: act on it, and undo the default if you applied it' : ''
  return `decision ${asked.id} ${answered ? 'changed' : 'recorded'}: ${choice}${tokenNote(asked)}${reconcile}`
}

/** The asking session's token, given back with every answer and close so it can re-check its case before acting. */
const tokenNote = (a: Asked) => a.token ? ` (your token: ${a.token})` : ''

/** Closes every decision past its `expiresAt` with no close yet: an `expired` line (never an answer, in no count), the card's buttons
 *  off, and the asking thread's session told, which then applies its own default. Hydra does nothing else. */
export function expireDue(stateDir = STATE_DIR, now = Date.now()): Asked[] {
  const log = readLog(stateDir)
  const at = new Date(now).toISOString()
  const due = log.filter((e): e is Asked => e.event === 'asked' && expiredBy(e, now) && !closedLine(log, e.id))
  for (const a of due) {
    append(stateDir, { event: 'closed', id: a.id, how: 'expired', by: 'hydra', evidence: { text: `no answer by ${a.expiresAt}`, at }, at })
    closeCard(a, '⏳ Expired unanswered.')
    // A thread with no session has no one to tell; the line and the card still record the expiry.
    if (threadHasSession(a.thread)) void toThread(a.thread, `Decision ${a.id} ("${a.question}") expired unanswered at ${a.expiresAt}: the operator gave no answer, so apply your own default${tokenNote(a)}`, { initiator: 'decision', source: 'decision', queue: true }, false)
      .then(async r => { if (!r.ok) await safeSend(a.thread, `⚠️ ${a.session} could not be told that decision ${a.id} expired: ${r.reason}`) })
      .catch(e => process.stderr.write(`daemon: decision ${a.id}: expiry notice: ${(e as Error).message}\n`))
  }
  return due
}

/** How often hydra looks for decisions past their expiry: an expiry lands within this of its time. */
const EXPIRY_SWEEP_MS = 30_000
/** Started once the gateway is up (app/boot-after-gateway.ts): an expiry edits its card, and before login that edit fails. */
export function startDecisionExpiry(): () => void {
  // While the gateway is down an expiry's card edit would fail and keep its buttons: the decision waits for the next sweep, and a tap
  // past its expiry is refused meanwhile (expiredBy).
  const sweep = () => { if (!gateway.isConnected()) return; try { expireDue() } catch (e) { process.stderr.write(`daemon: decision expiry: ${(e as Error).message}\n`) } }
  sweep()  // what expired while the daemon was down closes now, not a sweep later
  const timer = setInterval(sweep, EXPIRY_SWEEP_MS)
  timer.unref()
  return () => clearInterval(timer)
}

/** The room the card's outcome line leaves for a void's reason, after "🚫 Voided by <name> (the operator had chosen <a button label>): ". */
const VOID_REASON_MAX = OUTCOME_ROOM - 150

/** `void_decision`: the session in a decision's thread says the decision, or the operator's answer to it, no longer stands (its case
 *  moved on). Final: nothing after a void counts, and the decision is left out of every count. */
export function voidDecision(callerSessionId: string | undefined, args: { id: string; why: string }, stateDir = STATE_DIR, now = Date.now()): string {
  const caller = callerSessionId ? registry.get(callerSessionId) : undefined
  if (!caller) throw new Error('void_decision: only a session with its own thread can use it')
  const why = args.why.trim()
  if (!why) throw new Error('void_decision: say why it no longer stands')
  if ([...why].length > VOID_REASON_MAX) throw new Error(`void_decision: the reason is shown on the card, so keep it to ${VOID_REASON_MAX} characters; got ${[...why].length}`)
  const log = readLog(stateDir)
  const asked = log.find((e): e is Asked => e.event === 'asked' && e.id === args.id)
  if (!asked || asked.thread !== caller.threadId) throw new Error(`void_decision: no decision ${args.id} was asked in your thread`)
  const current = closedLine(log, asked.id)
  if (current && !isAnswer(current)) throw new Error(`void_decision: decision ${asked.id} is already closed (${current.how})`)
  const at = new Date(now).toISOString()
  append(stateDir, { event: 'closed', id: asked.id, how: 'voided', by: caller.tmuxName, evidence: { text: why, at }, at })
  closeCard(asked, `🚫 Voided by ${caller.tmuxName}${current ? ` (the operator had chosen ${current.choice === NONE ? 'none of these' : optionOf(asked, current.choice)})` : ''}: ${why}`)
  return `decision ${asked.id} voided${current ? '; the operator\'s answer no longer counts' : ''}`
}

/** A deliberate kill: the thread's decisions stopped being open when it lost its session (openDecisions); this records why, for the
 *  log, and takes the buttons off each card. A handoff, fork, respawn or crash keeps the thread's session, so its decisions stay open. */
export function withdrawThread(threadId: string, stateDir = STATE_DIR, now = Date.now()): void {
  const log = readLog(stateDir)
  const at = new Date(now).toISOString()
  for (const a of log) {
    if (a.event !== 'asked' || a.thread !== threadId || closedLine(log, a.id)) continue
    append(stateDir, { event: 'closed', id: a.id, how: 'withdrawn', by: 'hydra', evidence: { text: 'the session in its thread was killed', at }, at })
    closeCard(a, 'Withdrawn: the session in this thread was killed.')
  }
}

export function bindDecisionWithdrawals(): () => void {
  return on('session:death', ({ threadId, deliberate }) => { if (deliberate) withdrawThread(threadId) }, 'decisions: withdraw the open decisions of a thread whose session was killed on purpose')
}

/** What a tap on a closed decision is told, by how it closed. A withdrawn one still takes a tap: an answer outranks a withdrawal. */
const CLOSED_REFUSAL: Record<Exclude<Closed['how'], 'tap' | 'typed' | 'withdrawn'> | 'answered', string> = {
  answered: 'This decision is already answered. To change it, say so in the thread.',
  expired: 'This decision expired unanswered, and the session was told. Nothing was recorded.',
  voided: 'The session voided this decision: its case moved on. Nothing was recorded.',
}

export type DecisionClick =
  | { kind: 'not-ours' }
  | { kind: 'refuse'; text: string }
  | { kind: 'answer'; asked: Asked; choice: Letter }

/** What a click means, from the log alone: only the operator answers, and only an open decision. */
export function decideDecisionClick(customId: string, userId: string, operators: string[], log: Entry[], edited: boolean | undefined, hasSession: (thread: string) => boolean, now: number): DecisionClick {
  const m = CLICK_RE.exec(customId)
  if (!m) return { kind: 'not-ours' }
  if (!operators.includes(userId)) return { kind: 'refuse', text: "Only hydra.toml's operator answers a decision." }
  const asked = log.find((e): e is Asked => e.event === 'asked' && e.id === m[1])
  if (!asked) return { kind: 'refuse', text: 'hydra has no record of this decision.' }
  // An answer outranks a withdrawal, by tap as by typed reply: a card whose withdrawal edit failed, in a thread with a session again,
  // still takes a tap (one whose edit landed is refused below as edited).
  const closed = closedLine(log, m[1])
  if (closed && closed.how !== 'withdrawn') return { kind: 'refuse', text: CLOSED_REFUSAL[isAnswer(closed) ? 'answered' : closed.how] ?? 'This decision is closed. Nothing was recorded.' }
  // Past its expiry, a decision is closed whether or not the sweep has written it yet: silence was its answer.
  if (expiredBy(asked, now)) return { kind: 'refuse', text: CLOSED_REFUSAL.expired }
  if (!hasSession(asked.thread)) return { kind: 'refuse', text: 'No session is in this thread to act on your answer. Nothing was recorded.' }
  if (edited !== false) return { kind: 'refuse', text: edited ? 'This card was edited after hydra posted it, so it may not show what you would be choosing. Nothing was recorded; ask the session to post it again.' : "hydra can't tell whether this card was edited after it was posted. Nothing was recorded; ask the session to post it again." }
  return { kind: 'answer', asked, choice: m[2] as Letter }
}

export async function decisionClick(click: ButtonClick, stateDir = STATE_DIR, now = Date.now()): Promise<void> {
  try {
    if (!CLICK_RE.test(click.customId)) return
    // hydra edits a card only to close it, so one edited before the tap may not show what the operator is choosing (the asking session
    // can edit its own messages). Asked before the log is read: nothing may await between that read and the append.
    const edited = await (click.edited?.() ?? Promise.resolve(undefined)).catch(() => undefined)
    const d = decideDecisionClick(click.customId, click.userId, operatorIds(), readLog(stateDir), edited, threadHasSession, now)
    if (d.kind === 'not-ours') return
    if (d.kind === 'refuse') return await click.respond(d.text)
    // Recorded before any await, so a second click reads it as answered.
    const option = optionOf(d.asked, d.choice)
    const at = new Date(now).toISOString()
    append(stateDir, { event: 'closed', id: d.asked.id, how: 'tap', choice: d.choice, by: click.userId, evidence: { clickerId: click.userId, text: option, at }, at })
    // The card first: the platform gives a click's update a few seconds, and telling the session can take longer.
    const guess = d.choice === d.asked.pick ? ' (my pick)' : ` (my pick was ${optionOf(d.asked, d.asked.pick)})`
    await click.clearButtons(`${click.messageContent}\n✅ You picked ${option}${guess}`)
      .catch(e => process.stderr.write(`daemon: decision ${d.asked.id}: card not updated: ${(e as Error).message}\n`))
    const r = await toThread(d.asked.thread, `The operator picked (${d.choice}) on decision ${d.asked.id} ("${d.asked.question}") at ${at}: ${option}${tokenNote(d.asked)}`, { initiator: 'decision', source: 'decision', queue: true }, false)
    if (!r.ok) await safeSend(d.asked.thread, `⚠️ ${d.asked.session} could not be told the answer to decision ${d.asked.id}: ${r.reason}`)
  } catch (e) {
    process.stderr.write(`daemon: decision click ${click.customId}: ${(e as Error).message}\n`)
  }
}
