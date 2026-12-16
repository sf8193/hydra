// A session's home is its own thread. It may also hear another thread or channel (bind_session): a message there that no thread's own session
// takes goes to it, not to main. The chats are kept on the home thread's entry (ThreadMetadata.hears), so a handoff, resume or revive in that
// thread keeps them.
import { gateway } from '../infra/config.js'
import { safeSend } from '../infra/util.js'
import type { InboundMessage } from '../gateways/gateway.js'
import { registry, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { occupancy } from '../sessions/session-reachability.js'
import { occupied } from '../sessions/occupancy.js'
import { assertPostable } from './postable.js'

/** The live session that also hears where this message was posted: its thread first, then the channel it is in. */
export function hearerOf(msg: Pick<InboundMessage, 'channelId' | 'effectiveThreadId' | 'parentChannelId'>): SessionInfo | undefined {
  const home = threadRegistry.hearerOf([registry.resolveThreadId(msg), msg.parentChannelId])
  const session = home && registry.get(registry.getByThread(home.threadId) ?? '')
  return session && occupied(occupancy(session)) ? session : undefined
}

/**
 * `bind_session`: a session also hears `chat_id` (a thread or channel), or stops. A session binds itself; main binds any live session.
 * Everything is checked before anything is stored, so a refusal changes nothing.
 */
export async function bindHearing(callerSessionId: string | undefined, args: { chat_id: string; session?: string; unbind?: boolean }): Promise<string> {
  const name = args.session?.trim()
  if (name && callerSessionId !== 'main') throw new Error('only main binds another session: leave session out to bind yourself')
  const target = name ? registry.findByName(name) : registry.get(callerSessionId ?? '')
  if (!target || !occupied(occupancy(target))) throw new Error(name ? `no live session "${name}": name one from list_sessions` : 'main has no thread of its own: pass session')
  const chatId = args.chat_id.trim()
  if (args.unbind) {
    threadRegistry.setHears(target.threadId, chatId, false)
    return `${target.tmuxName} no longer hears ${chatId}`
  }
  if ((await gateway.fetchChannel(chatId)).isDM) throw new Error('a DM cannot be bound: its messages go to main')
  await assertPostable(chatId)
  if (chatId === target.threadId) throw new Error(`${chatId} is ${target.tmuxName}'s own thread: it hears it already`)
  const home = registry.get(registry.getByThread(chatId) ?? '')
  if (home && occupied(occupancy(home))) throw new Error(`${chatId} is ${home.tmuxName}'s own thread: it hears every message there, so a bind would never fire`)
  const other = threadRegistry.hearerOf([chatId])
  if (other && other.threadId !== target.threadId) throw new Error(`${chatId} is already heard by ${registry.get(registry.getByThread(other.threadId) ?? '')?.tmuxName ?? other.threadId}: unbind it first`)
  threadRegistry.setHears(target.threadId, chatId, true)
  void safeSend(target.threadId, `Now also hearing ${chatId}: a message there arrives here tagged with that chat_id. Answer with reply(chat_id="${chatId}"); this thread stays your home.`)
  return `${target.tmuxName} now also hears ${chatId}; main no longer gets its messages`
}
