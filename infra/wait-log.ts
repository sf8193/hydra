// The wait log: one JSON line per wait delivered, in `<state dir>/waits/YYYY-MM-DD.jsonl` (dir 0700, file 0600). It answers what sessions are woken for,
// so wakes can be grouped by purpose (`why`). Kept as long as `[events] keep_days`, like the event stream and the progress log.

import { nowMs } from '../shared/clock.js'
import { createDayLog } from './day-log.js'

export const WAITS_LOG_DIR = 'waits'

const log = createDayLog({ subdir: WAITS_LOG_DIR, label: 'wait log', notRecorded: 'delivered waits are not being recorded', dirMode: 0o700, fileMode: 0o600 })

/** One delivered wait. Times are ISO 8601. `session` and `session_id` are who was woken; `set_by` is who set it, a predecessor perhaps. */
export type WaitLogEntry = {
  id: string; thread_id: string; session: string; session_id: string; set_by: string; why: string
  set_at: string; due_at: string; delivered_at: string
}

/** Appends one line per wait. Never throws. */
export const recordDeliveredWaits = (entries: readonly WaitLogEntry[], now = nowMs()): void => log.append(entries.map(e => JSON.stringify(e)), now)

/** Deletes day files past `[events] keep_days`. Run at boot; a new day prunes too. */
export const pruneWaitLog = (now = nowMs()): void => log.prune(now)

export const _resetWaitLogForTesting = (): void => log.resetForTesting()
