// The last parse of each log, so a chat read again with nothing new in its log costs a stat. In memory only: the log stays the record.

import { statSync, type Stats } from 'fs'

const MAX_ENTRIES = 64
/** Oldest use first. */
const cache = new Map<string, { st: Stats; value: unknown }>()

/** `parse` of the log at `path`, or the last one while the file is unchanged. `key`: whatever else the parse depends on, since one log
 *  (main's) is read for many chats. What is returned is shared between callers: nobody changes it. Null when the file is gone. */
export function cachedLogRead<T>(path: string, key: string, parse: () => T | null): T | null {
  let st: Stats
  // Before the read: a line appended in between then makes the next read parse again, never the reverse.
  try { st = statSync(path) } catch { return null }
  const id = `${path}\0${key}`
  const held = cache.get(id)
  const same = held && held.st.ino === st.ino && held.st.size === st.size && held.st.mtimeMs === st.mtimeMs
  const value = same ? held.value as T : parse()
  if (value === null) return null
  cache.delete(id)
  cache.set(id, { st: same ? held.st : st, value })
  if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value!)
  return value
}
