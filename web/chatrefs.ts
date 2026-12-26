// What a message's words can lead to: this session's pull requests, and other sessions' chats. Plain data, made by the page.

import type { BoardSession } from '../shared/home-board.js'
import { prsOf, type Pr } from './links.js'

/**
 * `key` changes when `prs` or `chats` do, so a message is drawn again only then. `numbers`, whether a bare "#212" means one of these, is
 * fixed by who sent the message.
 */
export type ChatRefs = { key: string; prs: Pr[]; numbers: boolean; chats: ReadonlyMap<string, string>; /** The words of this message that open a file. */ files?: ReadonlyMap<string, () => void> }

export const NO_REFS: ChatRefs = { key: '', prs: [], numbers: false, chats: new Map() }

/** `s`: the chat's session. `chats`: every session's name and the address of its chat. */
export function chatRefs(s: BoardSession | undefined, chats: ReadonlyMap<string, string>): ChatRefs {
  const prs = s ? prsOf(s) : []
  // Sorted: the board's rows change places as sessions work, and that alone must not draw the history again.
  return { key: JSON.stringify([prs, [...chats].sort()]), prs, numbers: true, chats }
}

/** For words from another session: its "#212" is about its own repo, not this session's. */
export const elsewhere = (refs: ChatRefs): ChatRefs => ({ ...refs, numbers: false })
