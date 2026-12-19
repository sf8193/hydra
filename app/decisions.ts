// `decision`: a session asks the operator to choose, as fields instead of prose. Hydra posts it in the session's own thread with one
// button per option, then records it in decisions.jsonl; an operator's click records the answer and tells the session. The log is the
// one owner of whether a decision is closed, and it survives a daemon restart.
// The thread's session records a typed answer (`answer_decision`) by the operator's message id; hydra reads that message itself.
import { randomBytes } from 'crypto'
import { STATE_DIR, gateway } from '../infra/config.js'
import { decisionsEnabled, onHydraConfigLoad } from '../infra/hydra-config.js'
import { formatDuration, safeSend } from '../infra/util.js'
import { operatorIds } from '../sessions/access.js'
import { registry, type SessionInfo } from '../sessions/registry.js'
import type { ButtonClick, ButtonDef } from '../gateways/gateway.js'
import { deliverAllHeld, notTold, tellThread } from './decision-notices.js'
import { LETTERS, NONE, appendLog as append, closedLine, decisionOf, expiredBy, isAnswer, openDecisions, readLog, type Answer, type Asked, type Closed, type Entry, type Letter } from '../infra/decision-log.js'
import { OUTCOME_ROOM, parseDuration } from '../shared/constants.js'
import type { ParsedToolCall, ToolArgsMap } from '../shared/tool-args.js'
import { gatewayProfile, utcClock } from '../shared/gateways/index.js'

/** A button on a card: an option's letter. */
const CLICK_RE = new RegExp(`^decision:([0-9a-f]{10}):([${LETTERS.join('')}])$`)
/** How this gateway draws a card: a clock time in the reader's own timezone (else UTC), a live relative time if it draws one, and
 *  whether its buttons show their color, so the pick's green button names the pick. */
export type CardDrawing = { clock: (at: Date) => string; relative?: (at: Date) => string }
export function cardDrawing(): CardDrawing {
  const profile = gatewayProfile(gateway.platform)
  return { clock: profile.clockTime ?? utcClock, ...(gateway.relativeTime && { relative: (at: Date) => gateway.relativeTime!(at) }) }
}

/** `context` as the card shows it: each line a bullet (a bullet the session wrote is not doubled); a single line stays a line. */
function contextLines(context: string | undefined): string[] {
  const lines = (context ?? '').split('\n').map(l => l.trim().replace(/^[-*•]\s+/, '')).filter(Boolean)
  return lines.length > 1 ? lines.map(l => `- ${l}`) : lines
}

/** The card: the question in bold, its context as bullets, and when it expires, if it does; the options are on the buttons, the session's
 *  pick the green one. The expiry's countdown only where the gateway draws it live: a written one would go stale on a card left open.
 *  No id: the id is the session's. */
export function decisionMessage(a: Pick<Asked, 'question' | 'context' | 'expiresAt'>, draw: CardDrawing): string {
  const at = a.expiresAt ? new Date(a.expiresAt) : undefined
  return [`🧭 **${a.question}**`, ...contextLines(a.context),
    ...(at ? [`⏳ Expires ${draw.clock(at)}${draw.relative ? ` (${draw.relative(at)})` : ''}`] : [])].join('\n')
}

/** The longest a decision may wait before it expires: a case that needs longer asks again. */
export const MAX_DECISION_EXPIRY_MS = 7 * 86_400_000

const optionOf = (a: Asked, choice: Letter) => a.options[LETTERS.indexOf(choice)]

/** A closed card: the card without its expiry, which no longer applies, and how it ended. Drawn from the record, which a tap's card
 *  matches (a tap on an edited card is refused). */
const closedCard = (a: Asked, outcome: string) => `${decisionMessage({ ...a, expiresAt: undefined }, cardDrawing())}\n${outcome}`

/** How the operator closed a card, as its last line says: their option and whether it was the session's pick. */
function outcomeOf(d: Asked, c: Answer): string {
  if (c.how === 'typed') return `✅ Answered in the thread: ${c.choice === NONE ? 'none of these' : optionOf(d, c.choice)}`
  return `✅ You chose ${optionOf(d, c.choice as Letter)}${c.choice === d.pick ? ' (my pick)' : ` (my pick was ${optionOf(d, d.pick)})`}`
}

/** Takes a card's buttons off when something other than a tap closes it (a tap clears its own), saying how it ended. */
function closeCard(a: Asked, outcome: string): void {
  gateway.edit(a.thread, a.messageId, closedCard(a, outcome), { clearButtons: true, card: true })
    .catch(e => process.stderr.write(`daemon: decision ${a.id}: card not updated: ${(e as Error).message}\n`))
}

/** One case holds one open decision per topic. The keys whose card is being posted now: the post is awaited before the asked line is
 *  written, so two asks in one turn (parallel tool calls) would otherwise both pass the log's check. */
const posting = new Set<string>()
/** No topic is a topic of its own: a decision about the whole case and one about its refund can be open together. */
const caseKey = (kase: string, topic: string | undefined) => JSON.stringify([kase, topic ?? null])

/** The session with its own thread that called `tool`; throws what the others get told. */
function callerOf(callerSessionId: string | undefined, tool: string, use: string): SessionInfo {
  const caller = callerSessionId ? registry.get(callerSessionId) : undefined
  if (!caller) throw new Error(`${tool}: only a session with its own thread can ${use}`)
  return caller
}
/** One card is one message: it throws if `text` leaves no room for the outcome line a close adds, naming what the session may shorten. */
function assertFitsCard(tool: string, text: string, shorten: string): void {
  const room = gateway.maxMessageLength - OUTCOME_ROOM
  if (text.length > room) throw new Error(`${tool}: ${text.length} characters; one card holds ${room}. Shorten ${shorten}`)
}

/** Posts the decision in the caller's own thread, then records it. Returns the tool's answer text; throws what the session got wrong. */
export async function askDecision(callerSessionId: string | undefined, args: { question: string; options: string[]; pick: string; case?: string; topic?: string; context?: string; token?: string; expires_in?: string }, stateDir = STATE_DIR, now = Date.now()): Promise<string> {
  const caller = callerOf(callerSessionId, 'decision', 'ask one')
  if (!args.question.trim()) throw new Error('decision: say the question; it is the first line of the card')
  const options = args.options.map(o => o.trim())
  const empty = options.findIndex(o => !o)
  if (empty >= 0) throw new Error(`decision: option (${LETTERS[empty] ?? empty + 1}) is empty; each option is a button's whole label, and the letters follow the order you give`)
  if (options.length < 2 || options.length > LETTERS.length) throw new Error(`decision: give 2 to ${LETTERS.length} options; got ${options.length}`)
  const valid: readonly string[] = LETTERS.slice(0, options.length)
  const pick = args.pick.trim().toLowerCase()
  if (!valid.includes(pick)) throw new Error(`decision: pick is one of ${valid.join(', ')}`)
  // Each option is its button's whole label: one too long for the platform is refused, never cut.
  const { maxButtonLabel } = gatewayProfile(gateway.platform)
  const long = options.flatMap((o, i) => [...o].length > maxButtonLabel ? [`(${LETTERS[i]}) is ${[...o].length}`] : [])
  if (long.length) throw new Error(`decision: an option is its button's label, at most ${maxButtonLabel} characters here; ${long.join(', ')}. Shorten it, or put the detail in context`)
  const kase = args.case?.trim() || undefined, topic = args.topic?.trim() || undefined
  if (topic && !kase) throw new Error('decision: topic says what about a case the decision asks; give the case too')
  const expiresIn = args.expires_in?.trim() ? parseDuration(args.expires_in, MAX_DECISION_EXPIRY_MS) : undefined
  if (expiresIn === null) throw new Error(`decision: expires_in is a duration like 90m, 12h or 2d, at most ${formatDuration(MAX_DECISION_EXPIRY_MS)}; got "${args.expires_in}"`)
  const at = new Date(now).toISOString()
  const id = randomBytes(5).toString('hex')
  const fields = { ...(kase && { case: kase }), ...(topic && { topic }), question: args.question.trim(), ...(args.context?.trim() && { context: args.context.trim() }), options,
    ...(expiresIn && { expiresAt: new Date(now + expiresIn).toISOString() }), at }
  const text = decisionMessage(fields, cardDrawing())
  const buttons: ButtonDef[] = options.map((o, i) => ({ id: `decision:${id}:${LETTERS[i]}`, label: o, style: LETTERS[i] === pick ? 'success' : 'secondary' }))
  // One message, never chunked, so the buttons sit under the question; formatting can grow it past the length checked here.
  assertFitsCard('decision', text, 'the question or context')
  const key = kase ? caseKey(kase, topic) : undefined
  if (key) {
    const same = openDecisions(readLog(stateDir), now).find(a => a.case !== undefined && caseKey(a.case, a.topic) === key)
    if (same) throw new Error(`decision: case ${kase} already has an open decision${topic ? ` on topic ${topic}` : ' with no topic'}: ${same.id} "${same.question}", asked by ${same.session}. Wait for its answer${topic ? ', or ask about another topic' : ''}`)
    if (posting.has(key)) throw new Error(`decision: a decision on case ${kase}${topic ? `, topic ${topic},` : ''} is being posted now, and one case holds one open decision per topic. Wait for that decision's answer, or ask about another topic`)
    posting.add(key)
  }
  try {
    const [sent] = await safeSend(caller.threadId, text, { buttons, oneMessage: true, card: true })
    if (!sent) throw new Error('decision: the message could not be posted as one message (too long once formatted, or the post failed); nothing is open')
    // A crash between the post and this line leaves buttons that refuse ("no record"): accepted.
    append(stateDir, { event: 'asked', id, session: caller.tmuxName, thread: caller.threadId, messageId: sent, ...fields, pick: pick as Letter, ...(args.token?.trim() && { token: args.token.trim() }) })
  } finally {
    if (key) posting.delete(key)
  }
  return `decision ${id} posted; the operator's click comes back to you as a message${expiresIn ? `. Unanswered by ${fields.expiresAt}, it expires and you are told: apply your own default` : ''}`
}

/** `answer_decision`: the thread's session records the operator's typed reply to a decision asked in its thread (a successor may record
 *  one its predecessor asked). Hydra reads the message by id from the thread and stores the platform's text, never the session's. */
export async function answerDecision(callerSessionId: string | undefined, args: { id: string; choice: string; message_id: string }, stateDir = STATE_DIR, now = Date.now()): Promise<string> {
  const caller = callerOf(callerSessionId, 'answer_decision', 'use it')
  const log = readLog(stateDir)
  const asked = decisionOf(log, args.id)
  if (!asked || asked.thread !== caller.threadId) {
    const open = openDecisions(log, now).filter(a => a.thread === caller.threadId).map(a => `${a.id} "${a.question}" (${a.options.map((o, i) => `${LETTERS[i]}: ${o}`).join(', ')})`)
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
  const line: Answer = { event: 'closed', id: asked.id, how: 'typed', choice: choice as Letter | typeof NONE, by: m.authorId, evidence, at: new Date(now).toISOString() }
  append(stateDir, line)
  // No why row: the operator's words are in the thread already.
  closeCard(asked, outcomeOf(asked, line))
  // A reply sent before the expiry outranks it, though the sweep closed the decision first and told this session to apply its default.
  const reconcile = current?.how === 'expired' ? '. It had expired and you were told to apply your default; the operator replied before the expiry, so this answer stands: act on it, and undo the default if you applied it' : ''
  return `decision ${asked.id} ${answered ? 'changed' : 'recorded'}: ${choice}${tokenNote(asked)}${reconcile}`
}

/** The asking session's token, given back with every answer and close so it can re-check its case before acting. */
const tokenNote = (a: Asked) => a.token ? ` (your token: ${a.token})` : ''

/** Closes every decision past its `expiresAt` with no close yet: an `expired` line (never an answer), the card's buttons
 *  off, and the asking thread's session told, which then applies its own default. Hydra does nothing else. */
export function expireDue(stateDir = STATE_DIR, now = Date.now()): Asked[] {
  const log = readLog(stateDir)
  const at = new Date(now).toISOString()
  const due = log.filter((e): e is Asked => e.event === 'asked' && expiredBy(e, now) && !closedLine(log, e.id))
  for (const a of due) {
    append(stateDir, { event: 'closed', id: a.id, how: 'expired', by: 'hydra', evidence: { text: `no answer by ${a.expiresAt}`, at }, at })
    closeCard(a, '⏳ Expired unanswered.')
    // Held when no session can hear it, and told to the next one in the thread; the line and the card record the expiry either way.
    void tellThread(a.thread, `Decision ${a.id} ("${a.question}") expired unanswered at ${a.expiresAt}: the operator gave no answer, so apply your own default${tokenNote(a)}`, stateDir)
      .then(async r => { if (!r.ok) await safeSend(a.thread, `⚠️ ${a.session} could not be told that decision ${a.id} expired: ${notTold(r)}`) })
      .catch(e => process.stderr.write(`daemon: decision ${a.id}: expiry notice: ${(e as Error).message}\n`))
  }
  return due
}

/** How often hydra looks for decisions past their expiry: an expiry lands within this of its time. */
const EXPIRY_SWEEP_MS = 30_000
/** Started once the gateway is up (app/boot-after-gateway.ts): an expiry edits its card, and before login that edit fails. */
export function startDecisionExpiry(stateDir = STATE_DIR): () => void {
  // While the gateway is down an expiry's card edit would fail and keep its buttons: the decision waits for the next sweep, and a tap
  // past its expiry is refused meanwhile (expiredBy).
  const sweep = () => {
    if (!gateway.isConnected()) return
    try { expireDue(stateDir) } catch (e) { process.stderr.write(`daemon: decision expiry: ${(e as Error).message}\n`) }
    // What a registration could not deliver (a session already registered, stuck on a dialog) is tried again each sweep.
    void deliverAllHeld(stateDir).catch(e => process.stderr.write(`daemon: decision notices: ${(e as Error).message}\n`))
  }
  sweep()  // what expired while the daemon was down closes now, not a sweep later
  const timer = setInterval(sweep, EXPIRY_SWEEP_MS)
  timer.unref()
  return () => clearInterval(timer)
}

/** The sweep while it runs, and whether the gateway is up (the sweep edits cards, so it never starts before). Module state, set only by `bootDecisions` and a config load. */
let stopSweep: (() => void) | undefined
let gatewayUp = false

/** Brings the sweep to what `[decisions] enabled` says: started once the gateway is up and decisions are on, stopped when they go off. */
function syncSweep(): void {
  if (decisionsEnabled() && gatewayUp && !stopSweep) stopSweep = startDecisionExpiry()
  else if (!decisionsEnabled() && stopSweep) { stopSweep(); stopSweep = undefined }
}

/** The boot's call once the gateway is up (app/boot-after-gateway.ts). */
export function bootDecisions(): void { gatewayUp = true; syncSweep() }

/** Follows `[decisions] enabled` as hydra.toml reloads, so the sweep starts and stops without a restart. */
export function bindDecisions(): () => void {
  return onHydraConfigLoad(syncSweep)
}

/** The room the card's outcome line leaves for a void's reason, after "🚫 Voided by <name> (the operator had chosen <a button label>): ". */
const VOID_REASON_MAX = OUTCOME_ROOM - 150

/** `void_decision`: the session in a decision's thread says the decision, or the operator's answer to it, no longer stands (its case
 *  moved on). Final: nothing after a void counts, and the answer, if any, no longer counts. */
export function voidDecision(callerSessionId: string | undefined, args: { id: string; reason: string }, stateDir = STATE_DIR, now = Date.now()): string {
  const caller = callerOf(callerSessionId, 'void_decision', 'use it')
  const reason = args.reason.trim()
  if (!reason) throw new Error('void_decision: say why it no longer stands (reason)')
  if ([...reason].length > VOID_REASON_MAX) throw new Error(`void_decision: the reason is shown on the card, so keep it to ${VOID_REASON_MAX} characters; got ${[...reason].length}`)
  const log = readLog(stateDir)
  const found = decisionOf(log, args.id)
  if (!found || found.thread !== caller.threadId) throw new Error(`void_decision: no decision ${args.id} was asked in your thread`)
  const asked = found
  const current = closedLine(log, asked.id)
  if (current && !isAnswer(current)) throw new Error(`void_decision: decision ${asked.id} is already closed (${current.how})`)
  const at = new Date(now).toISOString()
  append(stateDir, { event: 'closed', id: asked.id, how: 'voided', by: caller.tmuxName, evidence: { text: reason, at }, at })
  const had = current ? ` (the operator had chosen ${current.choice === NONE ? 'none of these' : optionOf(asked, current.choice)})` : ''
  closeCard(asked, `🚫 Voided by ${caller.tmuxName}${had}: ${reason}`)
  return `decision ${asked.id} voided${current ? '; the operator\'s answer no longer counts' : ''}`
}

/** The tools a session calls on its decisions, by name: the one table the bridge dispatch looks up. */
type DecisionToolName = 'decision' | 'answer_decision' | 'void_decision'
type DecisionTools = { [N in DecisionToolName]: (callerSessionId: string | undefined, args: ToolArgsMap[N]) => string | Promise<string> }
export const DECISION_TOOLS: DecisionTools = { decision: askDecision, answer_decision: answerDecision, void_decision: voidDecision }
type DecisionCall = Extract<ParsedToolCall, { name: DecisionToolName }>
export const isDecisionTool = (call: ParsedToolCall): call is DecisionCall => call.name in DECISION_TOOLS
export const runDecisionTool = <N extends DecisionToolName>(call: { name: N; args: ToolArgsMap[N] }, callerSessionId: string | undefined) => (DECISION_TOOLS[call.name] as DecisionTools[N])(callerSessionId, call.args)

/** What a tap on a decision card is told while `[decisions] enabled` is off. */
const TURNED_OFF = 'Decisions are turned off in hydra.toml ([decisions] enabled). Nothing was recorded.'

/** What a tap on a closed decision is told, by how it closed. */
const CLOSED_REFUSAL: Record<Closed['how'], string> = {
  tap: 'This decision is already answered. To change it, say so in the thread.',
  typed: 'This decision is already answered. To change it, say so in the thread.',
  expired: 'This decision expired unanswered, and the session was told. Nothing was recorded.',
  voided: 'The session voided this decision: its case moved on. Nothing was recorded.',
}

export type DecisionClick =
  | { kind: 'not-ours' }
  | { kind: 'refuse'; text: string }
  | { kind: 'answer'; asked: Asked; choice: Letter }

/** What a click means, from the log alone: only the operator answers, and only an open decision. */
export function decideDecisionClick(customId: string, userId: string, operators: string[], log: Entry[], edited: boolean | undefined, now: number): DecisionClick {
  const m = CLICK_RE.exec(customId)
  if (!m) return { kind: 'not-ours' }
  if (!operators.includes(userId)) return { kind: 'refuse', text: "Only hydra.toml's operator answers a decision." }
  const asked = decisionOf(log, m[1])
  if (!asked) return { kind: 'refuse', text: 'hydra has no record of this decision.' }
  const closed = closedLine(log, m[1])
  if (closed) return { kind: 'refuse', text: CLOSED_REFUSAL[closed.how] }
  // Past its expiry, a decision is closed whether or not the sweep has written it yet: silence was its answer.
  if (expiredBy(asked, now)) return { kind: 'refuse', text: CLOSED_REFUSAL.expired }
  if (edited !== false) return { kind: 'refuse', text: edited ? 'This card was edited after hydra posted it, so it may not show what you would be choosing. Nothing was recorded; ask the session to post it again.' : "hydra can't tell whether this card was edited after it was posted. Nothing was recorded; ask the session to post it again." }
  return { kind: 'answer', asked, choice: m[2] as Letter }
}

export async function decisionClick(click: ButtonClick, stateDir = STATE_DIR, now = Date.now()): Promise<void> {
  try {
    if (!CLICK_RE.test(click.customId)) return
    // A card left from when decisions were on: its tap records nothing, and is told so.
    if (!decisionsEnabled()) return await click.respond(TURNED_OFF)
    // hydra edits a card only to close it, so one edited before the tap may not show what the operator is choosing (the asking session
    // can edit its own messages). Asked before the log is read: nothing may await between that read and the append.
    const edited = await (click.edited?.() ?? Promise.resolve(undefined)).catch(() => undefined)
    const d = decideDecisionClick(click.customId, click.userId, operatorIds(), readLog(stateDir), edited, now)
    if (d.kind === 'not-ours') return
    if (d.kind === 'refuse') return await click.respond(d.text)
    const at = new Date(now).toISOString()
    // Recorded before any await, so a second click reads it as answered.
    const option = optionOf(d.asked, d.choice)
    const close: Answer & { how: 'tap' } = { event: 'closed', id: d.asked.id, how: 'tap', choice: d.choice, by: click.userId, evidence: { clickerId: click.userId, text: option, at }, at }
    append(stateDir, close)
    // The notice is held at once (tellThread writes it before its first await), so a restart during the card edit loses nothing; the card
    // is then awaited first: the platform gives a click's update a few seconds, and telling the session can take longer.
    const told = tellThread(d.asked.thread, `The operator chose (${d.choice}) on decision ${d.asked.id} ("${d.asked.question}") at ${at}: ${option}${tokenNote(d.asked)}`, stateDir)
    await click.clearButtons(closedCard(d.asked, outcomeOf(d.asked, close)), { card: true })
      .catch(e => process.stderr.write(`daemon: decision ${d.asked.id}: card not updated: ${(e as Error).message}\n`))
    const r = await told
    if (!r.ok) await safeSend(d.asked.thread, `⚠️ ${d.asked.session} could not be told the answer to decision ${d.asked.id}: ${notTold(r)}`)
  } catch (e) {
    process.stderr.write(`daemon: decision click ${click.customId}: ${(e as Error).message}\n`)
  }
}
