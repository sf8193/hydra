// `hydra progress-log [--since <dur|ISO>] [--session <name>] [--key <key>] [--holder <who>] [--limit <n>] [--json]`:
// reads the progress log (`<state dir>/progress/YYYY-MM-DD.jsonl`, mode 0600) directly so it works with the daemon down.
// Refuses restricted and write-confined sessions (fails closed in addition to sandbox `denyRead` on the state dir).

import { resolveConfig } from './helpers.js'
import { readDayFiles } from '../infra/day-reads.js'
import { formatProgressTable, matchesProgress, parseProgressEntry, parseSince, progressLogDir, type ProgressEntry, type ProgressLogQuery } from '../shared/progress-log.js'
import { nowMs } from '../shared/clock.js'

export const PROGRESS_LOG_USAGE = 'hydra [--state-dir <dir>] progress-log [--since <dur|ISO, e.g. 90m, 12h, 7d, 2026-12-25T18:00:00Z>] [--session <name>] [--key <key>] [--holder <who>] [--limit <n>] [--json]'

/** Progress changes matching `q`, oldest first; `q.limit` keeps the newest N, still oldest first. */
export const readProgressLog = (stateDir: string, q: ProgressLogQuery): ProgressEntry[] =>
  readDayFiles(progressLogDir(stateDir), q.sinceMs, parseProgressEntry, e => matchesProgress(e, q), q.limit)

export function progressLogCommand(args: string[], stateDirOpt: string | undefined, json: boolean, env: NodeJS.ProcessEnv = process.env): number {
  if (env.HYDRA_RESTRICTED === '1' || env.HYDRA_WRITE_CONFINED === '1') {
    console.error('error: restricted and write-confined sessions cannot read the progress log')
    return 1
  }
  const q: ProgressLogQuery = {}
  const now = nowMs()
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    const v = args[i + 1]
    if (a === '--since' && v) {
      const ms = parseSince(v, now)
      if (ms === null) { console.error(`error: --since ${v}: use a duration (90m, 12h, 7d) or an ISO 8601 date-time (2026-12-25T18:00:00Z)`); return 1 }
      q.sinceMs = ms; i++
    }
    else if (a === '--session' && v) { q.session = v; i++ }
    else if (a === '--key' && v) { q.key = v; i++ }
    else if (a === '--holder' && v) { q.holder = v; i++ }
    else if (a === '--limit' && v !== undefined) {
      if (!/^[1-9][0-9]*$/.test(v)) { console.error(`error: --limit ${v}: use a positive whole number`); return 1 }
      q.limit = Number(v); i++
    }
    else { console.error(`error: ${a}${a.startsWith('--') && !v ? ' needs a value' : ' is not an option'}\nusage: ${PROGRESS_LOG_USAGE}`); return 1 }
  }
  const entries = readProgressLog(stateDirOpt ?? resolveConfig().stateDir, q)
  if (json) { for (const e of entries) console.log(JSON.stringify(e)); return 0 }
  if (!entries.length) { console.log('no progress changes'); return 0 }
  for (const line of formatProgressTable(entries)) console.log(line)
  return 0
}
