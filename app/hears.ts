// bind_session: a session also hears another thread or channel. The store and the routing lookup are in sessions/hears.ts.
import { gateway } from '../infra/config.js'
import { channelPolicy } from '../sessions/access.js'
import { safeSend } from '../infra/util.js'
import { registry, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { occupancy } from '../sessions/session-reachability.js'
import { occupied } from '../sessions/occupancy.js'
import { mainChannel } from '../sessions/main.js'
import { hearerThread, sessionIn, setHears } from '../sessions/hears.js'
import { assertPostable } from './postable.js'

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
  const chat = await gateway.fetchChannel(chatId)
  if (chat.isDM) throw new Error('a DM cannot be bound: its messages go to main')
  await assertPostable(chatId)
  if (callerSessionId !== 'main' && chatId === mainChannel()) throw new Error(`${chatId} is the channel main hears the operator in: only main binds a session there`)
  if (chatId === target.threadId) throw new Error(`${chatId} is ${target.tmuxName}'s own thread: it hears it already`)
  const home = sessionIn(chatId)
  if (live(home)) throw new Error(`${chatId} is ${home.tmuxName}'s own thread: it hears every message there, so a bind would never fire`)
  const other = hearerThread([chatId])
  if (other && other.threadId !== target.threadId) throw new Error(`${chatId} is already heard by ${sessionIn(other.threadId)?.tmuxName ?? other.threadId}: unbind it first`)
  setHears(target.threadId, chatId, true)
  void safeSend(target.threadId, `Now also hearing ${chatId}; this thread stays your home. Its messages arrive with bot_tagged: answer a tag with reply(chat_id), otherwise answer only when you hold what the sender needs (a question you can answer, someone stuck, a bug).`)
  const tagOnly = channelPolicy({ isDM: false, channelId: chat.id, parentChannelId: chat.parentId })?.requireMention ? ' That chat requires a tag, so it will hear tagged messages only.' : ''
  return `${target.tmuxName} now also hears ${chatId}; main no longer gets its messages.${tagOnly}`
}

/** Ends whoever's bind of `chatId` it is, live or not (a dead session's bind comes back when it revives). A session ends only its own; main ends any. */
function unbindHearing(callerSessionId: string | undefined, chatId: string, named: SessionInfo | undefined): string {
  const owner = hearerThread([chatId])
  if (!owner) throw new Error(`${chatId} is not bound to any session`)
  const ownerName = sessionIn(owner.threadId)?.tmuxName ?? owner.threadId
  if (callerSessionId !== 'main' && owner.threadId !== named?.threadId) throw new Error(`${chatId} is heard by ${ownerName}, not you: only main unbinds another session`)
  setHears(owner.threadId, chatId, false)
  return `${ownerName} no longer hears ${chatId}`
}
