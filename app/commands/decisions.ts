// `decisions`: every decision still waiting on the operator, oldest first, each with a link to the thread that asked it, and how often sessions guessed the operator's pick.
import { STATE_DIR, gateway } from '../../infra/config.js'
import { formatDuration, safeSend } from '../../infra/util.js'
import { openDecisions, pickHits, type Asked } from '../../infra/decision-log.js'
import type { InboundMessage } from '../../gateways/gateway.js'
import { threadHasSession } from '../decisions.js'

/** The case and topic a decision belongs to, before its question, so a case's decisions read together. */
const caseLabel = (a: Asked) => a.case ? `[${a.case}${a.topic ? ` · ${a.topic}` : ''}] ` : ''

export async function handleDecisionsIntercept(msg: InboundMessage, now = Date.now()): Promise<void> {
  const open = openDecisions(STATE_DIR, threadHasSession)
  // A typed answer's letter is the session's reading of the operator's words, so its rate is labelled apart from taps.
  const rates = Object.entries(pickHits(STATE_DIR)).map(([how, { hits, answered }]) => `${hits} of ${answered} by ${how === 'typed' ? 'typed reply (as the session read it)' : how} (${Math.round(100 * hits / answered)}%)`)
  const footer = rates.length ? `\n_Sessions guessed your pick in ${rates.join(', ')}._` : ''
  if (!open.length) return void await safeSend(msg.channelId, `No decisions waiting on you.${footer}`, { replyTo: msg.id })
  const lines = await Promise.all(open.map(async a =>
    `• ${gateway.threadMention?.(a.thread) ?? await gateway.getThreadUrl(a.thread)} \`${a.session}\`, ${formatDuration(now - Date.parse(a.at))} ago: ${caseLabel(a)}${a.question} (pick: ${a.pick})`))
  await safeSend(msg.channelId, `**Waiting on you (${open.length}):**\n${lines.join('\n')}${footer}`, { replyTo: msg.id })
}
