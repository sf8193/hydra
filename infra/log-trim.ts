// In-place front-trimming for unbounded spawn/debug logs and the daemon log.
// No infra/config.ts import so both sessions/observability.ts and cli/host-connect.ts share one owner.

import { closeSync, openSync, readdirSync, readSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'

export const SPAWN_LOG_MAX_BYTES = 5 * 1024 * 1024
export const SPAWN_LOG_KEEP_BYTES = 2 * 1024 * 1024
export const CRASH_LOG_TAIL_LINES = 30
export const STDERR_LOG_TAIL_LINES = 5
export const DEBUG_LOG_TAIL_LINES = 10

/**
 * Truncate an over-cap file in place, keeping the last `keepBytes` starting on a clean line boundary.
 * Uses O_TRUNC so writers holding an O_APPEND fd (tmux `pipe-pane`) keep writing to the same inode.
 */
export function frontTrim(path: string, maxBytes: number, keepBytes: number, label: string): void {
  let size: number
  try { size = statSync(path).size } catch { return }
  if (size <= maxBytes) return
  try {
    const fd = openSync(path, 'r')
    let kept: Buffer
    try {
      const buf = Buffer.alloc(keepBytes)
      const read = readSync(fd, buf, 0, keepBytes, size - keepBytes)
      const sub = buf.subarray(0, read)
      const nl = sub.indexOf(0x0a)
      kept = nl >= 0 ? sub.subarray(nl + 1) : sub
    } finally {
      closeSync(fd)
    }
    writeFileSync(path, kept)
    process.stderr.write(`daemon: ${label} front-trimmed ${path} (${Math.round(size / 1048576)}MB -> kept ${Math.round(keepBytes / 1048576)}MB tail)\n`)
  } catch (err) {
    process.stderr.write(`daemon: ${label} trim failed ${path}: ${err}\n`)
  }
}

export function trimSpawnLog(path: string): void {
  frontTrim(path, SPAWN_LOG_MAX_BYTES, SPAWN_LOG_KEEP_BYTES, 'spawn-log')
}

/** Trim every over-cap log file inside a host's `<stateDir>/spawn-logs/` directory (best-effort). */
export function trimSpawnLogsInDir(dir: string): void {
  let names: string[]
  try { names = readdirSync(dir) } catch { return }
  for (const name of names) {
    if (!name.endsWith('.log')) continue
    trimSpawnLog(join(dir, name))
  }
}
