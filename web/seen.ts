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

/** The entry the line stands above. It is placed by the first read after the chat opens or the page is shown again, and then stays. */
export function useNewLine(thread: string, chat: Chat | undefined): string | undefined {
  const [line, setLine] = useState<string>()
  /** What was seen before this look at the chat, until the line is placed. */
  const before = useRef<{ seen: Seen | null; reading: boolean } | undefined>(undefined)
  const [looks, setLooks] = useState(0)
  useEffect(() => {
    const shown = () => { if (!document.hidden) setLooks(n => n + 1) }
    document.addEventListener('visibilitychange', shown)
    return () => document.removeEventListener('visibilitychange', shown)
  }, [])
  useLayoutEffect(() => { before.current = { seen: recall<Seen>(key(thread), () => localStorage), reading: false } }, [looks])
  useLayoutEffect(() => {
    if (!chat) return
    if (before.current) {
      if (chat.pending) before.current.reading = true
      if (chat.pending || !before.current.reading) return
      setLine(firstNew(chat.entries, before.current.seen))
      before.current = undefined
    }
    const newest = chat.entries.at(-1)
    if (newest && !document.hidden) keep(key(thread), { id: newest.id, at: newest.at } satisfies Seen, () => localStorage)
  }, [chat])
  return line
}
