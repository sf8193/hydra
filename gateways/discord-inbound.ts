// A discord.js message as the daemon's inbound message. A leaf: no gateway state.

import type { Message, PartialMessage } from 'discord.js'
import { writtenByHand } from './discord-history.js'
import type { AttachmentInfo, InboundMessage } from './gateway.js'

/** `late`: the message was fetched after a gap in the connection, not heard live. */
export function normalizeDiscordMessage(msg: Message, late = false): InboundMessage {
  const atts: AttachmentInfo[] = [...msg.attachments.values()].map(att => ({
    id: att.id,
    name: (att.name ?? att.id).replace(/[\[\]\r\n;]/g, '_'),
    contentType: att.contentType ?? null,
    size: att.size,
    url: att.url,
  }))

  return {
    id: msg.id,
    channelId: msg.channelId,
    authorId: msg.author.id,
    authorUsername: msg.author.username,
    content: msg.content,
    isDM: msg.channel.isDMBased(),
    isThread: msg.channel.isThread(),
    isBot: msg.author.bot,
    byHand: writtenByHand(msg),
    parentChannelId: msg.channel.isThread() ? (msg.channel.parentId ?? null) : null,
    hasExistingThread: msg.hasThread,
    existingThreadId: msg.thread?.id ?? null,
    referenceMessageId: msg.reference?.messageId ?? null,
    effectiveThreadId: msg.channel.isThread() ? msg.channelId : (msg.thread?.id ?? null),
    attachments: atts,
    createdAt: msg.createdAt,
    ...(late && { late: true as const }),
  }
}

/** Where a message was said, for the ledger: `dm`, or its conversation and, in a thread, its parent channel. */
export function placesOf(msg: Message): string[] {
  if (msg.channel.isDMBased()) return ['dm']
  return msg.channel.isThread() && msg.channel.parentId ? [msg.channelId, msg.channel.parentId] : [msg.channelId]
}

/** Thread id associated with a deleted message (an anchor message's thread, or the thread containing the reply). */
export function deletedMessageThreadId(msg: Pick<Message | PartialMessage, 'hasThread' | 'thread' | 'channelId' | 'channel'>): string | undefined {
  return msg.hasThread ? msg.thread?.id : msg.channel.isThread() ? msg.channelId : undefined
}
