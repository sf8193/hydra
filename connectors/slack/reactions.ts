// `react` with a Slack conversation as its chat_id: a reaction added to (or, with `remove`, taken off) one message of a conversation the caller answers,
// as the bot of the app that heard it. Held to reply's rule (ownConversationRefusal): a reaction speaks in the conversation as a reply does.
// Two Slack calls: one read that finds the message in the conversation (a ts from elsewhere in the channel is refused), and the reaction.
// Never at a channel's top level: it holds every top-level message there, others' too (a read is kept out of it for the same reason); a DM's is the DM's own.
import { parseConversation, conversationId, appOfEntry, TOP_LEVEL } from '../../shared/slack-conversation.js'
import { isDm } from './places.js'
import { getConversationTable, ownConversationRefusal, slackRuntimeDeps } from './runtime.js'

/** Slack's name for an emoji, as reactions.add takes it (`white_check_mark`); `:name:` is read as `name`. */
const SLACK_EMOJI_NAME = /^[a-z0-9][a-z0-9_+'-]*$/

/** The connection's reaction call for one app, while it is connected (the same one hydra's own ack goes through). */
export const reactionDeps = {
  react: (channel: string, ts: string, name: string, app: string, remove: boolean): Promise<void> => {
    const actions = getConversationTable().slackActions(app)
    return actions ? actions.react(channel, ts, name, remove) : Promise.reject(new Error(`Slack is not connected for app ${app}; try again once it is`))
  },
}

export async function reactInConversation(callerSessionId: string | undefined, conversation: unknown, messageId: unknown, emoji: unknown, remove: boolean): Promise<string> {
  const why = ownConversationRefusal(callerSessionId, conversation, 'a reaction')
  if (why) throw new Error(why)
  const c = parseConversation(conversation)
  const app = appOfEntry(c)
  const id = conversationId(c)
  if (c.threadTs === TOP_LEVEL && !isDm(c.channel)) throw new Error(`${id} is a channel's top level, which holds every top-level message there, others' too: a reaction goes only to a message in a thread bound to your specialist (${conversationId({ ...c, threadTs: '<thread ts>' })}) or in a DM`)
  if (typeof messageId !== 'string' || !/^\d{1,12}\.\d{6}$/.test(messageId)) throw new Error(`message_id ${String(messageId)} is not a Slack message ts (like 1793732224.093059, six digits after the point): copy it from the delivery`)
  const name = typeof emoji === 'string' ? emoji.trim().replace(/^:(.*):$/, '$1') : ''
  if (!SLACK_EMOJI_NAME.test(name)) throw new Error(`emoji ${String(emoji)} is not a Slack emoji name: Slack reacts by name, like white_check_mark or hourglass_flowing_sand`)
  // In this conversation, not elsewhere in its channel: read once (author throws when the message is not in the thread, or is a reply inside one at a DM's top level).
  await slackRuntimeDeps.author(c.channel, messageId, c.threadTs === TOP_LEVEL ? undefined : c.threadTs, app)
  try { await reactionDeps.react(c.channel, messageId, name, app, remove) } catch (err) {
    const w = err instanceof Error ? err.message.split('\n')[0]! : String(err)
    // Already there, or already gone: the state asked for holds, and the result says it was so before this call.
    if ((remove ? /no_reaction/ : /already_reacted/).test(w)) return `:${name}: ${remove ? 'was not' : 'was already'} on ${messageId} in ${id}: nothing changed`
    throw new Error(`${remove ? 'unreact' : 'react'} failed: ${w}`)
  }
  return `${remove ? 'removed' : 'added'} :${name}: ${remove ? 'from' : 'on'} ${messageId} in ${id}`
}
