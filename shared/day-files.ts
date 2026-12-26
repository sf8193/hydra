// Shared UTC day-file naming and retention constants for append-only JSONL logs (`events/`, `progress/`).
// Pure (Tier 0): file I/O lives in infra/day-log.ts (writer/pruner) and infra/day-reads.ts (reader).

import { join } from 'path'

export const DAY_MS = 86_400_000
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/

/** Days a day file is kept when `[events] keep_days` is absent. */
export const KEEP_DAYS_DEFAULT = 30
/** The most days `keep_days` may name: ten years, so the cutoff is always a date. */
export const KEEP_DAYS_MAX = 3650

export const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10)
export const dayFileIn = (dir: string, ms: number): string => join(dir, `${dayOf(ms)}.jsonl`)
/** The day a file name stands for, or undefined for a file that is not a day file. */
export const dayOfFile = (name: string): string | undefined => DAY_FILE.exec(name)?.[1]
