import type { App } from '@slack/bolt'
import { gatewayProfile } from '../shared/gateways/index.js'

/** Thread id for an inbound Slack `message_deleted` event (composite for threads/anchors, bare id for DMs, undefined for plain channels). */
export function slackDeletedThreadId(ev: { channel?: string; previous_message?: { thread_ts?: string } }): string | undefined {
  if (!ev.channel) return undefined
  if (ev.previous_message?.thread_ts) return `${ev.channel}:${ev.previous_message.thread_ts}`
  return gatewayProfile('slack').isDmId(ev.channel) ? ev.channel : undefined
}

/** Thread id known to `SlackGateway.delete()` directly (composite thread id or DM id; bare non-DM channel deletes wait for `message_deleted`). */
export function slackDeleteCallThreadId(channelId: string, threadTs: string | undefined): string | undefined {
  if (threadTs) return `${channelId.split(':')[0]}:${threadTs}`
  return gatewayProfile('slack').isDmId(channelId) ? channelId : undefined
}

/** Consumes a Slack `message_deleted` event, emitting `onDelete` when its thread id is known (thread/anchor or DM). */
export function handleSlackMessageDeleted(
  message: unknown,
  onDelete: ((messageId: string, threadId: string | null) => void) | null,
): boolean {
  const ev = message as { channel?: string; subtype?: string; deleted_ts?: string; previous_message?: { thread_ts?: string } }
  if (ev.subtype !== 'message_deleted') return false
  const tid = ev.deleted_ts ? slackDeletedThreadId(ev) : undefined
  if (tid && ev.deleted_ts) onDelete?.(ev.deleted_ts, tid)
  return true
}

/** Deletes a Slack message and emits `onDelete` only when the composite thread id (or DM id) is already known. */
export async function deleteSlackMessage(
  app: App,
  parsed: { channel: string; threadTs?: string },
  channelId: string,
  messageId: string,
  onDelete: ((messageId: string, threadId: string | null) => void) | null,
): Promise<void> {
  await app.client.chat.delete({ channel: parsed.channel, ts: messageId })
  const tid = slackDeleteCallThreadId(channelId, parsed.threadTs)
  if (tid) onDelete?.(messageId, tid)
}
