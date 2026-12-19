// `decision`: a session asks the operator to choose, as fields instead of prose. Hydra posts it in the session's own thread with one
// button per option, then records it in decisions.jsonl; an operator's click records the answer and tells the session. The log is the
// one owner of whether a decision is closed, and it survives a daemon restart.
// The thread's session records a typed answer (`answer_decision`) by the operator's message id; hydra reads that message itself.
// A confirm-first is an ask behind one tap; `act_and_report` posts what the session already did, with one Override button. Hydra checks
// the rule each cites against the operator's listed rules files: it refuses an ask the file's ceiling does not allow, and shows an act
// outside its rule as such (the act is done; hiding it would only take away the operator's Override). Hydra never acts.
import { randomBytes } from 'crypto'
import { readFileSync } from 'fs'
import { basename } from 'path'
import { STATE_DIR, gateway } from '../infra/config.js'
import { formatDuration, safeSend } from '../infra/util.js'
import { operatorIds } from '../sessions/access.js'
import { registry, type SessionInfo } from '../sessions/registry.js'
import type { ButtonClick, ButtonDef } from '../gateways/gateway.js'
import { toThread } from './targets.js'
import { on } from '../infra/event-bus.js'
import { KINDS, LETTERS, NONE, appendLog as append, closedLine, decisionOf, expiredBy, isAnswer, openDecisions, readLog, isLesson, offersWhy, whyOf, whyOffer, whyRow, WHYS, type Acted, type Answer, type Asked, type Closed, type Decision, type Entry, type Kind, type Letter, type Lesson, type Override, type TapAnswer, type WhyKind } from '../infra/decision-log.js'
import { parseDuration } from '../shared/constants.js'
import { gatewayProfile, utcClock } from '../shared/gateways/index.js'
import { currentHydraConfig } from '../infra/hydra-config.js'
import { deliberateEnd } from './lifecycle/kill.js'

/** A button on a card: an option's letter, or an act's Override. */
const CLICK_RE = /^decision:([0-9a-f]{10}):([a-d]|override)$/
/** A button on a missed card's why row (whyRow): one per WHYS. */
const WHY_RE = new RegExp(`^decision:([0-9a-f]{10}):why:(${WHYS.join('|')})$`)

/** How this gateway draws a card: a clock time in the reader's own timezone (else UTC), a live relative time if it draws one, and
 *  whether its buttons show their color, so the pick's green button names the pick. */
export type CardDrawing = { clock: (at: Date) => string; relative?: (at: Date) => string; colorsPick: boolean }
export function cardDrawing(): CardDrawing {
  const profile = gatewayProfile(gateway.platform)
  return { clock: profile.clockTime ?? utcClock, ...(gateway.relativeTime && { relative: (at: Date) => gateway.relativeTime!(at) }), colorsPick: profile.colorsButtons }
}

/** `context` as the card shows it: each line a bullet (a bullet the session wrote is not doubled); a single line stays a line. */
function contextLines(context: string | undefined): string[] {
  const lines = (context ?? '').split('\n').map(l => l.trim().replace(/^[-*•]\s+/, '')).filter(Boolean)
  return lines.length > 1 ? lines.map(l => `- ${l}`) : lines
}
/** The rule a card rests on: its words, quoted, and the file it was found in, when it was. */
const ruleText = (rule: string, file: string | undefined) => `📜 "${rule}"${file ? ` (${basename(file)})` : ''}`

/** The card. An ask (🧭) or a confirm (☑️, a prepared act): the question in bold, its context as bullets, the rule it rests on if it
 *  cites one, the session's pick by its text only where the gateway does not color the pick's button, and when it expires, if it
 *  does; the options are on the buttons. An act: what the session did, in bold, its context, the rule it acted on, and why that rule did not
 *  back it, if it did not (one line when it cites none); Override is the one button. The expiry's countdown only where the gateway
 *  draws it live: a written one would go stale on a card left open. No id: the id is the session's. */
export function decisionMessage(a: Pick<Asked, 'kind' | 'question' | 'context' | 'rule' | 'ruleFile' | 'options' | 'pick' | 'expiresAt'> | Pick<Acted, 'did' | 'context' | 'rule' | 'ruleFile' | 'breach'>, draw: CardDrawing): string {
  if ('did' in a) return [`⚡ **Done: ${a.did}**`, ...contextLines(a.context), ...(a.rule ? [ruleText(a.rule, a.ruleFile), ...(a.breach ? [`⚠️ Outside its rule, so this should have been asked first: ${a.breach}.`] : [])] : ['⚠️ On none of your rules, so it should have been asked first.'])].join('\n')
  const at = a.expiresAt ? new Date(a.expiresAt) : undefined
  return [`${a.kind === 'confirm' ? '☑️' : '🧭'} **${a.question}**`, ...contextLines(a.context), ...(a.rule ? [ruleText(a.rule, a.ruleFile)] : []),
    ...(draw.colorsPick ? [] : [`my pick: ${a.options[LETTERS.indexOf(a.pick)]}`]),
    ...(at ? [`⏳ Expires ${draw.clock(at)}${draw.relative ? ` (${draw.relative(at)})` : ''}`] : [])].join('\n')
}

/** The fewest words (runs of letters or digits, not markup) a quote of a rule may have: fewer could be a heading or a fragment, not a rule. */
export const MIN_RULE_WORDS = 3

/** Which listed rules file holds the rule a session cites, by its exact words, and the highest kind that file's rules may back; or why
 *  none does. The words must be on one line, at least MIN_RULE_WORDS of them, and occur exactly once across the listed files, so they name one rule. A file
 *  hydra cannot read refuses: it may hold the words. No refusal repeats the quote: the caller has it, and an act's card shows it.
 *  `line`: the whole line the words are on, trimmed, so two quotes of one rule count as one rule. */
export function ruleHome(rule: string): { file: string; ceiling: Kind; line: string } | string {
  if (/[\r\n]/.test(rule)) return 'a rule is quoted from one line of its file: a quote across lines may join a heading to a rule'
  if ((rule.match(/[\p{L}\p{N}]+/gu) ?? []).length < MIN_RULE_WORDS) return `a rule is quoted by at least ${MIN_RULE_WORDS} of its words, so the quote names a rule, not a heading or a fragment`
  const cfg = currentHydraConfig()
  let found: { file: string; text: string }[] = []
  for (const file of cfg.operatorRules ?? []) {
    let text: string
    try { text = readFileSync(file, 'utf8') } catch (e) { return `hydra cannot read the rules file ${file} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}), so it cannot check the rule` }
    found = [...found, ...Array(text.split(rule).length - 1).fill({ file, text })]
  }
  if (!found.length) return `no rules file listed in hydra.toml's [operator_rules] holds these exact words`
  if (found.length > 1) return `these words occur ${found.length} times in the listed rules files, so they do not name one rule (quote more of it)`
  const { file, text } = found[0]
  // The words are on one line and occur once in this file, so exactly one line holds them.
  return { file, ceiling: cfg.operatorRuleCeilings?.[file] ?? 'acted', line: text.split(/\r?\n/).find(l => l.includes(rule))!.trim() }
}

/** What the rule a kind cites comes to: `refusal`, if the rule does not allow the kind (a rule is required beyond an ask, and its
 *  file's ceiling caps the kind); `ruleLine` and `ruleFile`, the line and the rules file the rule is on, when it was found (ruleHome). */
function ruleStanding(kind: Kind, rule: string | undefined): { refusal?: string; ruleLine?: string; ruleFile?: string } {
  if (!rule) return kind === 'ask' ? {} : { refusal: kind === 'confirm' ? 'a confirm-first cites the operator\'s rule it rests on (rule)' : 'it cites none of the operator\'s rules' }
  const home = ruleHome(rule)
  if (typeof home === 'string') return { refusal: home }
  if (KINDS.indexOf(kind) > KINDS.indexOf(home.ceiling)) return { ruleLine: home.line, ruleFile: home.file, refusal: `the rule is in ${home.file}, which hydra.toml marks ${home.ceiling === 'ask' ? 'ask_only: its rules back only an ask' : 'confirm: its rules back an ask or a confirm-first, not an act-and-report'}` }
  return { ruleLine: home.line, ruleFile: home.file }
}

/** The longest a decision may wait before it expires: a case that needs longer asks again. */
export const MAX_DECISION_EXPIRY_MS = 7 * 86_400_000

/** Room kept on a card for the outcome line its close adds, which is where the operator sees how it ended. */
const OUTCOME_ROOM = 300
const optionOf = (a: Asked, choice: Letter) => a.options[LETTERS.indexOf(choice)]

/** A closed card: the card without its expiry, which no longer applies, and how it ended. Drawn from the record, which a tap's card
 *  matches (a tap on an edited card is refused). */
const closedCard = (a: Decision, outcome: string) => `${decisionMessage({ ...a, expiresAt: undefined }, cardDrawing())}\n${outcome}`

/** How the operator closed a card, as its last line says: their option and whether it was the session's pick, or their override. */
function outcomeOf(d: Decision, c: Answer | Override): string {
  if (c.how === 'override' || d.event === 'acted') return '↩️ You overrode this; the session is told to reverse it.'
  if (c.how === 'typed') return `✅ Answered in the thread: ${c.choice === NONE ? 'none of these' : optionOf(d, c.choice)}`
  return `✅ You picked ${optionOf(d, c.choice)}${c.choice === d.pick ? ' (my pick)' : ` (my pick was ${optionOf(d, d.pick)})`}`
}

/** The why row a card keeps after a close that offers one (whyOffer): optional, one tap. */
export const WHY_PROMPT = 'Why, if it helps?'
export const WHY_LABELS: Record<WhyKind, string> = { once: 'Not this time', never: 'Never this kind', other: 'Other reason…' }
/** The card's text and buttons once `c` closed it: with the why row its line records (whyRow). */
function closedWithRow(d: Decision, c: Answer | Override): { text: string; buttons?: ButtonDef[] } {
  const row = whyRow(c), text = closedCard(d, outcomeOf(d, c))
  return row.length ? { text: `${text}\n${WHY_PROMPT}`, buttons: row.map(w => ({ id: `decision:${d.id}:why:${w}`, label: WHY_LABELS[w], style: 'secondary' })) } : { text }
}
/** What the session is told of the operator's why, so it learns the right lesson: one line per Lesson. A why with no lesson tells it
 *  nothing, since a notice would wake it for none. */
const WHY_TOLD: Record<Lesson, string> = {
  never: 'never do this kind without asking: next time ask first, with nothing done or prepared; a review of misses drafts the ask-only rule line',
  other: 'another reason: if the operator says it in the thread, take the lesson from their words, not your guess',
}

/** Takes a card's buttons off when something other than a tap closes it (a tap clears its own), saying how it ended. */
function closeCard(a: Decision, outcome: string): void {
  gateway.edit(a.thread, a.messageId, closedCard(a, outcome), { clearButtons: true })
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
export async function askDecision(callerSessionId: string | undefined, args: { kind?: string; question: string; options: string[]; pick: string; case?: string; topic?: string; rule?: string; context?: string; token?: string; expires_in?: string }, stateDir = STATE_DIR, now = Date.now()): Promise<string> {
  const caller = callerSessionId ? registry.get(callerSessionId) : undefined
  if (!caller) throw new Error('decision: only a session with its own thread can ask one')
  const kind = (args.kind?.trim().toLowerCase() || 'ask') as NonNullable<Asked['kind']>
  if (kind !== 'ask' && kind !== 'confirm') throw new Error('decision: kind is ask or confirm (an act the session already did is act_and_report)')
  const options = args.options.map(o => o.trim()).filter(Boolean)
  if (options.length < 2 || options.length > LETTERS.length) throw new Error(`decision: give 2 to ${LETTERS.length} options; got ${options.length}`)
  // A confirm-first is a prepared act behind one tap: its two options are doing it and not doing it.
  if (kind === 'confirm' && options.length !== 2) throw new Error(`decision: a confirm-first has two options, such as "Do it" and "Not now"; got ${options.length}`)
  const rule = args.rule?.trim() || undefined
  const { refusal, ruleLine, ruleFile } = ruleStanding(kind, rule)
  if (refusal) throw new Error(`decision: ${refusal}`)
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
  const text = decisionMessage({ ...fields, kind, ...(rule && { rule, ruleFile }), pick: pick as Letter }, cardDrawing())
  const buttons: ButtonDef[] = options.map((o, i) => ({ id: `decision:${id}:${LETTERS[i]}`, label: o, style: LETTERS[i] === pick ? 'success' : 'secondary' }))
  // One message, never chunked, so the buttons sit under the question; formatting can grow it past the length checked here.
  const room = gateway.maxMessageLength - OUTCOME_ROOM
  if (text.length > room) throw new Error(`decision: ${text.length} characters; one card holds ${room}. Shorten the question or context`)
  const key = kase ? caseKey(kase, topic) : undefined
  if (key) {
    const same = openDecisions(readLog(stateDir), threadHasSession, now).find(a => a.case !== undefined && caseKey(a.case, a.topic) === key)
    if (same) throw new Error(`decision: case ${kase} already has an open decision${topic ? ` on topic ${topic}` : ' with no topic'}: ${same.id} "${same.question}", asked by ${same.session}. Wait for its answer${topic ? ', or ask about another topic' : ''}`)
    if (posting.has(key)) throw new Error(`decision: a decision on case ${kase}${topic ? `, topic ${topic},` : ''} is being posted now, and one case holds one open decision per topic. Wait for that decision's answer, or ask about another topic`)
    posting.add(key)
  }
  try {
    const [sent] = await safeSend(caller.threadId, text, { buttons, oneMessage: true })
    if (!sent) throw new Error('decision: the message could not be posted as one message (too long once formatted, or the post failed); nothing is open')
    // A crash between the post and this line leaves buttons that refuse ("no record"): accepted.
    append(stateDir, { event: 'asked', kind, id, session: caller.tmuxName, thread: caller.threadId, messageId: sent, ...fields, pick: pick as Letter, ...(rule && { rule }), ...(ruleLine && { ruleLine }), ...(ruleFile && { ruleFile }), ...(args.token?.trim() && { token: args.token.trim() }) })
  } finally {
    if (key) posting.delete(key)
  }
  return `decision ${id} posted; the operator's click comes back to you as a message${expiresIn ? `. Unanswered by ${fields.expiresAt}, it expires and you are told: apply your own default` : ''}`
}

/** `act_and_report`: the session already acted on one of the operator's rules and reports it in its own thread, with one Override
 *  button. Hydra does not gate the act, which is done: one whose rule is in no listed file, or in a file whose ceiling is below an act,
 *  is still posted and recorded, with why (`breach`), and is a miss. An Override tells the session to reverse what it did, and is a miss. */
export async function actAndReport(callerSessionId: string | undefined, args: { did: string; rule?: string; context?: string; case?: string; topic?: string; token?: string }, stateDir = STATE_DIR, now = Date.now()): Promise<string> {
  const caller = callerSessionId ? registry.get(callerSessionId) : undefined
  if (!caller) throw new Error('act_and_report: only a session with its own thread can report one')
  const did = args.did.trim(), rule = args.rule?.trim() || undefined
  if (!did) throw new Error('act_and_report: say what you did (did)')
  const { refusal: breach, ruleLine, ruleFile } = ruleStanding('acted', rule)
  const kase = args.case?.trim() || undefined, topic = args.topic?.trim() || undefined
  if (topic && !kase) throw new Error('act_and_report: topic says what about a case the act was; give the case too')
  const id = randomBytes(5).toString('hex')
  const fields = { ...(kase && { case: kase }), ...(topic && { topic }), did, ...(args.context?.trim() && { context: args.context.trim() }), ...(rule && { rule }), ...(ruleLine && { ruleLine }), ...(ruleFile && { ruleFile }), ...(breach && { breach }), ...(args.token?.trim() && { token: args.token.trim() }) }
  const text = decisionMessage(fields, cardDrawing())
  const room = gateway.maxMessageLength - OUTCOME_ROOM
  if (text.length > room) throw new Error(`act_and_report: ${text.length} characters; one card holds ${room}. Shorten what you did or the context`)
  const [sent] = await safeSend(caller.threadId, text, { buttons: [{ id: `decision:${id}:override`, label: 'Override', style: 'danger' }], oneMessage: true })
  if (!sent) throw new Error('act_and_report: the message could not be posted as one message (too long once formatted, or the post failed); nothing was recorded')
  append(stateDir, { event: 'acted', id, session: caller.tmuxName, thread: caller.threadId, messageId: sent, ...fields, at: new Date(now).toISOString() })
  return `act ${id} reported${breach ? `, outside its rule: ${breach}. The operator sees that on the card and it counts as a miss; next time, ask first with decision` : ''}; if the operator overrides it, you are told as a message: then reverse what you did`
}

/** `answer_decision`: the thread's session records the operator's typed reply to a decision asked in its thread (a successor may record
 *  one its predecessor asked). Hydra reads the message by id from the thread and stores the platform's text, never the session's. */
export async function answerDecision(callerSessionId: string | undefined, args: { id: string; choice: string; message_id: string }, stateDir = STATE_DIR, now = Date.now()): Promise<string> {
  const caller = callerSessionId ? registry.get(callerSessionId) : undefined
  if (!caller) throw new Error('answer_decision: only a session with its own thread can use it')
  const log = readLog(stateDir)
  const found = decisionOf(log, args.id)
  if (found?.event === 'acted' && found.thread === caller.threadId) throw new Error(`answer_decision: ${found.id} is an act you reported, not a question; the operator overrides it with its button`)
  const asked = found?.event === 'asked' ? found : undefined
  if (!asked || asked.thread !== caller.threadId) {
    const open = openDecisions(log, t => t === caller.threadId, now).map(a => `${a.id} "${a.question}" (${a.options.map((o, i) => `${LETTERS[i]}: ${o}`).join(', ')})`)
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
const tokenNote = (a: Decision) => a.token ? ` (your token: ${a.token})` : ''

/** Closes every decision past its `expiresAt` with no close yet: an `expired` line (never an answer, in no rate), the card's buttons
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
 *  moved on). Final: nothing after a void counts, and the decision is left out of every rate. */
export function voidDecision(callerSessionId: string | undefined, args: { id: string; why: string }, stateDir = STATE_DIR, now = Date.now()): string {
  const caller = callerSessionId ? registry.get(callerSessionId) : undefined
  if (!caller) throw new Error('void_decision: only a session with its own thread can use it')
  const why = args.why.trim()
  if (!why) throw new Error('void_decision: say why it no longer stands')
  if ([...why].length > VOID_REASON_MAX) throw new Error(`void_decision: the reason is shown on the card, so keep it to ${VOID_REASON_MAX} characters; got ${[...why].length}`)
  const log = readLog(stateDir)
  const found = decisionOf(log, args.id)
  if (!found || found.thread !== caller.threadId) throw new Error(`void_decision: no decision ${args.id} was asked in your thread`)
  // The Override is the operator's veto on an act; a void would take it away and drop a likely miss from every rate.
  if (found.event === 'acted') throw new Error(`void_decision: ${found.id} is an act; it stands until the operator overrides it. If you reversed it yourself, say so in the thread`)
  const asked = found
  const current = closedLine(log, asked.id)
  if (current && !isAnswer(current)) throw new Error(`void_decision: decision ${asked.id} is already closed (${current.how})`)
  const at = new Date(now).toISOString()
  append(stateDir, { event: 'closed', id: asked.id, how: 'voided', by: caller.tmuxName, evidence: { text: why, at }, at })
  const had = current ? ` (the operator had chosen ${current.choice === NONE ? 'none of these' : optionOf(asked, current.choice)})` : ''
  closeCard(asked, `🚫 Voided by ${caller.tmuxName}${had}: ${why}`)
  return `decision ${asked.id} voided${current ? '; the operator\'s answer no longer counts' : ''}`
}

/** What a deliberate kill of a thread's session withdraws: its asks still waiting on the operator (not closed, not past their expiry,
 *  which the sweep closes) and its acts still standing (their Override goes). The one list the kill's decision, the withdrawal and
 *  its notice read. */
export function withdrawableDecisions(log: Entry[], threadId: string, now: number): Decision[] {
  return log.filter((d): d is Decision => (d.event === 'asked' || d.event === 'acted') && d.thread === threadId && !(d.event === 'asked' && expiredBy(d, now)) && !closedLine(log, d.id))
}
const named = (d: Decision) => d.event === 'acted' ? `act ${d.id} "${d.did}"` : `decision ${d.id} "${d.question}"`
/** The line that names what a kill withdrew: posted in the thread, given back to whoever killed, and posted in the parent channel when
 *  the thread is deleted (`lead` says so). */
export const withdrawnText = (ds: Decision[], lead = 'Withdrawn with the kill'): string => `${lead}: ${ds.map(named).join('; ')}.`
/** The thread's decisions whose counting close is a withdrawal at or after line `from` of the log: what kills withdrew, as the log
 *  records it. A position, not a clock: the log is append-only, so a line past `from` was written after it was read. */
export function withdrawnFrom(log: Entry[], threadId: string, from = 0): Decision[] {
  return log.filter((d): d is Decision => (d.event === 'asked' || d.event === 'acted') && d.thread === threadId && ((c) => c?.how === 'withdrawn' && log.indexOf(c) >= from)(closedLine(log, d.id)))
}

/** What a kill of `info` does to its thread's decisions: why it waits, decided before it runs; or, read after it ran, the line naming
 *  what it withdrew (`withdrew`, from the log, so an ask posted while the kill ran is named too). `held`: the killer is a session,
 *  through `kill_session` (main's too: a kill is authority over the session, not over the
 *  operator's questions), and did not pass drop_decisions; `hydra kill` from a session's shell, its token checked (main's shell is the operator's). Only an ask holds a kill: nothing waits on an act. A kill that is not
 *  deliberate (a guest's) withdraws nothing, so nothing holds it. The operator's own kill is never held. The killer is told what was
 *  withdrawn as well as the thread: a destroy deletes the thread, and the notice with it. */
export function killDecisions(info: SessionInfo, held: boolean, stateDir = STATE_DIR, now = Date.now()): { refusal: string } | { withdrew: () => string | undefined } {
  const waiting = held && deliberateEnd(info) ? withdrawableDecisions(readLog(stateDir), info.threadId, now).filter(d => d.event === 'asked') : []
  if (waiting.length) return { refusal: `cannot kill ${info.tmuxName} — its thread has ${waiting.length === 1 ? 'a decision' : `${waiting.length} decisions`} waiting on the operator: ${waiting.map(named).join('; ')}. Nothing was killed. Wait for the answer, or kill anyway with drop_decisions: true (hydra kill: --drop-decisions): each of its decisions and acts is withdrawn, its card says so, and you are told which, as is the thread (its parent channel, if you destroy it)` }
  const from = readLog(stateDir).length
  return { withdrew: () => { const ds = withdrawnFrom(readLog(stateDir), info.threadId, from); return ds.length ? withdrawnText(ds) : undefined } }
}

/** A deliberate kill: the thread's decisions stopped being open when it lost its session (openDecisions); this records why, for the
 *  log, takes the buttons off each card, and names them all in the thread, so a kill by hand or by a session drops nothing unnamed.
 *  A handoff, fork, respawn or crash keeps the thread's session, so its decisions stay open. */
export function withdrawThread(threadId: string, stateDir = STATE_DIR, now = Date.now()): Decision[] {
  const at = new Date(now).toISOString()
  const out = withdrawableDecisions(readLog(stateDir), threadId, now)
  for (const a of out) {
    append(stateDir, { event: 'closed', id: a.id, how: 'withdrawn', by: 'hydra', evidence: { text: 'the session in its thread was killed', at }, at })
    // An act stands: only the Override goes, with no session left to reverse it.
    closeCard(a, a.event === 'acted' ? 'The session that did this was killed, so no one is left to reverse it: Override is off.' : 'Withdrawn: the session in this thread was killed.')
  }
  if (out.length) void safeSend(threadId, withdrawnText(out)).catch(e => process.stderr.write(`daemon: decisions withdrawn in ${threadId}: notice not posted: ${(e as Error).message}\n`))
  return out
}

export function bindDecisionWithdrawals(stateDir = STATE_DIR): () => void {
  const offDeath = on('session:death', ({ threadId, deliberate }) => { if (deliberate) withdrawThread(threadId, stateDir) }, 'decisions: withdraw the open decisions of a thread whose session was killed on purpose')
  // A deleted thread takes its withdrawal notice with it, so its parent channel is told what was withdrawn from it.
  const offDestroyed = on('thread:destroyed', ({ threadId, parentChannelId }) => {
    const ds = withdrawnFrom(readLog(stateDir), threadId)
    if (ds.length && parentChannelId) void safeSend(parentChannelId, withdrawnText(ds, `Withdrawn from thread ${threadId}, now deleted`)).catch(e => process.stderr.write(`daemon: decisions withdrawn from ${threadId}: notice not posted: ${(e as Error).message}\n`))
  }, 'decisions: name in the parent channel what was withdrawn from a deleted thread')
  return () => { offDeath(); offDestroyed() }
}

/** What a tap on a closed decision is told, by how it closed. A withdrawn ask still takes a tap (an answer outranks a withdrawal); a
 *  withdrawn act does not (no session is left that did it). A close of a kind this build does not know gets a generic text. */
const CLOSED_REFUSAL: Record<Exclude<Closed['how'], 'tap' | 'typed'> | 'answered', string> = {
  answered: 'This decision is already answered. To change it, say so in the thread.',
  expired: 'This decision expired unanswered, and the session was told. Nothing was recorded.',
  voided: 'The session voided this decision: its case moved on. Nothing was recorded.',
  override: 'You already overrode this; the session was told to reverse it.',
  withdrawn: 'The session that did this was killed, so no one is left to reverse it: Override is off. Nothing was recorded.',
}

export type DecisionClick =
  | { kind: 'not-ours' }
  | { kind: 'refuse'; text: string }
  | { kind: 'answer'; asked: Asked; choice: Letter }
  | { kind: 'override'; act: Acted }

/** What a click means, from the log alone: only the operator answers, and only an open decision. */
export function decideDecisionClick(customId: string, userId: string, operators: string[], log: Entry[], edited: boolean | undefined, hasSession: (thread: string) => boolean, now: number): DecisionClick {
  const m = CLICK_RE.exec(customId)
  if (!m) return { kind: 'not-ours' }
  if (!operators.includes(userId)) return { kind: 'refuse', text: "Only hydra.toml's operator answers a decision." }
  const asked = decisionOf(log, m[1])
  if (!asked) return { kind: 'refuse', text: 'hydra has no record of this decision.' }
  // An answer outranks a withdrawal, by tap as by typed reply: an ask's card whose withdrawal edit failed, in a thread with a session
  // again, still takes a tap (one whose edit landed is refused below as edited). An act's does not: a later session did not do it.
  const closed = closedLine(log, m[1])
  if (closed && (closed.how !== 'withdrawn' || asked.event === 'acted')) return { kind: 'refuse', text: CLOSED_REFUSAL[isAnswer(closed) ? 'answered' : closed.how] ?? 'This decision is closed. Nothing was recorded.' }
  // Past its expiry, a decision is closed whether or not the sweep has written it yet: silence was its answer.
  if (asked.event === 'asked' && expiredBy(asked, now)) return { kind: 'refuse', text: CLOSED_REFUSAL.expired }
  if ((asked.event === 'acted') !== (m[2] === 'override')) return { kind: 'refuse', text: 'This button does not belong to this card. Nothing was recorded.' }
  if (!hasSession(asked.thread)) return { kind: 'refuse', text: 'No session is in this thread to act on your answer. Nothing was recorded.' }
  if (edited !== false) return { kind: 'refuse', text: edited ? 'This card was edited after hydra posted it, so it may not show what you would be choosing. Nothing was recorded; ask the session to post it again.' : "hydra can't tell whether this card was edited after it was posted. Nothing was recorded; ask the session to post it again." }
  return asked.event === 'acted' ? { kind: 'override', act: asked } : { kind: 'answer', asked, choice: m[2] as Letter }
}

export type WhyClick = { kind: 'not-ours' } | { kind: 'refuse'; text: string } | { kind: 'why'; decision: Decision; closed: Answer | Override; why: WhyKind }

/** What a tap on a why row means, from the log alone: only the operator says why, once, and only of a guess that missed. No edit check:
 *  the row is on a card hydra itself redrew. */
export function decideWhyClick(customId: string, userId: string, operators: string[], log: Entry[]): WhyClick {
  const m = WHY_RE.exec(customId)
  if (!m) return { kind: 'not-ours' }
  if (!operators.includes(userId)) return { kind: 'refuse', text: "Only hydra.toml's operator says why." }
  const d = decisionOf(log, m[1])
  if (!d) return { kind: 'refuse', text: 'hydra has no record of this decision.' }
  const closed = closedLine(log, d.id)
  // A typed answer may since have changed the tap's choice, or the session voided the decision: the close that counts offers no row.
  if (!offersWhy(closed) || !whyRow(closed).includes(m[2] as WhyKind)) return { kind: 'refuse', text: 'This decision no longer has a miss to explain. Nothing was recorded.' }
  if (whyOf(log, d.id)) return { kind: 'refuse', text: 'You already said why on this one. Nothing was recorded.' }
  return { kind: 'why', decision: d, closed, why: m[2] as WhyKind }
}

/** Records the operator's why, closes the row with their answer on it, and tells the session what lesson, if any, to take. */
async function whyClick(click: ButtonClick, stateDir: string, now: number): Promise<void> {
  const w = decideWhyClick(click.customId, click.userId, operatorIds(), readLog(stateDir))
  if (w.kind === 'not-ours') return
  if (w.kind === 'refuse') return await click.respond(w.text)
  const at = new Date(now).toISOString()
  // Recorded before any await, so a second tap reads it as said.
  append(stateDir, { event: 'why', id: w.decision.id, why: w.why, by: click.userId, at })
  await click.clearButtons(closedCard(w.decision, `${outcomeOf(w.decision, w.closed)}\nWhy: ${WHY_LABELS[w.why]}`))
    .catch(e => process.stderr.write(`daemon: decision ${w.decision.id}: card not updated: ${(e as Error).message}\n`))
  if (!isLesson(w.why) || !threadHasSession(w.decision.thread)) return
  const r = await toThread(w.decision.thread, `The operator said why your guess on decision ${w.decision.id} missed: ${WHY_TOLD[w.why]}`, { initiator: 'decision', source: 'decision', queue: true }, false)
  if (!r.ok) await safeSend(w.decision.thread, `⚠️ ${w.decision.session} could not be told why decision ${w.decision.id} missed: ${r.reason}`)
}

export async function decisionClick(click: ButtonClick, stateDir = STATE_DIR, now = Date.now()): Promise<void> {
  try {
    if (WHY_RE.test(click.customId)) return await whyClick(click, stateDir, now)
    if (!CLICK_RE.test(click.customId)) return
    // hydra edits a card only to close it, so one edited before the tap may not show what the operator is choosing (the asking session
    // can edit its own messages). Asked before the log is read: nothing may await between that read and the append.
    const edited = await (click.edited?.() ?? Promise.resolve(undefined)).catch(() => undefined)
    const d = decideDecisionClick(click.customId, click.userId, operatorIds(), readLog(stateDir), edited, threadHasSession, now)
    if (d.kind === 'not-ours') return
    if (d.kind === 'refuse') return await click.respond(d.text)
    const at = new Date(now).toISOString()
    if (d.kind === 'override') {
      // Recorded before any await, so a second click reads it as overridden.
      const close: Override = { event: 'closed', id: d.act.id, how: 'override', by: click.userId, evidence: { clickerId: click.userId, text: 'Override', at }, at }
      // The row offered is recorded with the close: what a why's count is of, read later, is what this card showed.
      const line: Override = { ...close, offered: whyOffer(d.act, close) }
      append(stateDir, line)
      // An override is always a miss: the card keeps a why row.
      const card = closedWithRow(d.act, line)
      await click.respond(card.text, card.buttons)
        .catch(e => process.stderr.write(`daemon: decision ${d.act.id}: card not updated: ${(e as Error).message}\n`))
      const r = await toThread(d.act.thread, `The operator overrode act ${d.act.id} ("${d.act.did}") at ${at}: reverse what you did${tokenNote(d.act)}`, { initiator: 'decision', source: 'decision', queue: true }, false)
      if (!r.ok) await safeSend(d.act.thread, `⚠️ ${d.act.session} could not be told of the override of act ${d.act.id}: ${r.reason}`)
      return
    }
    // Recorded before any await, so a second click reads it as answered.
    const option = optionOf(d.asked, d.choice)
    const close: TapAnswer = { event: 'closed', id: d.asked.id, how: 'tap', choice: d.choice, by: click.userId, evidence: { clickerId: click.userId, text: option, at }, at }
    const offered = whyOffer(d.asked, close)
    const line: TapAnswer = offered.length ? { ...close, offered } : close
    append(stateDir, line)
    // The card first: the platform gives a click's update a few seconds, and telling the session can take longer. A miss keeps a why row.
    const card = closedWithRow(d.asked, line)
    await (card.buttons ? click.respond(card.text, card.buttons) : click.clearButtons(card.text))
      .catch(e => process.stderr.write(`daemon: decision ${d.asked.id}: card not updated: ${(e as Error).message}\n`))
    const r = await toThread(d.asked.thread, `The operator picked (${d.choice}) on decision ${d.asked.id} ("${d.asked.question}") at ${at}: ${option}${tokenNote(d.asked)}`, { initiator: 'decision', source: 'decision', queue: true }, false)
    if (!r.ok) await safeSend(d.asked.thread, `⚠️ ${d.asked.session} could not be told the answer to decision ${d.asked.id}: ${r.reason}`)
  } catch (e) {
    process.stderr.write(`daemon: decision click ${click.customId}: ${(e as Error).message}\n`)
  }
}
