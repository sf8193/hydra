// `decisions` (while [decisions] enabled): every decision still waiting on the operator, oldest first, each with a link to the thread that asked it; then the
// measures (measuresFooter): how many decisions were posted, how often the sessions' guesses held, and how often the operator overrode.
import { STATE_DIR, gateway } from '../../infra/config.js'
import { formatDuration, safeSend } from '../../infra/util.js'
import { decisionsEnabled } from '../../infra/hydra-config.js'
import { KINDS, WHYS, WHY_LABELS, decisionMeasures, openDecisions, readLog, type Asked, type DecisionMeasures, type Entry, type Held, type Kind } from '../../infra/decision-log.js'
import type { InboundMessage } from '../../gateways/gateway.js'
import { nowMs } from '../../shared/clock.js'

/** The case and topic a decision belongs to, before its question, so a case's decisions read together. */
const caseLabel = (a: Asked) => a.case ? `[${a.case}${a.topic ? ` · ${a.topic}` : ''}] ` : ''

/** A message that is the word `decisions` alone, with or without a leading slash, in any case. */
export const decisionsAsked = (content: string): boolean => /^\/?decisions\s*$/i.test(content)

/** Answers the list when decisions are on and the message asks for it; false otherwise, so off, the word is an ordinary message and the router goes on. */
export function handleDecisionsCommand(msg: InboundMessage): boolean {
  if (!decisionsEnabled() || !decisionsAsked(msg.content)) return false
  void handleDecisionsIntercept(msg)
  return true
}

/** What each kind is called in the footer, singular and plural. */
const KIND_WORDS: Record<Kind, [string, string]> = { ask: ['ask', 'asks'], confirm: ['confirm-first', 'confirm-firsts'], act: ['act', 'acts'] }
const count = (n: number, k: Kind) => `${n} ${KIND_WORDS[k][n === 1 ? 0 : 1]}`
const pct = (n: Held) => `${Math.round(100 * n.held / n.of)}%`

/** The most rules the footer lists by name; the rest are counted. */
const RULES_SHOWN = 5
/** The most characters of a rule the footer quotes: five rules and every other line still fit one message on any gateway. */
const RULE_QUOTED_MAX = 80
/** A rule as the footer quotes it: a code span, so the markup a rules file's line carries (`**`, `_`) shows as written. A longer
 *  line is cut at its last word inside the cap (by character, so no emoji is split), with the ellipsis outside the span. */
function quoteRule(r: string): string {
  const chars = Array.from(r.replaceAll('`', "'"))
  if (chars.length <= RULE_QUOTED_MAX) return `\`${chars.join('')}\``
  const head = chars.slice(0, RULE_QUOTED_MAX).join('')
  const word = head.lastIndexOf(' ')
  return `\`${(word > 0 ? head.slice(0, word) : head).trimEnd()}\`…`
}

/** How long the operator takes to answer: the median, from the ask to the tap or typed reply. */
const answerTimeLine = ({ toAnswer: t }: DecisionMeasures): string[] =>
  t ? [`All time, you answered in a median of ${formatDuration(t.median)} (${t.of} ${t.of === 1 ? 'answer' : 'answers'}, by tap or typed reply).`] : []

/** The footer: the measures the operator reads together (infra/decision-log.ts decisionMeasures), one line each, a line only when it
 *  has something to say. The goal is fewer asks while overrides stay low; the held rate alone misleads. The first line counts the last
 *  two weeks; every other line, the whole log, and says so. */
export function measuresFooter(log: Entry[], now: number): string[] {
  const m = decisionMeasures(log, now)
  const [week, before] = m.weeks
  const kinds = (w: Record<Kind, number>) => KINDS.map(k => count(w[k], k)).join(', ')
  const heldKinds = KINDS.filter(k => m.held[k].of)
  const all = heldKinds.reduce((t, k) => ({ held: t.held + m.held[k].held, of: t.of + m.held[k].of }), { held: 0, of: 0 })
  // A typed answer's letter is the session's reading of the operator's words, so its rate is labelled apart from taps.
  const rates = (['tap', 'typed'] as const).flatMap(how => m.byHow[how] ? [`${how === 'typed' ? 'by typed reply, as the session read it,' : 'by tap'} in ${m.byHow[how].held} of ${m.byHow[how].of} (${pct(m.byHow[how])})`] : [])
  // Most-cited first; a tie keeps the order the rules were first cited in.
  const rules = [...m.byRule].sort(([, a], [, b]) => b.of - a.of).map(([rule, n]) => `${quoteRule(rule)} ${n.held} of ${n.of}`)
  const more = rules.length - RULES_SHOWN
  // Each why by the label of the button the operator tapped, of the misses whose card offered the row: a miss with no row is no
  // why left unsaid.
  const whys = WHYS.filter(w => m.why[w]).map(w => `${WHY_LABELS[w]} ${m.why[w]}`)
  const said = WHYS.reduce((n, w) => n + m.why[w], 0)
  return [
    ...(KINDS.some(k => week[k] || before[k]) ? [`Last 7 days: ${kinds(week)}; the 7 before: ${kinds(before)}.`] : []),
    ...(all.of ? [`All time, guesses held: ${heldKinds.map(k => `${m.held[k].held} of ${count(m.held[k].of, k)}`).join(', ')}; ${all.held} of ${all.of} in all (${pct(all)}).`] : []),
    ...(rates.length ? [`All time, sessions guessed your pick ${rates.join(', ')}.`] : []),
    ...(m.overridden.of ? [`All time, you overrode ${m.overridden.held} of ${count(m.overridden.of, 'act')} (${pct(m.overridden)}).`] : []),
    ...(m.outside ? [`All time, ${m.outside} ${m.outside === 1 ? 'act was outside your rules, so it' : 'acts were outside your rules, so they'} should have been asked first.`] : []),
    ...(rules.length ? [`All time, guesses held by rule: ${rules.slice(0, RULES_SHOWN).join('; ')}${more > 0 ? `; and ${more} more ${more === 1 ? 'rule' : 'rules'}` : ''}.`] : []),
    ...(whys.length ? [`All time, you said why on ${said} of ${m.whyAsked} missed ${m.whyAsked === 1 ? 'card' : 'cards'} that asked: ${whys.join(', ')}.`] : []),
    ...(m.expired || m.voided ? [`All time, expired unanswered: ${m.expired}; voided by their session: ${m.voided}.`] : []),
    ...answerTimeLine(m),
  ]
}

/** The footer as the `decisions` reply carries it: each line in italics, after the list. */
export const footerText = (log: Entry[], now: number) => measuresFooter(log, now).map(l => `\n_${l}_`).join('')

export async function handleDecisionsIntercept(msg: InboundMessage, now = nowMs()): Promise<void> {
  const log = readLog(STATE_DIR)
  const open = openDecisions(log, now)
  const footer = footerText(log, now)
  if (!open.length) return void await safeSend(msg.channelId, `No decisions waiting on you.${footer}`, { replyTo: msg.id })
  const lines = await Promise.all(open.map(async a =>
    `• ${gateway.threadMention?.(a.thread) ?? (await gateway.getThreadUrl(a.thread) || 'its thread')} \`${a.session}\`, ${formatDuration(now - Date.parse(a.at))} ago: ${caseLabel(a)}${a.question} (pick: ${a.pick})`))
  await safeSend(msg.channelId, `**Waiting on you (${open.length}):**\n${lines.join('\n')}${footer}`, { replyTo: msg.id })
}
