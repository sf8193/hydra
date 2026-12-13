// `decisions`: every decision still waiting on the operator, oldest first, each with a link to the thread that asked it; how often
// sessions guessed the operator's pick; and how often the acts they reported held.
import { STATE_DIR, gateway } from '../../infra/config.js'
import { formatDuration, safeSend } from '../../infra/util.js'
import { openDecisions, outsideRule, pickHits, readLog, type Asked } from '../../infra/decision-log.js'
import type { InboundMessage } from '../../gateways/gateway.js'
import { threadHasSession } from '../decisions.js'

/** The case and topic a decision belongs to, before its question, so a case's decisions read together. */
const caseLabel = (a: Asked) => a.case ? `[${a.case}${a.topic ? ` · ${a.topic}` : ''}] ` : ''

export async function handleDecisionsIntercept(msg: InboundMessage, now = Date.now()): Promise<void> {
  const open = openDecisions(STATE_DIR, threadHasSession)
  // A typed answer's letter is the session's reading of the operator's words, so its rate is labelled apart from taps.
  const { acted, ...answers } = pickHits(STATE_DIR)
  const pct = (n: { hits: number; answered: number }) => `${Math.round(100 * n.hits / n.answered)}%`
  const rates = Object.entries(answers).map(([how, n]) => `${n.hits} of ${n.answered} by ${how === 'typed' ? 'typed reply (as the session read it)' : how} (${pct(n)})`)
  const outside = outsideRule(readLog(STATE_DIR))
  const footer = [...(rates.length ? [`Sessions guessed your pick in ${rates.join(', ')}.`] : []),
    ...(acted ? [`${acted.hits} of ${acted.answered} acts held, not overridden and within their rules (${pct(acted)}).`] : []),
    ...(outside ? [`${outside} ${outside === 1 ? 'act was outside your rules, so it' : 'acts were outside your rules, so they'} should have been asked first.`] : [])]
    .map(l => `\n_${l}_`).join('')
  if (!open.length) return void await safeSend(msg.channelId, `No decisions waiting on you.${footer}`, { replyTo: msg.id })
  const lines = await Promise.all(open.map(async a =>
    `• ${gateway.threadMention?.(a.thread) ?? await gateway.getThreadUrl(a.thread)} \`${a.session}\`, ${formatDuration(now - Date.parse(a.at))} ago: ${caseLabel(a)}${a.question} (pick: ${a.pick})`))
  await safeSend(msg.channelId, `**Waiting on you (${open.length}):**\n${lines.join('\n')}${footer}`, { replyTo: msg.id })
}
