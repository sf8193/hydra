// Whether the bot may post in a chat-gateway channel: the one answer, for `reply` and for the pin tools (pin-message.ts).
import { gateway } from '../infra/config.js'
import { operatorIds, channelPolicy } from '../sessions/access.js'

/** Throws unless the bot may post in this chat-gateway channel: the operator's DM, or a channel or thread hydra.toml admits. */
export async function assertPostable(chatId: string): Promise<void> {
  const ch = await gateway.fetchChannel(chatId)
  if (ch.isDM) {
    if (!operatorIds().includes(ch.recipientId)) {
      throw new Error(`channel ${chatId} is not allowlisted (DM recipient ${ch.recipientId || 'unknown'})`)
    }
  } else {
    if (!channelPolicy({ isDM: false, channelId: ch.id, parentChannelId: ch.parentId })) {
      throw new Error(`channel ${chatId} is not allowlisted`)
    }
  }
}
