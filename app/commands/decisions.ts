// `decisions`: every decision still waiting on the operator, oldest first, each with a link to the thread that asked it.
import { gateway } from '../../infra/config.js'
import { formatDuration, safeSend } from '../../infra/util.js'
import { openDecisions } from '../decisions.js'
import type { InboundMessage } from '../../gateways/gateway.js'

export async function handleDecisionsIntercept(msg: InboundMessage, now = Date.now()): Promise<void> {
  const open = openDecisions()
  if (!open.length) return void await safeSend(msg.channelId, 'No decisions waiting on you.', { replyTo: msg.id })
  const lines = await Promise.all(open.map(async a =>
    `• ${gateway.threadMention?.(a.thread) ?? await gateway.getThreadUrl(a.thread)} \`${a.session}\`, ${formatDuration(now - Date.parse(a.at))} ago: ${a.question} (pick: ${a.pick})`))
  await safeSend(msg.channelId, `**Waiting on you (${open.length}):**\n${lines.join('\n')}`, { replyTo: msg.id })
}
