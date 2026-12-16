// A session's home is its own thread. It may also hear other chats (bind_session, app/hears.ts): a message in one that no thread's own session
// takes goes to it, not to main. The chats are kept on the home thread's entry, which threads.json stores and loads whole, so a handoff,
// resume or revive in that thread keeps them.
import type { InboundMessage } from '../gateways/gateway.js'
import { registry, threadRegistry, type SessionInfo, type ThreadMetadata } from './registry.js'
import { occupancy } from './session-reachability.js'
import { occupied } from './occupancy.js'
import { mentionsUs } from './access.js'
import { BOT_TAGGED } from '../shared/constants.js'

type Hearing = ThreadMetadata & { hears?: string[] }

/** The session recorded in a thread, live or dead. */
export const sessionIn = (threadId: string): SessionInfo | undefined => registry.get(registry.getByThread(threadId) ?? '')

/** The home thread whose session also hears one of these chats; the earlier chat wins (a thread before its channel). */
export function hearerThread(chatIds: readonly (string | null)[]): ThreadMetadata | undefined {
  for (const id of chatIds) {
    if (!id) continue
    for (const t of threadRegistry.values() as IterableIterator<Hearing>) if (t.hears?.includes(id)) return t
  }
  return undefined
}

export function setHears(threadId: string, chatId: string, on: boolean): void {
  const thread: Hearing | undefined = threadRegistry.get(threadId)
  if (!thread) throw new Error(`no thread ${threadId}`)
  const rest = (thread.hears ?? []).filter(c => c !== chatId)
  thread.hears = on ? [...rest, chatId] : rest
  threadRegistry.persist()
}

/**
 * The live session that also hears where this message was posted: its thread first, then the channel it is in. A thread that has a home session
 * of its own, even a dead one, is that session's: its messages are never taken from it.
 */
export function hearerOf(msg: Pick<InboundMessage, 'channelId' | 'effectiveThreadId' | 'parentChannelId'>): SessionInfo | undefined {
  const thread = registry.resolveThreadId(msg)
  if (registry.getByThread(thread)) return undefined
  const home = hearerThread([thread, msg.parentChannelId])
  const session = home && sessionIn(home.threadId)
  return session && occupied(occupancy(session)) ? session : undefined
}

/**
 * Meta for a message that reaches the target outside its own thread, because it is bound to the chat (bind_session): whether the bot was tagged.
 * Empty for a message in the target's own thread. The reply guard expects no answer to an untagged one (`BOT_TAGGED.no`).
 * A lookup that fails counts as a tag: a missed question costs more than a needless answer.
 */
export async function heardMeta(msg: InboundMessage, chatId: string, targetSessionId: string | undefined): Promise<Record<string, string>> {
  const home = registry.get(targetSessionId ?? '')?.threadId
  if (!home || home === chatId) return {}
  return { [BOT_TAGGED.key]: await mentionsUs(msg).then(tagged => tagged ? BOT_TAGGED.yes : BOT_TAGGED.no, () => BOT_TAGGED.yes) }
}
