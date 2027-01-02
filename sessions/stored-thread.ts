// What a thread's record holds of hydra's own lists (holds, waits, items), checked as threads.json is loaded: a malformed entry is dropped and named in the
// daemon log, and the rest are kept, so one bad entry never costs a thread its record.
import { sanitizeStoredHolds } from '../shared/holds.js'
import { sanitizeStoredWaits } from '../shared/waits.js'
import { sanitizeStoredItems } from '../shared/items.js'
import type { SessionInfo, ThreadMetadata } from './registry.js'

export function dropMalformed(thread: ThreadMetadata): void {
  const { holds, dropped: badHolds } = sanitizeStoredHolds(thread.holds)
  if (holds) thread.holds = holds; else delete thread.holds
  const { waits, dropped: badWaits } = sanitizeStoredWaits(thread.waits)
  if (waits) thread.waits = waits; else delete thread.waits
  const { items, dropped: badItems } = sanitizeStoredItems(thread.items)
  if (items) thread.items = items; else delete thread.items
  logDropped(`thread ${thread.threadId}`, 'hold', badHolds); logDropped(`thread ${thread.threadId}`, 'wait', badWaits); logDropped(`thread ${thread.threadId}`, 'item', badItems)
}

/** The same for a guest's own items, which sessions.json holds. */
export function dropMalformedGuestItems(info: SessionInfo): void {
  const { items, dropped } = sanitizeStoredItems(info.guestItems)
  if (items) info.guestItems = items; else delete info.guestItems
  logDropped(`session ${info.sessionId}`, 'item', dropped)
}

const logDropped = (where: string, what: string, dropped: string[]): unknown =>
  dropped.length && process.stderr.write(`daemon: ${where}: dropped ${dropped.length} malformed ${what}(s) on load (${dropped.join('; ')})\n`)
