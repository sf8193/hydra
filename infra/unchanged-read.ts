// A read that is made again only when its file has changed. Every call asks the file for its version, so an answer is as
// fresh as reading it; only the open and the read are saved. They are what waits when the disk is busy: a status call hardly does.

import { statSync } from 'fs'
import { nowMs } from '../shared/clock.js'

// A file changed this recently is read again next time: where change times are coarse (about 4 ms on many Linux kernels), a second
// write of the same length ("busy" to "idle") can leave the version as it was.
const SETTLED_MS = 1_000
// Far more than the files of every live session. What is remembered of an ended one is no longer asked for, so it is the first to go.
const MAX_KEPT = 500

/** Puts `value` in `kept` as its newest entry, and drops the one longest unused when there are more than `max`. */
export function keepRecent<T>(kept: Map<string, T>, key: string, value: T, max = MAX_KEPT): void {
  kept.delete(key)
  kept.set(key, value)
  if (kept.size > max) kept.delete(kept.keys().next().value!)
}

/** `read`, remembered per path while the file's inode, change time and size stay the same. Null when there is no such file. A null or a throw from `read` is never kept: the file may be half written. */
export function unchangedRead<T extends object>(read: (path: string) => T | null, max = MAX_KEPT): (path: string) => T | null {
  const kept = new Map<string, { version: string; value: T }>()
  return path => {
    // The time before the file is asked: held afterwards, the daemon would take a file written just now for a settled one.
    const asked = nowMs()
    // The version first: a write between it and the read then shows as a change at the next call.
    const s = statSync(path, { bigint: true, throwIfNoEntry: false })
    const version = s && `${s.ino}:${s.ctimeNs}:${s.size}`
    const last = kept.get(path)
    if (last && last.version === version) { keepRecent(kept, path, last, max); return last.value }
    kept.delete(path)
    if (!s || !version) return null
    const value = read(path)
    if (value && asked - Number(s.ctimeMs) >= SETTLED_MS) keepRecent(kept, path, { version, value }, max)
    return value
  }
}
