// Shared day-file JSONL reader: `hydra events`, `hydra progress-log` and the web Decisions tab.
// Reads `<dir>/YYYY-MM-DD.jsonl` directly with no daemon imports so CLI commands work with the daemon down.

import { existsSync, readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { dayOf, dayOfFile } from '../shared/day-files.js'

/** Reads records matching `match` across day files >= `sinceMs`, oldest first; `limit` keeps the newest N, still oldest first. */
export function readDayFiles<T>(
  dir: string,
  sinceMs: number | undefined,
  parse: (line: string) => T | undefined,
  match: (entry: T) => boolean,
  limit: number | undefined,
): T[] {
  if (!existsSync(dir)) return []
  const from = sinceMs === undefined ? '' : dayOf(sinceMs)
  const all = readdirSync(dir)
    .flatMap(f => ({ f, day: dayOfFile(f) }))
    .filter(x => x.day !== undefined && x.day >= from)
    .sort((a, b) => a.day! < b.day! ? -1 : 1)
    .flatMap(x => readFileSync(join(dir, x.f), 'utf8').split('\n').flatMap(l => parse(l) ?? []).filter(match))
  return limit === undefined ? all : all.slice(-limit)
}
