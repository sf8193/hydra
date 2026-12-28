// What a thread keeps for whoever works in it next (its holds, its waits), when a revive has to go on in a new thread because the old one is gone:
// the new session is told of them, and they move with the work.
import { nowMs } from '../shared/clock.js'
import { formatHoldsNotice } from '../shared/holds.js'
import { formatWaitsNotice } from '../shared/waits.js'
import type { ThreadMetadata } from '../sessions/registry.js'
import { moveWaits } from '../sessions/waits.js'
import { moveThreadHolds } from './holds.js'

/** The start notice of what `thread` keeps, or undefined when it keeps nothing. */
export const keptNotice = (thread: ThreadMetadata): string | undefined =>
  [...(thread.holds?.length ? [formatHoldsNotice(thread.holds)] : []), ...(thread.waits?.length ? [formatWaitsNotice(thread.waits, nowMs())] : [])].join('\n\n') || undefined

export function moveKept(from: ThreadMetadata, toThreadId: string, sessionLabel: string): void {
  moveThreadHolds(from, toThreadId, sessionLabel)
  moveWaits(from.threadId, toThreadId)
}
