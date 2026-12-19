// `decision`: a session asks the operator to choose, as fields instead of prose. Hydra posts it in the session's own thread with one
// button per option, then records it in decisions.jsonl; an operator's click records the answer and tells the session. The log is the
// one owner of whether a decision is closed, and it survives a daemon restart.
// The thread's session records a typed answer (`answer_decision`) by the operator's message id; hydra reads that message itself.
// A confirm-first is an ask behind one tap; `act_and_report` posts what the session already did, with one Override button. Hydra checks
// the rule each cites against the operator's listed rules files: it refuses an ask the file's ceiling does not allow, and shows an act
// outside its rule as such (the act is done; hiding it would only take away the operator's Override). Hydra never acts.
import { randomBytes } from 'crypto'
import { readFileSync } from 'fs'
import { cutMarks, withoutMarks } from '../shared/hydra-marks.js'
import { changeTold, noteChangeTold, rulesApproval, toldKey } from '../infra/rules-approval.js'
import { basename } from 'path'
import { STATE_DIR, gateway } from '../infra/config.js'
import { formatDuration, safeSend } from '../infra/util.js'
import { operatorIds } from '../sessions/access.js'
import { registry, type SessionInfo } from '../sessions/registry.js'
import type { ButtonClick, ButtonDef } from '../gateways/gateway.js'
import { deliverAllHeld, notTold, tellThread } from './decision-notices.js'
import { on } from '../infra/event-bus.js'
import { refreshDashboard } from './dashboard.js'
import { KINDS, LETTERS, NONE, appendLog, answerOf, closedLine, decisionOf, expiredBy, isAnswer, openDecisions, readLog, isLesson, offersWhy, whyOf, whyCloseOf, whyOffer, whyRow, WHYS, WHY_LABELS, type Acted, type Answer, type Asked, type Closed, type Decision, type Entry, type Kind, type Letter, type Lesson, type Override, type TapAnswer, type WhyKind } from '../infra/decision-log.js'
import { OUTCOME_ROOM, parseDuration } from '../shared/constants.js'
import { clean } from '../shared/untrusted-text.js'
import type { ParsedToolCall, ToolArgsMap } from '../shared/tool-args.js'
import { gatewayProfile, utcClock } from '../shared/gateways/index.js'
import { currentHydraConfig } from '../infra/hydra-config.js'
import { deliberateEnd } from './lifecycle/kill.js'

/** Every line the log takes goes through here. A card opening or closing changes what a board shows, and a board whose session already
 *  needs the operator is skipped by its status key, so the card says so itself rather than wait for the periodic refresh. */
function append(stateDir: string, e: Entry): void {
  appendLog(stateDir, e)
  if (e.event === 'asked' || e.event === 'acted' || e.event === 'closed') refreshDashboard()
}

/** A button on a card: an option's letter, or an act's Override. */
const CLICK_RE = new RegExp(`^decision:([0-9a-f]{10}):([${LETTERS.join('')}]|override)$`)
/** A button on a missed card's why row (whyRow): one per WHYS. */
const WHY_RE = new RegExp(`^decision:([0-9a-f]{10}):why:(${WHYS.join('|')})$`)

/** How this gateway draws a card: a clock time in the reader's own timezone (else UTC), a live relative time if it draws one, and
 *  whether its buttons show their color, so the pick's green button names the pick. */
export type CardDrawing = { clock: (at: Date) => string; relative?: (at: Date) => string }
export function cardDrawing(): CardDrawing {
  const profile = gatewayProfile(gateway.platform)
  return { clock: profile.clockTime ?? utcClock, ...(gateway.relativeTime && { relative: (at: Date) => gateway.relativeTime!(at) }) }
}

/** Text a session wrote, as the card may show it: cleaned of every invisible and direction-changing character (`clean`), a CR or a Unicode
 *  line or paragraph separator read as the line break it may draw as, no hydra mark anywhere in it (withoutMarks: a session has none to
 *  place), a run of spaces within a line one space (the gap a removed mark leaves; no check depends on it, as removing a mark already leaves nothing to draw), and no line starting
 *  as hydra's do, with a custom emoji's `:name:` or however markdown wraps it (cutMarks). The words stay. */
export const sessionText = (text: string): string =>
  clean(text.replace(/\r\n?|[\u2028\u2029\u0085\u000B\u000C]/g, '\n')).split('\n').map(l => cutMarks(withoutMarks(cutMarks(l)).replace(/(\S)[ \t\u00A0\u2800]{2,}/g, '$1 '))).join('\n').trim()

/** A session's word that is one line on the card, a rule's quote or a button's label: cleaned, and its whitespace (a line break included) one space. */
export const oneCleanLine = (text: string): string => withoutMarks(clean(text)).replace(/\s+/g, ' ').trim()

/** A decision card is hydra's: a session may not rewrite or delete it with `edit_message` or `delete_message` (an edit would put words of its
 *  own on a card the operator reads as hydra's, with the buttons still live). It voids the decision instead. Throws for a message id the log holds as a card. */
export function decisionCardRefusal(messageId: string, stateDir = STATE_DIR): void {
  if (readLog(stateDir).some(e => (e.event === 'asked' || e.event === 'acted') && e.messageId === messageId)) throw new Error('a decision card is hydra\'s: it cannot be edited or deleted by a session; void it with void_decision')
}

/** `context` as the card shows it: each line a bullet (a bullet the session wrote is not doubled); a single line stays a line. */
function contextLines(context: string | undefined): string[] {
  const lines = (context ?? '').split('\n').map(l => cutMarks(l.trim().replace(/^[-*•]\s+/, '')).trim()).filter(Boolean)
  return lines.length > 1 ? lines.map(l => `- ${l}`) : lines
}
/** The rule a card rests on: its words, quoted, and the file it was found in, when it was. */
const ruleText = (rule: string, file: string | undefined) => `📜 "${rule}"${file ? ` (${basename(file)})` : ''}`

/** The card. An ask (🧭) or a confirm (☑️, a prepared act): the question in bold, its context as bullets, the rule it rests on if it
 *  cites one, and when it expires, if it does; the options are on the buttons, the session's pick the green one. An act: what the session did, in bold, its context, the rule it acted on, and why that rule did not
 *  back it, if it did not (one line when it cites none); Override is the one button. The expiry's countdown only where the gateway
 *  draws it live: a written one would go stale on a card left open. No id: the id is the session's. */
export function decisionMessage(a: Pick<Asked, 'kind' | 'question' | 'context' | 'rule' | 'ruleFile' | 'expiresAt'> | Pick<Acted, 'did' | 'context' | 'rule' | 'ruleFile' | 'breach'>, draw: CardDrawing): string {
  if ('did' in a) return [`⚡ **Done: ${a.did}**`, ...contextLines(a.context), ...(a.rule ? [ruleText(a.rule, a.ruleFile), ...(a.breach ? [`⚠️ Outside its rule, so this should have been asked first: ${a.breach}.`] : [])] : ['⚠️ On none of your rules, so it should have been asked first.'])].join('\n')
  const at = a.expiresAt ? new Date(a.expiresAt) : undefined
  return [`${a.kind === 'confirm' ? '☑️' : '🧭'} **${a.question}**`, ...contextLines(a.context), ...(a.rule ? [ruleText(a.rule, a.ruleFile)] : []),
    ...(at ? [`⏳ Expires ${draw.clock(at)}${draw.relative ? ` (${draw.relative(at)})` : ''}`] : [])].join('\n')
}

/** The fewest words (runs of letters or digits, not markup) a quote of a rule may have: fewer could be a heading or a fragment, not a rule. */
export const MIN_RULE_WORDS = 3

/** Which listed rules file holds the rule a session cites, by its exact words, and the highest kind that file's rules may back; or why
 *  none does. The words must be on one line, at least MIN_RULE_WORDS of them, and occur exactly once across the listed files, so they name one rule. A file
 *  hydra cannot read refuses: it may hold the words. No refusal repeats the quote: the caller has it, and an act's card shows it.
 *  `line`: the whole line the words are on, trimmed, so two quotes of one rule count as one rule. `text`: the file as read, for the approval check. */
export function ruleHome(rule: string): { file: string; ceiling: Kind; line: string; text: string } | string {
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
  return { file, ceiling: cfg.operatorRuleCeilings?.[file] ?? 'act', line: text.split(/\r?\n/).find(l => l.includes(rule))!.trim(), text }
}

/** What the rule a kind cites comes to: `refusal`, if the rule does not allow the kind (a rule is required beyond an ask, and its
 *  file's ceiling caps the kind); `ruleLine` and `ruleFile`, the line and the rules file the rule is on, when it was found (ruleHome). */
function ruleStanding(kind: Kind, rule: string | undefined, stateDir: string): { refusal?: string; ruleLine?: string; ruleFile?: string; changedFile?: { file: string; text: string } } {
  if (!rule) return kind === 'ask' ? {} : { refusal: kind === 'confirm' ? 'a confirm-first cites the operator\'s rule it rests on (rule)' : 'it cites none of the operator\'s rules' }
  const home = ruleHome(rule)
  if (typeof home === 'string') return { refusal: home }
  // A rule is cited only as the operator approved its file (infra/rules-approval.ts), since a session can write it: an ask's card shows the rule
  // line as hydra's own, so the words on it must be words the operator approved.
  const backs = 'its rules back nothing'
  const approval = rulesApproval(stateDir, home.file, home.text)   // the text ruleHome read: one read, so a file that vanished is ruleHome's refusal
  if (approval === 'unrecorded') return { refusal: `the rules file ${home.file} has no approval on record, so ${backs}; the operator approves it by hydra init, or by approving an edit of it (hydra config propose --file)` }
  if (approval === 'changed') return { changedFile: { file: home.file, text: home.text }, refusal: `the rules file ${home.file} changed since the operator approved it, outside a config proposal, so ${backs}; edit it only with hydra config propose --file` }
  if (KINDS.indexOf(kind) > KINDS.indexOf(home.ceiling)) return { ruleLine: home.line, ruleFile: home.file, refusal: `the rule is in ${home.file}, which hydra.toml marks ${home.ceiling === 'ask' ? 'ask_only: its rules back only an ask' : 'confirm: its rules back an ask or a confirm-first, not an act-and-report'}` }
  return { ruleLine: home.line, ruleFile: home.file }
}

/** Tells the operator, once for each text the file takes on between approvals, in the thread of the session that cited it, that a rules file changed
 *  outside a config proposal: the refusal reaches only the session, which may be the one that edited it. */
async function tellRulesChanged(threadId: string, stateDir: string, { file, text }: { file: string; text: string }): Promise<void> {
  const key = toldKey(stateDir, text)   // before the send, and the one stored: an approval landing during it is not part of what was told
  if (changeTold(file, key)) return
  const sent = await safeSend(threadId, `⚠️ The rules file ${file} changed outside a config proposal, so its rules back nothing until you approve it again. Edit it with \`hydra config propose --file\`.`)
  if (sent.length) noteChangeTold(file, key)   // only once the thread has it: safeSend swallows a failed send, and the next citation tries again
}

/** The longest a decision may wait before it expires: a case that needs longer asks again. */
export const MAX_DECISION_EXPIRY_MS = 7 * 86_400_000

/** What a withdrawn act's card says: the act stands, and only its Override goes. */
const ACT_WITHDRAWN = 'The session that did this was killed, so no one is left to reverse it: Override is off.'
const optionOf = (a: Asked, choice: Letter) => a.options[LETTERS.indexOf(choice)]

/** A closed card: the card without its expiry, which no longer applies, and how it ended. Drawn from the record, which a tap's card
 *  matches (a tap on an edited card is refused). */
const closedCard = (a: Decision, outcome: string) => `${decisionMessage({ ...a, expiresAt: undefined }, cardDrawing())}\n${outcome}`

/** How the operator closed a card, as its last line says: their option and whether it was the session's pick, or their override. */
function outcomeOf(d: Decision, c: Answer | Override): string {
  if (c.how === 'override' || d.event === 'acted') return '↩️ You overrode this; the session is told to reverse it.'
  if (c.how === 'typed') return `✅ Answered in the thread: ${c.choice === NONE ? 'none of these' : optionOf(d, c.choice)}`
  return `✅ You chose ${optionOf(d, c.choice)}${c.choice === d.pick ? ' (my pick)' : ` (my pick was ${optionOf(d, d.pick)})`}`
}

/** The why row a card keeps after a close that offers one (whyOffer): optional, one tap. */
const WHY_PROMPT = 'Why, if it helps?'
/** The card's text and buttons once `c` closed it: with the why row its line records (whyRow). */
function closedWithRow(d: Decision, c: Answer | Override): { text: string; buttons?: ButtonDef[] } {
  const row = whyRow(c), text = closedCard(d, outcomeOf(d, c))
  return row.length ? { text: `${text}\n${WHY_PROMPT}`, buttons: whyButtons(d.id, row) } : { text }
}
/** The buttons of a why row: one per why it offers. */
const whyButtons = (id: string, row: readonly WhyKind[]): ButtonDef[] => row.map(w => ({ id: `decision:${id}:why:${w}`, label: WHY_LABELS[w], style: 'secondary' }))
/** What the session is told of the operator's why, so it learns the right lesson: one line per Lesson. A why with no lesson tells it
 *  nothing, since a notice would wake it for none. */
const WHY_TOLD: Record<Lesson, string> = {
  never: 'never do this kind without asking: next time ask first, with nothing done or prepared; a review of misses drafts the ask-only rule line',
  other: 'another reason: if the operator says it in the thread, take the lesson from their words, not your guess',
}

/** Takes a card's buttons off when something other than a tap closes it (a tap clears its own), saying how it ended. */
function closeCard(a: Decision, outcome: string): void {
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

/** Deliberate ends so far, and the last of each thread, in memory (a count, not a clock: two in one millisecond still order). A card is
 *  posted across an await, and a kill that ran in it withdrew nothing (the card was not in the log yet) and left the thread with no session:
 *  the line just recorded would stay open, buttons live, with nobody to act on the answer. So a post notes the count before it starts and,
 *  once recorded, withdraws its own thread's decisions if a deliberate end of that thread came after. A crash, a handoff or an idle end is
 *  no deliberate end (`session:death`'s `deliberate`): the card stays open for the session that takes the thread. */
let deliberateEnds = 0
const endedAt = new Map<string, number>()
const noteDeliberateEnd = (threadId: string): void => { endedAt.set(threadId, ++deliberateEnds) }
/** Threads destroyed, with when: a card whose post was still in flight when its thread was deleted lands in a thread that is gone, so it is
 *  withdrawn the moment it is recorded, with nothing edited or posted there. A thread id is never reused, so the marker is kept for as
 *  long as a post can be in flight (a day, dropped on the sweep) and no longer. */
const destroyedAt = new Map<string, { at: number; parentChannelId?: string }>()
const DESTROYED_KEPT_MS = 86_400_000
const forgetOldDestroyed = (now: number): void => { for (const [id, d] of destroyedAt) if (now - d.at > DESTROYED_KEPT_MS) destroyedAt.delete(id) }
export const _clearEndedForTesting = (): void => { endedAt.clear(); destroyedAt.clear() }
/** A deleted thread takes its withdrawal notice with it, so the parent channel, where it is known, is told what was withdrawn from it. */
function nameToParent(parentChannelId: string | undefined, threadId: string, ds: Decision[]): void {
  if (!ds.length || !parentChannelId) return
  void safeSend(parentChannelId, withdrawnText(ds, `Withdrawn from thread ${threadId}, now deleted`)).catch(e => process.stderr.write(`daemon: decisions withdrawn from ${threadId}: notice not posted: ${(e as Error).message}\n`))
}
function withdrawIfEndedSince(threadId: string, since: number, stateDir: string, now: number): void {
  const destroyed = destroyedAt.get(threadId)
  if (destroyed) nameToParent(destroyed.parentChannelId, threadId, withdrawThread(threadId, stateDir, now, 'destroyed'))
  else if ((endedAt.get(threadId) ?? 0) > since) withdrawThread(threadId, stateDir, now)
}

/** Posts the decision in the caller's own thread, then records it. Returns the tool's answer text; throws what the session got wrong. */
export async function askDecision(callerSessionId: string | undefined, args: { kind?: string; question: string; options: string[]; pick: string; case?: string; topic?: string; rule?: string; context?: string; token?: string; expires_in?: string }, stateDir = STATE_DIR, now = Date.now()): Promise<string> {
  const caller = callerOf(callerSessionId, 'decision', 'ask one')
  const question = sessionText(args.question), context = sessionText(args.context ?? '')
  if (!question) throw new Error('decision: say the question; it is the first line of the card')
  const kind = (args.kind?.trim().toLowerCase() || 'ask') as NonNullable<Asked['kind']>
  if (kind !== 'ask' && kind !== 'confirm') throw new Error('decision: kind is ask or confirm (an act the session already did is act_and_report)')
  const options = args.options.map(oneCleanLine)
  const empty = options.findIndex(o => !o)
  if (empty >= 0) throw new Error(`decision: option (${LETTERS[empty] ?? empty + 1}) is empty; each option is a button's whole label, and the letters follow the order you give`)
  if (options.length < 2 || options.length > LETTERS.length) throw new Error(`decision: give 2 to ${LETTERS.length} options; got ${options.length}`)
  // A confirm-first is a prepared act behind one tap: its two options are doing it and not doing it.
  if (kind === 'confirm' && options.length !== 2) throw new Error(`decision: a confirm-first has two options, such as "Do it" and "Not now"; got ${options.length}`)
  const cited = clean(args.rule ?? '').trim() || undefined   // a quote across lines is refused (ruleHome); the card shows one line
  const rule = cited && oneCleanLine(cited)
  const { refusal, ruleLine, ruleFile, changedFile } = ruleStanding(kind, cited, stateDir)
  if (changedFile) await tellRulesChanged(caller.threadId, stateDir, changedFile)
  if (refusal) throw new Error(`decision: ${refusal}`)
  const valid: readonly string[] = LETTERS.slice(0, options.length)
  const pick = args.pick.trim().toLowerCase()
  if (!valid.includes(pick)) throw new Error(`decision: pick is one of ${valid.join(', ')}`)
  // Each option is its button's whole label: one too long for the platform is refused, never cut.
  const { maxButtonLabel } = gatewayProfile(gateway.platform)
  const long = options.flatMap((o, i) => [...o].length > maxButtonLabel ? [`(${LETTERS[i]}) is ${[...o].length}`] : [])
  if (long.length) throw new Error(`decision: an option is its button's label, at most ${maxButtonLabel} characters here; ${long.join(', ')}. Shorten it, or put the detail in context`)
  const kase = oneCleanLine(args.case ?? '') || undefined, topic = oneCleanLine(args.topic ?? '') || undefined
  if (topic && !kase) throw new Error('decision: topic says what about a case the decision asks; give the case too')
  const expiresIn = args.expires_in?.trim() ? parseDuration(args.expires_in, MAX_DECISION_EXPIRY_MS) : undefined
  if (expiresIn === null) throw new Error(`decision: expires_in is a duration like 90m, 12h or 2d, at most ${formatDuration(MAX_DECISION_EXPIRY_MS)}; got "${args.expires_in}"`)
  const at = new Date(now).toISOString()
  const id = randomBytes(5).toString('hex')
  const fields = { ...(kase && { case: kase }), ...(topic && { topic }), question, ...(context && { context }), options,
    ...(expiresIn && { expiresAt: new Date(now + expiresIn).toISOString() }), at }
  const text = decisionMessage({ ...fields, kind, ...(rule && { rule, ruleFile }) }, cardDrawing())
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
  const since = deliberateEnds
  try {
    const [sent] = await safeSend(caller.threadId, text, { buttons, oneMessage: true, card: true })
    if (!sent) throw new Error('decision: the message could not be posted as one message (too long once formatted, or the post failed); nothing is open')
    // A crash between the post and this line leaves buttons that refuse ("no record"): accepted.
    append(stateDir, { event: 'asked', kind, id, session: caller.tmuxName, thread: caller.threadId, messageId: sent, ...fields, pick: pick as Letter, ...(rule && { rule }), ...(ruleLine && { ruleLine }), ...(ruleFile && { ruleFile }), ...(args.token?.trim() && { token: args.token.trim() }) })
    withdrawIfEndedSince(caller.threadId, since, stateDir, now)
  } finally {
    if (key) posting.delete(key)
  }
  return `decision ${id} posted; the operator's click comes back to you as a message${expiresIn ? `. Unanswered by ${fields.expiresAt}, it expires and you are told: apply your own default` : ''}`
}

/** `act_and_report`: the session already acted on one of the operator's rules and reports it in its own thread, with one Override
 *  button. Hydra does not gate the act, which is done: one whose rule is in no listed file, or in a file whose ceiling is below an act,
 *  is still posted and recorded, with why (`breach`), and is a miss. An Override tells the session to reverse what it did, and is a miss. */
export async function actAndReport(callerSessionId: string | undefined, args: { did: string; rule?: string; context?: string; token?: string }, stateDir = STATE_DIR, now = Date.now()): Promise<string> {
  const caller = callerOf(callerSessionId, 'act_and_report', 'report one')
  const did = sessionText(args.did), context = sessionText(args.context ?? ''), cited = clean(args.rule ?? '').trim() || undefined, rule = cited && oneCleanLine(cited)
  if (!did) throw new Error('act_and_report: say what you did (did)')
  const { refusal: breach, ruleLine, ruleFile } = ruleStanding('act', cited, stateDir)
  const id = randomBytes(5).toString('hex')
  const fields = { did, ...(context && { context }), ...(rule && { rule }), ...(ruleLine && { ruleLine }), ...(ruleFile && { ruleFile }), ...(breach && { breach }), ...(args.token?.trim() && { token: args.token.trim() }) }
  const text = decisionMessage(fields, cardDrawing())
  assertFitsCard('act_and_report', text, 'what you did or the context')
  const since = deliberateEnds
  const [sent] = await safeSend(caller.threadId, text, { buttons: [{ id: `decision:${id}:override`, label: 'Override', style: 'danger' }], oneMessage: true, card: true })
  if (!sent) throw new Error('act_and_report: the message could not be posted as one message (too long once formatted, or the post failed); nothing was recorded')
  append(stateDir, { event: 'acted', id, session: caller.tmuxName, thread: caller.threadId, messageId: sent, ...fields, at: new Date(now).toISOString() })
  withdrawIfEndedSince(caller.threadId, since, stateDir, now)
  return `act ${id} reported${breach ? `, outside its rule: ${breach}. The operator sees that on the card and it counts as a miss; next time, ask first with decision` : ''}; if the operator overrides it, you are told as a message: then reverse what you did`
}

/** `answer_decision`: the thread's session records the operator's typed reply to a decision asked in its thread (a successor may record
 *  one its predecessor asked). Hydra reads the message by id from the thread and stores the platform's text, never the session's. */
export async function answerDecision(callerSessionId: string | undefined, args: { id: string; choice: string; message_id: string }, stateDir = STATE_DIR, now = Date.now()): Promise<string> {
  const caller = callerOf(callerSessionId, 'answer_decision', 'use it')
  const log = readLog(stateDir)
  const found = decisionOf(log, args.id)
  if (found?.event === 'acted' && found.thread === caller.threadId) throw new Error(`answer_decision: ${found.id} is an act you reported, not a question; the operator overrides it with its button`)
  const asked = found?.event === 'asked' ? found : undefined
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
  // The session reads the operator's words, and the counts take its reading: say it back in the thread, where the operator can correct it.
  await safeSend(asked.thread, `Recorded: ${choice === NONE ? 'none of these' : `${choice.toUpperCase()} · ${optionOf(asked, choice as Letter)}`}. If that is not what you meant, say so and it is corrected.`)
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
    forgetOldDestroyed(Date.now())
    // What a registration could not deliver (a session already registered, stuck on a dialog) is tried again each sweep.
    void deliverAllHeld(stateDir).catch(e => process.stderr.write(`daemon: decision notices: ${(e as Error).message}\n`))
  }
  sweep()  // what expired while the daemon was down closes now, not a sweep later
  const timer = setInterval(sweep, EXPIRY_SWEEP_MS)
  timer.unref()
  return () => clearInterval(timer)
}

/** The room the card's outcome line leaves for a void's reason, after "🚫 Voided by <name> (the operator had chosen <a button label>): ". */
const VOID_REASON_MAX = OUTCOME_ROOM - 150

/** The card's last line once its session voided it: who, the answer the operator had given (it still counts), and why it no longer stands. */
const voidedOutcome = (a: Asked, answer: Answer | undefined, by: string, reason: string): string =>
  `🚫 Voided by ${by}${answer ? ` (the operator had chosen ${answer.choice === NONE ? 'none of these' : optionOf(a, answer.choice)})` : ''}: ${reason}`

/** A closed card's last lines as the log stands, and the why row it still offers: the one place that says what a card keeps. A void takes
 *  the live answer's line off but keeps the answer in its own, and the row its miss was offered until the operator says why; a why said
 *  stays on the card, voided or not. */
function cardOutcome(d: Decision, log: Entry[]): { outcome: string; row: readonly WhyKind[] } {
  const counting = closedLine(log, d.id), answer = whyCloseOf(log, d)
  let base: string
  if (counting?.how === 'voided' && d.event === 'asked') base = voidedOutcome(d, isAnswer(answer) ? answer : undefined, counting.by, counting.evidence.text)
  else if (isAnswer(answer) || answer?.how === 'override') base = outcomeOf(d, answer)
  else throw new Error(`decision ${d.id} has no answer or void to draw a card from`)
  const why = whyOf(log, d.id)
  return why ? { outcome: `${base}\nWhy: ${WHY_LABELS[why]}`, row: [] } : { outcome: base, row: whyRow(answer) }
}

/** `void_decision`: the session in a decision's thread says the decision, or the operator's answer to it, no longer stands (its case
 *  moved on). Final: nothing after a void counts; an answer the operator gave before it still counts, with its why. */
export function voidDecision(callerSessionId: string | undefined, args: { id: string; reason: string }, stateDir = STATE_DIR, now = Date.now()): string {
  const caller = callerOf(callerSessionId, 'void_decision', 'use it')
  const reason = oneCleanLine(args.reason)   // shown on the card: one clean line
  if (!reason) throw new Error('void_decision: say why it no longer stands (reason)')
  if ([...reason].length > VOID_REASON_MAX) throw new Error(`void_decision: the reason is shown on the card, so keep it to ${VOID_REASON_MAX} characters; got ${[...reason].length}`)
  const log = readLog(stateDir)
  const found = decisionOf(log, args.id)
  if (!found || found.thread !== caller.threadId) throw new Error(`void_decision: no decision ${args.id} was asked in your thread`)
  // The Override is the operator's veto on an act; a void would take it away and drop a likely miss from every rate.
  if (found.event === 'acted') throw new Error(`void_decision: ${found.id} is an act; it stands until the operator overrides it. If you reversed it yourself, say so in the thread`)
  const asked = found
  const current = closedLine(log, asked.id)
  if (current && !isAnswer(current)) throw new Error(`void_decision: decision ${asked.id} is already closed (${current.how})`)
  const at = new Date(now).toISOString()
  append(stateDir, { event: 'closed', id: asked.id, how: 'voided', by: caller.tmuxName, evidence: { text: reason, at }, at })
  const { outcome, row } = cardOutcome(asked, readLog(stateDir))
  if (row.length) {
    gateway.edit(asked.thread, asked.messageId, `${closedCard(asked, outcome)}\n${WHY_PROMPT}`, { card: true, buttons: whyButtons(asked.id, row) })
      .catch(e => process.stderr.write(`daemon: decision ${asked.id}: card not updated: ${(e as Error).message}\n`))
  } else closeCard(asked, outcome)
  return `decision ${asked.id} voided${current ? '; the operator\'s answer still counts in the measures' : ''}`
}

/** The tools a session calls on its decisions, by name: the one table the bridge dispatch looks up. */
type DecisionToolName = 'decision' | 'answer_decision' | 'act_and_report' | 'void_decision'
type DecisionTools = { [N in DecisionToolName]: (callerSessionId: string | undefined, args: ToolArgsMap[N]) => string | Promise<string> }
export const DECISION_TOOLS: DecisionTools = { decision: askDecision, answer_decision: answerDecision, act_and_report: actAndReport, void_decision: voidDecision }
type DecisionCall = Extract<ParsedToolCall, { name: DecisionToolName }>
export const isDecisionTool = (call: ParsedToolCall): call is DecisionCall => call.name in DECISION_TOOLS
export const runDecisionTool = <N extends DecisionToolName>(call: { name: N; args: ToolArgsMap[N] }, callerSessionId: string | undefined) => (DECISION_TOOLS[call.name] as DecisionTools[N])(callerSessionId, call.args)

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
 *  what it withdrew (`withdrew`, from the log, so an ask posted while the kill ran is named too). `held`: the killer is a session
 *  that destroys the thread (`kill_session` with destroy, main's too: a kill is authority over the session, not over the
 *  operator's questions; or `hydra kill --destroy` from a session's shell, its token checked: main's shell is the operator's) and did not
 *  pass drop_decisions; a plain kill withdraws and is never held. Only a question holds a kill: nothing waits on an act. A kill that is not
 *  deliberate (a guest's) withdraws nothing, so nothing holds it. The operator's own kill is never held. The killer is told what was
 *  withdrawn as well as the thread: a destroy deletes the thread, and the notice with it. */
export function killDecisions(info: SessionInfo, held: boolean, stateDir = STATE_DIR, now = Date.now()): { refusal: string } | { withdrew: () => string | undefined } {
  const waiting = held && deliberateEnd(info) ? withdrawableDecisions(readLog(stateDir), info.threadId, now).filter(d => d.event === 'asked') : []
  if (waiting.length) return { refusal: `cannot destroy ${info.tmuxName} — its thread has ${waiting.length === 1 ? 'a decision' : `${waiting.length} decisions`} waiting on the operator: ${waiting.map(named).join('; ')}. Nothing was killed or deleted. Wait for the answer, or destroy anyway with drop_decisions: true (hydra kill --destroy --drop-decisions): each of its decisions and acts is withdrawn, and you are told which, as is the thread's parent channel. A kill without destroy is not held` }
  const from = readLog(stateDir).length
  return { withdrew: () => { const ds = withdrawnFrom(readLog(stateDir), info.threadId, from); return ds.length ? withdrawnText(ds) : undefined } }
}

/** A kill under the decisions' hold, in its one order: the hold is decided (`killDecisions`), then `run` does the kill, then what it
 *  withdrew is read. `bySession`: a session is destroying (the tool with destroy, or `hydra kill --destroy` with a session's token), so asks waiting hold it
 *  unless `drop`; the operator's own kill never waits. `reply(text)`: the kill's reply with what it withdrew on the end, as every
 *  caller says it, including where a destroy was declined after the kill. */
export async function killWithDecisions<R>(info: SessionInfo, bySession: boolean, drop: boolean, run: () => Promise<R>, stateDir = STATE_DIR, now = Date.now()):
  Promise<{ refusal: string } | { result: R; withdrew: string | undefined; reply: (text: string) => string }> {
  const decisions = killDecisions(info, bySession && !drop, stateDir, now)
  if ('refusal' in decisions) return decisions
  const result = await run()
  const withdrew = decisions.withdrew()
  return { result, withdrew, reply: text => withdrew ? `${text.replace(/\.$/, '')}. ${withdrew}` : text }
}

/** A deliberate kill: closes the thread's waiting asks and standing acts as withdrawn (the open list reads the log alone, so this is
 *  what ends them), takes the buttons off each card, and names them all in the thread, so a kill by hand or by a session drops nothing
 *  unnamed. A handoff, fork, respawn or crash is no deliberate end: its decisions stay open, for the session that takes the thread. */
export function withdrawThread(threadId: string, stateDir = STATE_DIR, now = Date.now(), end: 'killed' | 'destroyed' = 'killed'): Decision[] {
  const at = new Date(now).toISOString()
  const out = withdrawableDecisions(readLog(stateDir), threadId, now)
  for (const a of out) {
    append(stateDir, { event: 'closed', id: a.id, how: 'withdrawn', by: 'hydra', evidence: { text: end === 'killed' ? 'the session in its thread was killed' : 'its thread was destroyed', at }, at })
    // An act stands: only the Override goes, with no session left to reverse it. A destroyed thread has no card left to edit or thread to post in.
    if (end === 'killed') closeCard(a, a.event === 'acted' ? ACT_WITHDRAWN : 'Withdrawn: the session in this thread was killed.')
  }
  if (out.length && end === 'killed') void safeSend(threadId, withdrawnText(out)).catch(e => process.stderr.write(`daemon: decisions withdrawn in ${threadId}: notice not posted: ${(e as Error).message}\n`))
  return out
}

export function bindDecisionWithdrawals(stateDir = STATE_DIR): () => void {
  const offDeath = on('session:death', ({ threadId, deliberate }) => { if (deliberate) { if (!destroyedAt.has(threadId)) noteDeliberateEnd(threadId); withdrawThread(threadId, stateDir) } }, 'decisions: withdraw the open decisions of a thread whose session was killed on purpose')
  // A deleted thread takes its withdrawal notice with it, so its parent channel is told what was withdrawn from it.
  // Destroying a thread is deliberate whether or not a session ended it first: its cards are gone with it, so what is still open in it is withdrawn here too.
  const offDestroyed = on('thread:destroyed', ({ threadId, parentChannelId }) => {
    withdrawThread(threadId, stateDir, Date.now(), 'destroyed')
    endedAt.delete(threadId)
    destroyedAt.set(threadId, { at: Date.now(), ...(parentChannelId && { parentChannelId }) })   // a card still being posted into it is withdrawn when it lands (withdrawIfEndedSince), and named to the same parent
    nameToParent(parentChannelId, threadId, withdrawnFrom(readLog(stateDir), threadId))
  }, 'decisions: withdraw what is still open in a destroyed thread, and name in the parent channel what was withdrawn from it')
  return () => { offDeath(); offDestroyed() }
}

/** What a tap on a closed decision is told, by how it closed. A withdrawn ask still takes a tap (an answer outranks a withdrawal); a
 *  withdrawn act does not (no session is left that did it). */
const CLOSED_REFUSAL: Record<Closed['how'], string> = {
  tap: 'This decision is already answered. To change it, say so in the thread.',
  typed: 'This decision is already answered. To change it, say so in the thread.',
  expired: 'This decision expired unanswered, and the session was told. Nothing was recorded.',
  voided: 'The session voided this decision: its case moved on. Nothing was recorded.',
  override: 'You already overrode this; the session was told to reverse it.',
  withdrawn: `${ACT_WITHDRAWN} Nothing was recorded.`,
}

export type DecisionClick =
  | { kind: 'not-ours' }
  | { kind: 'refuse'; text: string }
  | { kind: 'answer'; asked: Asked; choice: Letter }
  | { kind: 'override'; act: Acted }

/** What a click means, from the log alone: only the operator answers, and only an open decision. */
export function decideDecisionClick(customId: string, userId: string, operators: string[], log: Entry[], edited: boolean | undefined, now: number): DecisionClick {
  const m = CLICK_RE.exec(customId)
  if (!m) return { kind: 'not-ours' }
  if (!operators.includes(userId)) return { kind: 'refuse', text: "Only hydra.toml's operator answers a decision." }
  const asked = decisionOf(log, m[1])
  if (!asked) return { kind: 'refuse', text: 'hydra has no record of this decision.' }
  // An answer outranks a withdrawal, by tap as by typed reply: an ask's card whose withdrawal edit failed, in a thread with a session
  // again, still takes a tap (one whose edit landed is refused below as edited). An act's does not: a later session did not do it.
  const closed = closedLine(log, m[1])
  if (closed && (closed.how !== 'withdrawn' || asked.event === 'acted')) return { kind: 'refuse', text: CLOSED_REFUSAL[closed.how] }
  // Past its expiry, a decision is closed whether or not the sweep has written it yet: silence was its answer.
  if (asked.event === 'asked' && expiredBy(asked, now)) return { kind: 'refuse', text: CLOSED_REFUSAL.expired }
  if (edited !== false) return { kind: 'refuse', text: edited ? 'This card was edited after hydra posted it, so it may not show what you would be choosing. Nothing was recorded; ask the session to post it again.' : "hydra can't tell whether this card was edited after it was posted. Nothing was recorded; ask the session to post it again." }
  return asked.event === 'acted' ? { kind: 'override', act: asked } : { kind: 'answer', asked, choice: m[2] as Letter }
}

export type WhyClick = { kind: 'not-ours' } | { kind: 'refuse'; text: string } | { kind: 'why'; decision: Decision; closed: Answer | Override; why: WhyKind }

/** What a tap on a why row means, from the log alone: only the operator says why, once, and only of a guess that missed. No edit check:
 *  the row is on a card hydra itself redrew. */
export function decideWhyClick(customId: string, userId: string, operators: string[], readEntries: () => Entry[]): WhyClick {
  const m = WHY_RE.exec(customId)
  if (!m) return { kind: 'not-ours' }   // before the log is read: every other feature's tap comes through here
  const log = readEntries()
  if (!operators.includes(userId)) return { kind: 'refuse', text: "Only hydra.toml's operator says why." }
  const d = decisionOf(log, m[1])
  if (!d) return { kind: 'refuse', text: 'hydra has no record of this decision.' }
  // The close that counts for a why (whyCloseOf), as the footer reads it: a miss the footer counts as asked is one this click can answer.
  const closed = whyCloseOf(log, d)
  if (!offersWhy(closed) || !whyRow(closed).includes(m[2] as WhyKind)) return { kind: 'refuse', text: 'This decision no longer has a miss to explain. Nothing was recorded.' }
  if (whyOf(log, d.id)) return { kind: 'refuse', text: 'You already said why on this one. Nothing was recorded.' }
  return { kind: 'why', decision: d, closed, why: m[2] as WhyKind }
}

/** Records the operator's why, closes the row with their answer on it, and tells the session what lesson, if any, to take. False when the
 *  tap is not a why's (decideWhyClick owns that test), so the click goes on to the decision's own buttons. */
async function whyClick(click: ButtonClick, stateDir: string, now: number): Promise<boolean> {
  const w = decideWhyClick(click.customId, click.userId, operatorIds(), () => readLog(stateDir))
  if (w.kind === 'not-ours') return false
  if (w.kind === 'refuse') { await click.respond(w.text); return true }
  const at = new Date(now).toISOString()
  // Recorded before any await, so a second tap reads it as said.
  append(stateDir, { event: 'why', id: w.decision.id, why: w.why, by: click.userId, at })
  await click.clearButtons(closedCard(w.decision, cardOutcome(w.decision, readLog(stateDir)).outcome), { card: true })
    .catch(e => process.stderr.write(`daemon: decision ${w.decision.id}: card not updated: ${(e as Error).message}\n`))
  if (!isLesson(w.why)) return true
  const r = await tellThread(w.decision.thread, `The operator said why your guess on decision ${w.decision.id} missed: ${WHY_TOLD[w.why]}`, stateDir)
  if (!r.ok) await safeSend(w.decision.thread, `⚠️ ${w.decision.session} could not be told why decision ${w.decision.id} missed: ${notTold(r)}`)
  return true
}

export async function decisionClick(click: ButtonClick, stateDir = STATE_DIR, now = Date.now()): Promise<void> {
  try {
    if (await whyClick(click, stateDir, now)) return
    if (!CLICK_RE.test(click.customId)) return
    // hydra edits a card only to close it, so one edited before the tap may not show what the operator is choosing (the asking session
    // can edit its own messages). Asked before the log is read: nothing may await between that read and the append.
    const edited = await (click.edited?.() ?? Promise.resolve(undefined)).catch(() => undefined)
    const d = decideDecisionClick(click.customId, click.userId, operatorIds(), readLog(stateDir), edited, now)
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
      await click.respond(card.text, card.buttons, { card: true })
        .catch(e => process.stderr.write(`daemon: decision ${d.act.id}: card not updated: ${(e as Error).message}\n`))
      const r = await tellThread(d.act.thread, `The operator overrode act ${d.act.id} ("${d.act.did}") at ${at}: reverse what you did${tokenNote(d.act)}`, stateDir)
      if (!r.ok) await safeSend(d.act.thread, `⚠️ ${d.act.session} could not be told of the override of act ${d.act.id}: ${notTold(r)}`)
      return
    }
    // Recorded before any await, so a second click reads it as answered.
    const option = optionOf(d.asked, d.choice)
    const close: TapAnswer = { event: 'closed', id: d.asked.id, how: 'tap', choice: d.choice, by: click.userId, evidence: { clickerId: click.userId, text: option, at }, at }
    const offered = whyOffer(d.asked, close)
    const line: TapAnswer = offered.length ? { ...close, offered } : close
    append(stateDir, line)
    // The notice is held at once (tellThread writes it before its first await), so a restart during the card edit loses nothing; the card
    // is then awaited first: the platform gives a click's update a few seconds, and telling the session can take longer. A miss keeps a why row.
    const told = tellThread(d.asked.thread, `The operator chose (${d.choice}) on decision ${d.asked.id} ("${d.asked.question}") at ${at}: ${option}${tokenNote(d.asked)}`, stateDir)
    const card = closedWithRow(d.asked, line)
    await (card.buttons ? click.respond(card.text, card.buttons, { card: true }) : click.clearButtons(card.text, { card: true }))
      .catch(e => process.stderr.write(`daemon: decision ${d.asked.id}: card not updated: ${(e as Error).message}\n`))
    const r = await told
    if (!r.ok) await safeSend(d.asked.thread, `⚠️ ${d.asked.session} could not be told the answer to decision ${d.asked.id}: ${notTold(r)}`)
  } catch (e) {
    process.stderr.write(`daemon: decision click ${click.customId}: ${(e as Error).message}\n`)
  }
}
