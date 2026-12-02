// `react`: a reaction added to a message, or with `remove` the bot's own taken off. A Slack conversation's message goes through the app that heard
// the conversation (connectors/slack/reactions.ts holds who may); any other through the gateway, when it posts reactions at all.
import { gateway } from '../infra/config.js'
import { gatewayProfile } from '../shared/gateways/index.js'
import { reactInConversation } from '../connectors/slack/reactions.js'
import type { ToolArgsMap } from '../shared/tool-args.js'

/** `retry` is the dispatcher's send retry. */
export async function reactOrUnreact(callerSessionId: string | undefined, args: ToolArgsMap['react'], retry: <T>(fn: () => Promise<T>) => Promise<T>): Promise<string> {
  const { chat_id, message_id, emoji, remove = false } = args
  if (chat_id.startsWith('slack:')) return reactInConversation(callerSessionId, chat_id, message_id, emoji, remove)
  if (!gateway.postsReactions) return `no-op on ${gatewayProfile(gateway.platform).label} (reactions disabled)`
  await retry(() => remove ? gateway.unreact(chat_id, message_id, emoji) : gateway.react(chat_id, message_id, emoji))
  return remove ? 'unreacted' : 'reacted'
}
