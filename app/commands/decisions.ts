// `decisions` (while [decisions] enabled): every decision still waiting on the operator, oldest first, each with a link to the thread that asked it.
import { STATE_DIR, gateway } from '../../infra/config.js'
import { formatDuration, safeSend } from '../../infra/util.js'
import { decisionsEnabled } from '../../infra/hydra-config.js'
import { openDecisions, readLog, type Asked } from '../../infra/decision-log.js'
import type { InboundMessage } from '../../gateways/gateway.js'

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

export async function handleDecisionsIntercept(msg: InboundMessage, now = Date.now()): Promise<void> {
  const log = readLog(STATE_DIR)
  const open = openDecisions(log, now)
  if (!open.length) return void await safeSend(msg.channelId, `No decisions waiting on you.`, { replyTo: msg.id })
  const lines = await Promise.all(open.map(async a =>
    `• ${gateway.threadMention?.(a.thread) ?? await gateway.getThreadUrl(a.thread)} \`${a.session}\`, ${formatDuration(now - Date.parse(a.at))} ago: ${caseLabel(a)}${a.question} (pick: ${a.pick})`))
  await safeSend(msg.channelId, `**Waiting on you (${open.length}):**\n${lines.join('\n')}`, { replyTo: msg.id })
}
