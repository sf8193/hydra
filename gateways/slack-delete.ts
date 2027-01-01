import type { App } from '@slack/bolt'
import { gatewayProfile } from '../shared/gateways/index.js'

/** Thread id for a Slack message delete (composite for threads/anchors, bare id for DMs, undefined for plain channels). */
function slackDeleteThreadId(channel: string | undefined, threadTs?: string): string | undefined {
  if (!channel) return undefined
  if (threadTs) return `${channel}:${threadTs}`
  return gatewayProfile('slack').isDmId(channel) ? channel : undefined
}

type SlackDeleteEvent = {
  channel?: string
  subtype?: string
  deleted_ts?: string
  previous_message?: { thread_ts?: string }
  message?: { subtype?: string; ts?: string; thread_ts?: string }
}

/**
 * Consumes a Slack `message_deleted` or tombstoned thread-root `message_changed` event.
 * Replies go to `onDelete`; thread roots and top-level deletes (which may anchor a thread with no
 * replies yet) go to `onThreadDelete`. Bare DM deletes without `thread_ts` also notify `onDelete`
 * so the DM conversation's latest-reply marks clear.
 */
export function handleSlackMessageDeleted(
  message: unknown,
  onDelete: ((messageId: string, threadId: string) => void) | null,
  onThreadDelete: ((threadId: string) => void) | null,
): boolean {
  const ev = message as SlackDeleteEvent
  if (ev.subtype === 'message_changed') {
    const inner = ev.message
    if (inner?.subtype !== 'tombstone') return false
    if (ev.channel && inner.ts && inner.thread_ts === inner.ts) onThreadDelete?.(`${ev.channel}:${inner.ts}`)
    return true
  }
  if (ev.subtype !== 'message_deleted') return false
  const { channel, deleted_ts: deletedTs } = ev
  if (!channel || !deletedTs) return true
  const threadTs = ev.previous_message?.thread_ts
  if (threadTs && threadTs !== deletedTs) {
    onDelete?.(deletedTs, `${channel}:${threadTs}`)
    return true
  }
  onThreadDelete?.(`${channel}:${deletedTs}`)
  if (!threadTs && gatewayProfile('slack').isDmId(channel)) onDelete?.(deletedTs, channel)
  return true
}

/** Deletes a Slack message, emitting `onThreadDelete` for a thread root (`threadTs === messageId`) or `onDelete` when the composite thread id (or DM id) is already known. */
export async function deleteSlackMessage(
  app: App,
  parsed: { channel: string; threadTs?: string },
  messageId: string,
  onDelete: ((messageId: string, threadId: string) => void) | null,
  onThreadDelete: ((threadId: string) => void) | null,
): Promise<void> {
  await app.client.chat.delete({ channel: parsed.channel, ts: messageId })
  if (parsed.threadTs === messageId) {
    onThreadDelete?.(`${parsed.channel}:${messageId}`)
    return
  }
  const tid = slackDeleteThreadId(parsed.channel, parsed.threadTs)
  if (tid) onDelete?.(messageId, tid)
}
