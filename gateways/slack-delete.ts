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
 * Replies go to `onDelete`; confirmed roots (`thread_ts === ts`/`deleted_ts`) go to `onThreadDelete`.
 * Top-level deletes without `thread_ts` emit `onThreadDelete` with `{ speculative: true }` because Slack
 * omits thread metadata when no replies exist; bare DM deletes also notify `onDelete` to clear DM marks.
 */
export function handleSlackMessageDeleted(
  message: unknown,
  onDelete: ((messageId: string, threadId: string) => void) | null,
  onThreadDelete: ((threadId: string, opts?: { speculative?: boolean }) => void) | null,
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
  if (threadTs) {
    onThreadDelete?.(`${channel}:${deletedTs}`)
    return true
  }
  onThreadDelete?.(`${channel}:${deletedTs}`, { speculative: true })
  if (gatewayProfile('slack').isDmId(channel)) onDelete?.(deletedTs, channel)
  return true
}

/** Deletes a Slack message, emitting `onThreadDelete` for a thread root (`threadTs === messageId`) or `onDelete` when the composite thread id (or DM id) is already known. */
export async function deleteSlackMessage(
  app: App,
  parsed: { channel: string; threadTs?: string },
  messageId: string,
  onDelete: ((messageId: string, threadId: string) => void) | null,
  onThreadDelete: ((threadId: string, opts?: { speculative?: boolean }) => void) | null,
): Promise<void> {
  await app.client.chat.delete({ channel: parsed.channel, ts: messageId })
  if (parsed.threadTs === messageId) {
    onThreadDelete?.(`${parsed.channel}:${messageId}`)
    return
  }
  const tid = slackDeleteThreadId(parsed.channel, parsed.threadTs)
  if (tid) onDelete?.(messageId, tid)
}
