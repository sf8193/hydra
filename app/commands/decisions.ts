// `decisions`: every decision still waiting on the operator, oldest first, each with a link to the thread that asked it.
import { gateway } from '../../infra/config.js'
import { formatDuration, safeSend } from '../../infra/util.js'
import { openDecisions, pickAgreement } from '../decisions.js'
import type { InboundMessage } from '../../gateways/gateway.js'

export async function handleDecisionsIntercept(msg: InboundMessage, now = Date.now()): Promise<void> {
  const open = openDecisions()
  const { agreed, answered } = pickAgreement()
  const footer = answered ? `\n_You picked what the session picked in ${agreed} of ${answered} answered decisions (${Math.round(100 * agreed / answered)}%)._` : ''
  if (!open.length) return void await safeSend(msg.channelId, `No decisions waiting on you.${footer}`, { replyTo: msg.id })
  const lines = await Promise.all(open.map(async a =>
    `• ${await gateway.getThreadUrl(a.thread).catch(() => '') || a.thread} \`${a.session}\`, ${formatDuration(now - Date.parse(a.at))} ago: ${a.question} (pick: ${a.pick})`))
  await safeSend(msg.channelId, `**Waiting on you (${open.length}):**\n${lines.join('\n')}${footer}`, { replyTo: msg.id })
}
