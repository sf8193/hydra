import type { SessionInfo } from '../sessions/registry.js'
import { emojiOf } from '../sessions/anchor-state.js'
import { bylineLine, partyLink, type Party } from '../infra/quiet-send.js'
import { routeThreadId } from '../sessions/thread-route.js'
import { DEFAULT_SESSION_CHANNEL, gateway } from '../infra/config.js'
import { conversationsOf, noteVisitor } from '../infra/conversations.js'
import { resolveEngine } from '../sessions/engine-instances.js'
import type { ChatAuthor } from '../shared/chat-entry.js'
import { registry } from '../sessions/registry.js'

/** A session as a line names it. A link is a nicety: a failed lookup leaves the name plain and never blocks a send. */
export async function partyOf(s: SessionInfo, threadUrl: (threadId: string) => Promise<string>): Promise<Party> {
  return {
    name: s.tmuxName,
    emoji: emojiOf(s),
    // The link is to the thread the session is reached through: its own, or the one it reports to when it has none the gateway can address.
    url: await partyLink({ ...s, threadId: routeThreadId(s) ?? s.threadId }, threadUrl, m => process.stderr.write(`daemon: ${m}\n`)),
  }
}

/**
 * The byline a post into `chatId` carries: one naming the caller when it posts outside its own thread, or when it is a guest, whose record
 * holds its host's thread. Main and a caller with no record post as the bot, with none.
 */
export async function bylineFor(caller: SessionInfo | undefined, chatId: string, threadUrl: (threadId: string) => Promise<string>): Promise<string | undefined> {
  return caller && (caller.sessionType === 'thread_guest' || chatId !== caller.threadId) ? bylineLine(await partyOf(caller, threadUrl)) : undefined
}

/** The room a byline takes in a message as the widest gateway renders it: Discord's `-# ` line and its line break. */
export function bylineRoom(byline: string | undefined): number {
  return byline ? byline.length + 4 : 0
}

/**
 * For a gateway with a page: who a reply is by. A reply with a byline (and main's, outside its own chat) is another's there, and that
 * session is noted, so the chat's history reads its log too.
 */
export function replyAuthor(caller: string | undefined, chatId: string, byline: string | undefined): { author?: ChatAuthor } {
  if (!gateway.page) return {}
  if (caller === 'main' ? chatId === DEFAULT_SESSION_CHANNEL : byline === undefined) return { author: { who: 'session' } }
  const info = registry.get(caller ?? '')
  if (info) {
    noteVisitor(chatId, { sessionId: info.sessionId, tmuxName: info.tmuxName, engine: info.engine, codexHomeName: info.codexHomeName, ...(info.host && { host: info.host }) })
    conversationsOf(info.sessionId, info.claudeSessionId ?? info.codexThreadId ?? resolveEngine(info.engine).conversationNow?.(info))
  }
  return { author: { who: 'other', name: info?.tmuxName ?? caller ?? '' } }
}
