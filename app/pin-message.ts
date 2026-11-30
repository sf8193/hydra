// `pin_message` and `unpin_message`: where a session may pin (reply's place rule, postable.ts) and which message (one the bot sent).
import { gateway } from '../infra/config.js'
import { gatewayProfile } from '../shared/gateways/index.js'
import { assertPostable } from './postable.js'

/** Pin or unpin a message the bot sent, where the bot may post. `retry` is the dispatcher's send retry. */
export async function pinOrUnpin(
  tool: 'pin_message' | 'unpin_message', chatId: string, messageId: string, retry: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<string> {
  const pin = tool === 'pin_message'
  if (chatId.startsWith('slack:')) throw new Error(`${tool}: pinning is not available in a Slack conversation`)
  const act = pin ? gateway.pin : gateway.unpin
  if (!act || !gateway.messageAuthorId) throw new Error(`${tool}: pinning is not available on ${gatewayProfile(gateway.platform).label}`)
  await assertPostable(chatId)
  // A message the bot sent (any session's, or the daemon's): the check is the bot's author id, which every session shares. Never a person's words.
  const author = await gateway.messageAuthorId(chatId, messageId)
  if (!gateway.botId || author !== gateway.botId) throw new Error(`${tool}: message ${messageId} was not sent by this bot; a session pins only the bot's own messages`)
  await retry(() => act.call(gateway, chatId, messageId))
  return `${pin ? 'pinned' : 'unpinned'} (id: ${messageId})`
}
