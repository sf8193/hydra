// Where "New since you left" goes in a chat. What was seen is the same on every device (reader.tsx).

import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Seen } from '../shared/web-reader.js'
import type { ReaderHandle } from './reader.js'
import type { Chat, Entry } from './store.js'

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
export function useNewLine(reader: ReaderHandle, thread: string, chat: Chat | undefined, covered: boolean): string | undefined {
  /** What was seen before the news. The line follows from it, so it stays when the entry under it goes (a status, once the session says more). */
  const [since, setSince] = useState<Seen | null>(null)
  /** A look at the chat, until the line is placed: nothing is marked meanwhile. `read`: a read has begun since, so what it brings counts. */
  const before = useRef<{ read: boolean; uncovered: boolean } | undefined>(undefined)
  const look = (uncovered: boolean) => { before.current = { read: uncovered, uncovered } }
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
      if (chat.pending || !before.current.read || !reader.ready) return
      const { uncovered } = before.current
      // Asked now: another device may have read on since the look began, which only hydra's answer says.
      const seen = reader.seen(thread)
      // A look at the panel is not leaving: with nothing new behind it, the line stays where it was.
      if (firstNew(chat.entries, seen)) setSince(seen)
      else if (!uncovered) setSince(null)
      before.current = undefined
    }
    const newest = chat.entries.at(-1)
    if (newest && !document.hidden && !covered) reader.see(thread, { id: newest.id, at: newest.at })
  }, [chat, covered, reader.ready])
  return chat && firstNew(chat.entries, since)
}
