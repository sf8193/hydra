// The daemon's progress log: one JSON line per progress change in `<state dir>/progress/YYYY-MM-DD.jsonl` (dir 0700, file 0600).
// Shares day-file writing, `[events] keep_days` retention and swallow-on-error semantics with `infra/events.ts` via `infra/day-log.ts`.

import { nowMs } from '../shared/clock.js'
import { progressEntryLine, type ProgressChange, type ProgressSessionMeta } from '../shared/progress-log.js'
import { createDayLog } from './day-log.js'

const log = createDayLog({
  subdir: 'progress',
  label: 'progress log',
  notRecorded: 'progress changes are not being recorded',
  dirMode: 0o700,
  fileMode: 0o600,
})

/** Deletes progress-log day files older than `[events] keep_days`; non-day files stay. Run at boot and when the UTC day turns. */
export const pruneProgressLog = (now = nowMs()): void => log.prune(now)

/** Serializes and appends changes for one progress update or operator answer. Never throws. */
export const recordProgressChanges = (meta: ProgressSessionMeta, changes: readonly ProgressChange[], now = nowMs()): void => {
  if (!changes.length) return
  log.append(changes.map(c => progressEntryLine(meta, c, now)), now)
}

export const _resetProgressLogForTesting = (): void => log.resetForTesting()
