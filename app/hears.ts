// A session's home is its own thread. It may also hear another thread or channel (bind_session): a message there that no thread's own session
// takes goes to it, not to main. The chats are kept on the home thread's entry (ThreadMetadata.hears), so a handoff, resume or revive in that
// thread keeps them.
import { gateway } from '../infra/config.js'
import { safeSend } from '../infra/util.js'
import type { InboundMessage } from '../gateways/gateway.js'
import { registry, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { occupancy } from '../sessions/session-reachability.js'
import { occupied } from '../sessions/occupancy.js'
import { mainChannel } from '../sessions/main.js'
import { assertPostable } from './postable.js'

/**
 * The live session that also hears where this message was posted: its thread first, then the channel it is in. A thread that has a home session
 * of its own, even a dead one, is that session's: its messages are never taken from it.
 */
export function hearerOf(msg: Pick<InboundMessage, 'channelId' | 'effectiveThreadId' | 'parentChannelId'>): SessionInfo | undefined {
  const thread = registry.resolveThreadId(msg)
  if (registry.getByThread(thread)) return undefined
  const home = threadRegistry.hearerOf([thread, msg.parentChannelId])
  const session = home && sessionIn(home.threadId)
  return session && occupied(occupancy(session)) ? session : undefined
}

/** The session recorded in a thread, live or dead. */
const sessionIn = (threadId: string): SessionInfo | undefined => registry.get(registry.getByThread(threadId) ?? '')

/**
 * `bind_session`: a session also hears `chat_id` (a thread or channel), or stops. A session binds itself; main binds any live session.
 * Everything is checked before anything is stored, so a refusal changes nothing.
 */
export async function bindHearing(callerSessionId: string | undefined, args: { chat_id: string; session?: string; unbind?: boolean }): Promise<string> {
  const name = args.session?.trim()
  const chatId = args.chat_id.trim()
  if (name && callerSessionId !== 'main') throw new Error('only main binds another session: leave session out to bind yourself')
  const live = (s: SessionInfo | undefined): s is SessionInfo => !!s && occupied(occupancy(s))
  const target = name ? [...registry.values()].find(s => s.tmuxName === name && live(s)) : registry.get(callerSessionId ?? '')
  if (args.unbind) return unbindHearing(callerSessionId, chatId, target)
  if (!live(target)) throw new Error(name ? `no live session "${name}": name one from list_sessions` : 'main has no thread of its own: pass session')
  if ((await gateway.fetchChannel(chatId)).isDM) throw new Error('a DM cannot be bound: its messages go to main')
  await assertPostable(chatId)
  if (callerSessionId !== 'main' && chatId === mainChannel()) throw new Error(`${chatId} is the channel main hears the operator in: only main binds a session there`)
  if (chatId === target.threadId) throw new Error(`${chatId} is ${target.tmuxName}'s own thread: it hears it already`)
  const home = sessionIn(chatId)
  if (live(home)) throw new Error(`${chatId} is ${home.tmuxName}'s own thread: it hears every message there, so a bind would never fire`)
  const other = threadRegistry.hearerOf([chatId])
  if (other && other.threadId !== target.threadId) throw new Error(`${chatId} is already heard by ${sessionIn(other.threadId)?.tmuxName ?? other.threadId}: unbind it first`)
  threadRegistry.setHears(target.threadId, chatId, true)
  void safeSend(target.threadId, `Now also hearing ${chatId}: a message there arrives here tagged with that chat_id. Answer with reply(chat_id="${chatId}"); this thread stays your home.`)
  return `${target.tmuxName} now also hears ${chatId}; main no longer gets its messages`
}

/** Ends whoever's bind of `chatId` it is, live or not (a dead session's bind comes back when it revives). A session ends only its own; main ends any. */
function unbindHearing(callerSessionId: string | undefined, chatId: string, named: SessionInfo | undefined): string {
  const owner = threadRegistry.hearerOf([chatId])
  if (!owner) throw new Error(`${chatId} is not bound to any session`)
  const ownerName = sessionIn(owner.threadId)?.tmuxName ?? owner.threadId
  if (callerSessionId !== 'main' && owner.threadId !== named?.threadId) throw new Error(`${chatId} is heard by ${ownerName}, not you: only main unbinds another session`)
  threadRegistry.setHears(owner.threadId, chatId, false)
  return `${ownerName} no longer hears ${chatId}`
}
