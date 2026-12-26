// Where "New since you left" goes in a chat. What was seen is kept in this browser, so a phone and a desk each have their own.

import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Chat, Entry } from './store.js'
import { keep, recall } from './stored.js'

export type Seen = { id: string; at: string }
const key = (thread: string) => `hydra.seen.${thread}`

/** The first entry after the last one seen. By time where that one is gone: a status line goes once the session says something later. */
export function firstNew(entries: readonly Entry[], seen: Seen | null): string | undefined {
  if (!seen) return undefined
  const at = entries.findIndex(e => e.id === seen.id)
  return (at >= 0 ? entries[at + 1] : entries.find(e => e.at > seen.at))?.id
}

/**
 * The entry the line stands above. It is placed by the first read after the chat opens or the page is shown again, or as soon as what
 * `covered` the chat is gone, and then stays.
 */
export function useNewLine(thread: string, chat: Chat | undefined, covered: boolean): string | undefined {
  const [line, setLine] = useState<string>()
  /** What was seen before this look at the chat, until the line is placed. `read`: a read has begun since, so what it brings counts. */
  const before = useRef<{ seen: Seen | null; read: boolean } | undefined>(undefined)
  const look = (read: boolean) => { before.current = { seen: recall<Seen>(key(thread), () => localStorage), read } }
  const [looks, setLooks] = useState(0)
  useEffect(() => {
    const shown = () => { if (!document.hidden) setLooks(n => n + 1) }
    document.addEventListener('visibilitychange', shown)
    return () => document.removeEventListener('visibilitychange', shown)
  }, [])
  const was = useRef(covered)
  // A covered chat went on hearing its messages, so uncovering it starts no read.
  useLayoutEffect(() => { if (was.current && !covered && !before.current) look(true); was.current = covered }, [covered])
  useLayoutEffect(() => look(false), [looks])
  useLayoutEffect(() => {
    if (!chat) return
    if (before.current) {
      if (chat.pending) before.current.read = true
      if (chat.pending || !before.current.read) return
      setLine(firstNew(chat.entries, before.current.seen))
      before.current = undefined
    }
    const newest = chat.entries.at(-1)
    if (newest && !document.hidden && !covered) keep(key(thread), { id: newest.id, at: newest.at } satisfies Seen, () => localStorage)
  }, [chat, covered])
  return line
}
