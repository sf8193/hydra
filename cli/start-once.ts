// Starting main from one process at a time.

import { closeSync, openSync, rmSync, statSync } from 'fs'
import { nowMs } from '../shared/clock.js'

/** A start that ended without letting go of the lock (it exits on an error) holds it no longer than this. */
const START_LOCK_MS = 60_000
/**
 * Two ticks (the timer's, and the web page's Restart), or a tick and `hydra up`, can run at once. The second waits, then finds main up: starting it again would end
 * a main that already has the messages that waited for it.
 */
export async function startOnce(lock: string, up: () => boolean, start: () => Promise<void>): Promise<void> {
  for (;;) {
    try { closeSync(openSync(lock, 'wx')); break } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      const since = statSync(lock, { throwIfNoEntry: false })?.mtimeMs
      if (since !== undefined && nowMs() - since > START_LOCK_MS) rmSync(lock, { force: true })
      else await Bun.sleep(100)
    }
  }
  try { if (!up()) await start() } finally { rmSync(lock, { force: true }) }
}
