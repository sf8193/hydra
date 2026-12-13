// `decisions`: every decision still waiting on the operator, oldest first, each with a link to the thread that asked it, and how often
// sessions guessed the operator's pick.
import { STATE_DIR, gateway } from '../../infra/config.js'
import { formatDuration, reportError, safeSend } from '../../infra/util.js'
import { openDecisions, pickHits } from '../../infra/decision-store.js'
import type { InboundMessage } from '../../gateways/gateway.js'

export async function handleDecisionsIntercept(msg: InboundMessage, now = Date.now()): Promise<void> {
  let open, h
  try { open = openDecisions(STATE_DIR); h = pickHits(STATE_DIR) } catch (e) { return reportError(msg.channelId, msg.id, 'decisions', (e as Error).message) }
  const rate = (x: { hits: number; answered: number }) => `${x.hits} of ${x.answered}`
  const footer = h.tap.answered + h.typed.answered ? `\n_Sessions guessed your pick in ${rate(h.tap)} taps and ${rate(h.typed)} typed answers._` : ''
  if (!open.length) return void await safeSend(msg.channelId, `No decisions waiting on you.${footer}`, { replyTo: msg.id })
  const lines = await Promise.all(open.map(async d =>
    `• ${await gateway.getThreadUrl(d.thread).catch(() => '') || d.thread} \`${d.session}\`, ${formatDuration(now - Date.parse(d.askedAt))} ago: ${d.question}`))
  await safeSend(msg.channelId, `**Waiting on you (${open.length}):**\n${lines.join('\n')}${footer}`, { replyTo: msg.id })
}
