// What is typed and not sent, per chat of a hydra, kept on this device until it is sent.

import { KEEP_DAYS_DEFAULT } from '../shared/day-files.js'
import { nowMs } from '../shared/clock.js'
import { useState } from 'preact/hooks'
import { keep, recall, type Key } from './stored.js'

type Saved = Record<string, { text: string; at: number }>
const store = () => localStorage

/** Without the sent ones, and those left longer than a chat's history is kept. */
export const current = (saved: Saved, now: number): Saved =>
  Object.fromEntries(Object.entries(saved).filter(([, d]) => d.text && now - d.at < KEEP_DAYS_DEFAULT * 86_400_000))

/** `drafts` by chat; `setDraft` writes one, over what is stored now, so another tab's other chats stay. */
export function useDrafts(key: Key): [Record<string, string>, (thread: string, text: string) => void] {
  const [saved, setSaved] = useState<Saved>(() => current(recall<Saved>(key, store) ?? {}, nowMs()))
  const setDraft = (thread: string, text: string) => {
    const now = nowMs()
    const next = current({ ...recall<Saved>(key, store), [thread]: { text, at: now } }, now)
    keep(key, next, store)
    setSaved(next)
  }
  return [Object.fromEntries(Object.entries(saved).map(([thread, d]) => [thread, d.text])), setDraft]
}
