import { gateway } from '../infra/config.js'
import { operatorIds, channelPolicy } from '../sessions/access.js'
import { gatewayProfile } from '../shared/gateways/index.js'

/** Throws unless the bot may post in this chat-gateway channel: the operator's DM, or a channel or thread hydra.toml admits. `reply` and the pin tools share it. */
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

/** `pin_message` / `unpin_message`: pin or unpin one of the bot's own messages where it may post. `retry` is the dispatcher's send retry. */
export async function pinOrUnpin(
  tool: 'pin_message' | 'unpin_message', chatId: string, messageId: string, retry: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<string> {
  const pin = tool === 'pin_message'
  if (chatId.startsWith('slack:')) throw new Error(`${tool}: pinning is not available in a Slack conversation`)
  const act = pin ? gateway.pin : gateway.unpin
  if (!act || !gateway.messageAuthorId) throw new Error(`${tool}: pinning is not available on ${gatewayProfile(gateway.platform).label}`)
  await assertPostable(chatId)
  // Only the bot's own message: a session pins what it said, never someone else's words.
  const author = await gateway.messageAuthorId(chatId, messageId)
  if (!gateway.botId || author !== gateway.botId) throw new Error(`${tool}: message ${messageId} was not sent by this bot; a session pins only the bot's own messages`)
  await retry(() => act.call(gateway, chatId, messageId))
  return `${pin ? 'pinned' : 'unpinned'} (id: ${messageId})`
}
