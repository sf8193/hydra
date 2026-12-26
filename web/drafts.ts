// What is typed and not sent, per chat of a hydra, kept on this device until it is sent.

import { DAY_MS, KEEP_DAYS_DEFAULT } from '../shared/day-files.js'
import { nowMs } from '../shared/clock.js'
import { useState } from 'preact/hooks'
import { keep, recall, type Key } from './stored.js'

type Saved = Record<string, { text: string; at: number }>
const store = () => localStorage

/** Without the sent ones, and those left longer than a chat's history is kept. */
export const current = (saved: Saved, now: number): Saved =>
  Object.fromEntries(Object.entries(saved).filter(([, d]) => d.text && now - d.at < KEEP_DAYS_DEFAULT * DAY_MS))

/** One chat's draft written, the others' as they were. */
export const written = (saved: Saved, thread: string, text: string, now: number): Saved => current({ ...saved, [thread]: { text, at: now } }, now)

/** `drafts` by chat; `setDraft` writes one, over what is stored now, so another tab's other chats stay. */
export function useDrafts(key: Key): [Record<string, string>, (thread: string, text: string) => void] {
  const [saved, setSaved] = useState<Saved>(() => current(recall<Saved>(key, store) ?? {}, nowMs()))
  const setDraft = (thread: string, text: string) => {
    const next = written(recall<Saved>(key, store) ?? {}, thread, text, nowMs())
    keep(key, next, store)
    setSaved(next)
  }
  return [Object.fromEntries(Object.entries(saved).map(([thread, d]) => [thread, d.text])), setDraft]
}
