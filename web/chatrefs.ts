// What a message's words can lead to: this session's pull requests, and other sessions' chats. Plain data, made by the page.

import { CHECK_WORDS } from '../shared/board-links.js'
import type { BoardSession } from '../shared/home-board.js'
import { prsOf } from './links.js'

export type Pr = { url: string; number: string; /** Its checks, when hydra watches them. */ state?: string }
/** `key` changes when anything here does, so a message is drawn again only then. */
export type ChatRefs = { key: string; prs: Pr[]; chats: ReadonlyMap<string, string> }

export const NO_REFS: ChatRefs = { key: '', prs: [], chats: new Map() }

/** `s`: the chat's session. `chats`: every session's name and the address of its chat. */
export function chatRefs(s: BoardSession | undefined, chats: ReadonlyMap<string, string>): ChatRefs {
  const prs = s ? prsOf(s).map((url): Pr => {
    const watch = s.links.find(l => l.kind === 'watch' && l.url === url)
    const state = watch?.kind === 'watch' ? CHECK_WORDS[watch.check] : undefined
    return { url, number: url.slice(url.lastIndexOf('/') + 1), ...(state && { state }) }
  }) : []
  return { key: JSON.stringify([prs, [...chats]]), prs, chats }
}
