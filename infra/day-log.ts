// Shared append-only UTC day-file writer and retention pruner under `<state dir>/<subdir>/YYYY-MM-DD.jsonl`.
// Both `infra/events.ts` and `infra/progress-log.ts` use this one writer so retention (`[events] keep_days`),
// `STATE_WRITABLE` guards, UTC day rollover and swallow-on-error semantics never drift.

import { appendFileSync, chmodSync, mkdirSync, readdirSync, rmSync } from 'fs'
import { join } from 'path'
import { STATE_DIR, STATE_WRITABLE } from './config.js'
import { currentHydraConfig, hydraConfigLoadedOk } from './hydra-config.js'
import { DAY_MS, dayFileIn, dayOf, dayOfFile, KEEP_DAYS_DEFAULT } from '../shared/day-files.js'
import { nowMs } from '../shared/clock.js'

export type DayLogOptions = {
  /** Subdirectory under STATE_DIR (e.g. 'events', 'progress'). */
  subdir: string
  /** Name in the single stderr warning on failure (e.g. 'event stream', 'progress log'). */
  label: string
  /** Second half of the single stderr warning (e.g. 'events are not being recorded'). */
  notRecorded: string
  /** Optional directory mode enforced on create and via chmod (e.g. 0o700). */
  dirMode?: number
  /** Optional file mode enforced on create and via chmod (e.g. 0o600). */
  fileMode?: number
}

export type DayLog = {
  append: (lines: readonly string[], now?: number) => void
  prune: (now?: number) => void
  resetForTesting: () => void
}

const keepDays = (): number => currentHydraConfig().events?.keepDays ?? KEEP_DAYS_DEFAULT

export function createDayLog(opts: DayLogOptions): DayLog {
  let lastDay: string | undefined
  let warned = false
  const dir = () => join(STATE_DIR, opts.subdir)

  function failed(err: unknown): void {
    if (warned) return
    warned = true
    process.stderr.write(`daemon: ${opts.label}: ${err instanceof Error ? err.message : String(err)}; ${opts.notRecorded} (said once)\n`)
  }

  /** Deletes day files older than `[events] keep_days`; non-day files are left alone. Run at boot and when the UTC day turns. */
  function prune(now = nowMs()): void {
    // While hydra.toml has not loaded, `keep_days` is unknown, and a delete cannot be undone: wait for the next sweep.
    if (!STATE_WRITABLE || !hydraConfigLoadedOk()) return
    try {
      const oldest = dayOf(now - keepDays() * DAY_MS)
      const root = dir()
      for (const name of readdirSync(root)) {
        const day = dayOfFile(name)
        if (day !== undefined && day < oldest) rmSync(join(root, name), { force: true })
      }
    } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') failed(err) }
  }

  /** Appends one or more JSON lines. Never throws. */
  function append(lines: readonly string[], now = nowMs()): void {
    if (!STATE_WRITABLE || !lines.length) return
    try {
      const root = dir()
      mkdirSync(root, { recursive: true, ...(opts.dirMode !== undefined ? { mode: opts.dirMode } : {}) })
      if (opts.dirMode !== undefined) chmodSync(root, opts.dirMode)
      const file = dayFileIn(root, now)
      appendFileSync(file, lines.join('\n') + '\n', opts.fileMode !== undefined ? { mode: opts.fileMode } : undefined)
      if (opts.fileMode !== undefined) chmodSync(file, opts.fileMode)
      const day = dayOf(now)
      // Only a later day sweeps: a clock stepped back writes into an old day's file and must not delete it from under itself.
      if (lastDay === undefined || day > lastDay) { lastDay = day; prune(now) }
    } catch (err) { failed(err) }
  }

  return { append, prune, resetForTesting: () => { lastDay = undefined; warned = false } }
}
