// What a thread's record holds of hydra's own lists (holds, waits), checked as threads.json is loaded: a malformed entry is dropped and named in the
// daemon log, and the rest are kept, so one bad entry never costs a thread its record.
import { sanitizeStoredHolds } from '../shared/holds.js'
import { sanitizeStoredWaits } from '../shared/waits.js'
import type { ThreadMetadata } from './registry.js'

export function dropMalformed(thread: ThreadMetadata): void {
  const { holds, dropped: badHolds } = sanitizeStoredHolds(thread.holds)
  if (holds) thread.holds = holds; else delete thread.holds
  const { waits, dropped: badWaits } = sanitizeStoredWaits(thread.waits)
  if (waits) thread.waits = waits; else delete thread.waits
  for (const [what, dropped] of [['hold', badHolds], ['wait', badWaits]] as const) {
    if (dropped.length) process.stderr.write(`daemon: thread ${thread.threadId}: dropped ${dropped.length} malformed ${what}(s) on load (${dropped.join('; ')})\n`)
  }
}
