// Where "New since you left" goes in a chat. What was seen is kept in this browser, so a phone and a desk each have their own.

import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { useHydra } from './hydra.js'
import type { Chat, Entry } from './store.js'
import { keep, recall } from './stored.js'

type Seen = { id: string; at: string }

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
  const key = useHydra().key(`seen.${thread}`)
  /** What was seen before the news. The line follows from it, so it stays when the entry under it goes (a status, once the session says more). */
  const [since, setSince] = useState<Seen | null>(null)
  /** What was seen before this look at the chat, until the line is placed. `read`: a read has begun since, so what it brings counts. */
  const before = useRef<{ seen: Seen | null; read: boolean; uncovered: boolean } | undefined>(undefined)
  const look = (uncovered: boolean) => { before.current = { seen: recall<Seen>(key, () => localStorage), read: uncovered, uncovered } }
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
      const { seen, uncovered } = before.current
      // A look at the panel is not leaving: with nothing new behind it, the line stays where it was.
      if (firstNew(chat.entries, seen)) setSince(seen)
      else if (!uncovered) setSince(null)
      before.current = undefined
    }
    const newest = chat.entries.at(-1)
    if (newest && !document.hidden && !covered) keep(key, { id: newest.id, at: newest.at } satisfies Seen, () => localStorage)
  }, [chat, covered])
  return chat && firstNew(chat.entries, since)
}
