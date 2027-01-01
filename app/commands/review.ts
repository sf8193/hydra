import { gateway } from '../../infra/config.js'
import { safeSend } from '../../infra/util.js'
import { registry } from '../../sessions/registry.js'
import { getRunByThread, cancelRun, cancelWaitingRun } from '../protocol-runner.js'
import { startReview } from '../review-start.js'
import type { InboundMessage } from '../../gateways/gateway.js'
import type { ProviderId } from '../../engines/engine-adapter.js'

export async function handleReviewIntercept(msg: InboundMessage, rounds: number, topic?: string, model?: string, modifierNames?: string[], engine?: ProviderId): Promise<void> {
  void gateway.react(msg.channelId, msg.id, '⚔️').catch(() => {})

  const sessionId = registry.getByThread(registry.resolveThreadId(msg))
  if (!sessionId) {
    await safeSend(msg.channelId, `No session owns this thread. Use \`review\` in a session thread.`, { replyTo: msg.id })
    return
  }

  const refusal = await startReview(sessionId, { rounds, topic, model, modifierNames, engine })
  if (refusal) await safeSend(msg.channelId, refusal, { replyTo: msg.id })
}

export async function handleCancelReviewIntercept(msg: InboundMessage): Promise<void> {
  void gateway.react(msg.channelId, msg.id, '🛑').catch(() => {})

  const threadId = registry.resolveThreadId(msg)
  const run = getRunByThread(threadId)

  if (!run && await cancelWaitingRun(threadId, 'review')) return
  if (!run || run.protocol.name !== 'review') {
    await safeSend(msg.channelId, `No review in progress in this thread.`, { replyTo: msg.id })
    return
  }

  await cancelRun(run, 'cancelled by user')
}
