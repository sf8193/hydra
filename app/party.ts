import type { SessionInfo } from '../sessions/registry.js'
import { emojiOf } from '../sessions/anchor-state.js'
import { bylineLine, partyLink, type Party } from '../infra/quiet-send.js'
import { routeThreadId } from '../sessions/thread-route.js'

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
