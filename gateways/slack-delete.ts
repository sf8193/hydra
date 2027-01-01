import type { App } from '@slack/bolt'
import { gatewayProfile } from '../shared/gateways/index.js'

type SlackDeleteEvent = {
  channel?: string
  subtype?: string
  deleted_ts?: string
  previous_message?: { thread_ts?: string }
  message?: { subtype?: string; ts?: string; thread_ts?: string }
}

function invokeThreadDelete(onThreadDelete: ((threadId: string) => void) | null, threadId: string): void {
  try {
    onThreadDelete?.(threadId)
  } catch (e) {
    process.stderr.write(`slack gateway: thread delete handler error: ${e}\n`)
  }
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
    if (ev.channel && inner.ts && inner.thread_ts === inner.ts) invokeThreadDelete(onThreadDelete, `${ev.channel}:${inner.ts}`)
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
  invokeThreadDelete(onThreadDelete, `${channel}:${deletedTs}`)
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
    invokeThreadDelete(onThreadDelete, `${parsed.channel}:${messageId}`)
    return
  }
  const tid = parsed.threadTs ? `${parsed.channel}:${parsed.threadTs}` : gatewayProfile('slack').isDmId(parsed.channel) ? parsed.channel : undefined
  if (tid) onDelete?.(messageId, tid)
}

/** Checks whether a Slack thread or channel still exists; a tombstoned thread root counts as gone. */
export async function slackThreadExists(app: App, parsed: { channel: string; threadTs?: string }): Promise<boolean> {
  try {
    if (parsed.threadTs) {
      const res = await app.client.conversations.replies({ channel: parsed.channel, ts: parsed.threadTs, limit: 1 })
      return (res.messages?.find(m => m.ts === parsed.threadTs) as { subtype?: string } | undefined)?.subtype !== 'tombstone'
    }
    await app.client.conversations.info({ channel: parsed.channel })
    return true
  } catch (err) {
    const code = (err as { data?: { error?: unknown } })?.data?.error
    return !(code === 'thread_not_found' || code === 'channel_not_found')
  }
}
