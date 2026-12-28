// Watches the logs of running sessions, so an open page hears of a step as it is written. A watch that cannot be opened or is lost
// costs only the speed: the server's timer still looks at every log's size.

import { watch, type FSWatcher } from 'fs'
import type { LogTarget } from './web-sessions.js'

/** Writes this close together are told once. */
export const WATCH_DEBOUNCE_MS = 150

export function watchLogs(onChange: (target: LogTarget) => void) {
  /** `replaced`: the file at `path` is no longer the one watched. `timer`: a tell due, which goes with the watch. */
  const watchers = new Map<string, { path: string; thread: string; watcher: FSWatcher; timer?: ReturnType<typeof setTimeout>; replaced?: true }>()
  let stopped = false
  const drop = (key: string) => {
    const held = watchers.get(key)
    held?.watcher.close()
    clearTimeout(held?.timer)
    watchers.delete(key)
  }
  // Not pushed back by later writes: a log written without a pause would never be told.
  const schedule = (target: LogTarget) => {
    const held = watchers.get(target.key)
    if (stopped || !held || held.timer) return
    held.timer = setTimeout(() => { delete held.timer; onChange(target) }, WATCH_DEBOUNCE_MS)
  }
  const clear = () => { for (const key of [...watchers.keys()]) drop(key) }
  return {
    /** Watches what `targets` names, and no longer what it does not. */
    sync(targets: LogTarget[]): void {
      if (stopped) return
      const wanted = new Map(targets.map(t => [t.key, t]))
      for (const [key, held] of watchers) {
        const want = wanted.get(key)
        if (held.replaced || want?.path !== held.path || want.thread !== held.thread) drop(key)
      }
      for (const target of wanted.values()) {
        const { key, thread, path } = target
        if (watchers.has(key)) continue
        try {
          const watcher: FSWatcher = watch(path, event => {
            // A late word from a watch since dropped says nothing of the one that took its place.
            const held = watchers.get(key)
            if (held?.watcher !== watcher) return
            // Renamed: the next sync drops this watch and opens the file now at `path`.
            if (event === 'rename') { held.replaced = true; watcher.close() }
            schedule(target)
          })
          watcher.on('error', () => { if (watchers.get(key)?.watcher === watcher) drop(key) })
          watcher.unref?.()
          watchers.set(key, { path, thread, watcher })
        } catch {
          // Not written yet, or no handle to spare.
        }
      }
    },
    clear,
    stop(): void { stopped = true; clear() },
  }
}
