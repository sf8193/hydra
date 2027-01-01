// Containment-checked death and bridge-exit diagnostics reader for `LocalHost.pull({ kind: 'diagnostics' })`.
// No infra/config.ts import so remote `hydra host connect` runs without Discord/Slack tokens.

import { existsSync, lstatSync, realpathSync, unlinkSync } from 'fs'
import { basename, dirname, join, resolve } from 'path'
import { bridgeLifeDir, bridgeLifePath } from '../../shared/bridge-life.js'
import type { DiagnosticsAnswer, DiagnosticsRequest } from '../../shared/host-protocol.js'
import { pidAlive, readBridgeLife } from '../bridge-life-file.js'
import { CRASH_LOG_TAIL_LINES, DEBUG_LOG_TAIL_LINES, STDERR_LOG_TAIL_LINES } from '../log-trim.js'
import { isUnder } from '../path-containment.js'
import { readTail } from '../usage.js'

const MAX_TAIL_READ_BYTES = 64 * 1024

/**
 * Resolves `p` by canonicalizing its nearest existing ancestor (handles macOS `/var` -> `/private/var`
 * for legitimately missing files like `exit-*.log`). Returns `null` for dangling symlinks (fail closed).
 */
function resolveForContainment(p: string): string | null {
  let cur = resolve(p)
  const tail: string[] = []
  while (true) {
    try {
      return join(realpathSync(cur), ...tail.reverse())
    } catch (err) {
      // Dangling symlink: refuse instead of treating as a missing plain file.
      try { if (lstatSync(cur).isSymbolicLink()) return null } catch {}
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null
      const parent = dirname(cur)
      if (parent === cur) return resolve(p)
      tail.push(basename(cur))
      cur = parent
    }
  }
}

/** `candidate` resolved, when it is strictly inside `root` (the root itself is refused). */
function resolveContained(candidate: string, root: string): string | null {
  if (candidate.split(/[\\/]/).includes('..')) return null
  const realRoot = resolveForContainment(root)
  const realCandidate = resolveForContainment(candidate)
  return realRoot !== null && realCandidate !== null && realCandidate !== realRoot && isUnder(realCandidate, realRoot) ? realCandidate : null
}

function readLastLines(path: string, maxLines: number): string[] {
  const raw = readTail(path, MAX_TAIL_READ_BYTES)
  if (raw === null) return []
  const lines = raw.split('\n')
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines.slice(-maxLines)
}

function readExitLines(path: string): string[] | undefined {
  const raw = readTail(path, 8 * 1024)
  if (raw === null) return undefined
  const lines = raw.trim().split('\n').filter(Boolean)
  return lines.length > 0 ? lines : undefined
}

/**
 * Reads bounded crash/exit diagnostics strictly inside `<stateDir>/spawn-logs/` (fail closed on
 * any path outside that root after realpath resolution). Read-only and idempotent by default; only
 * unlinks a dead bridge-life record when `req.unlinkDeadBridgeLife === true` (`reportBridgeExit`) and this process may write
 * the host's state (`writable`).
 */
export function pullDiagnostics(
  req: DiagnosticsRequest,
  stateDir: string,
  bridgeEndpoint: string | undefined,
  writable: boolean,
): DiagnosticsAnswer {
  const logsRoot = join(stateDir, 'spawn-logs')
  const resolveLog = (label: string, p: string | undefined): { path?: string; error?: string } => {
    if (p === undefined) return {}
    const resolved = resolveContained(p, logsRoot)
    return resolved !== null ? { path: resolved } : { error: `${label} is outside ${logsRoot}` }
  }
  const spawn = resolveLog('spawnLogPath', req.spawnLogPath)
  const exit = resolveLog('exitFilePath', req.exitFilePath)
  const stderrLog = resolveLog('stderrLogPath', req.stderrLogPath)
  const debugLog = resolveLog('debugLogPath', req.debugLogPath)
  const bad = spawn.error ?? exit.error ?? stderrLog.error ?? debugLog.error
  if (bad) return { ok: false, reason: bad }
  if (req.pid !== undefined && (!Number.isSafeInteger(req.pid) || req.pid <= 0)) {
    return { ok: false, reason: 'pid must be a positive integer' }
  }

  const tail = spawn.path ? readLastLines(spawn.path, CRASH_LOG_TAIL_LINES) : []
  const exitFileExists = exit.path !== undefined ? existsSync(exit.path) : undefined
  const exitFileLines = exit.path ? readExitLines(exit.path) : undefined
  const stderr = stderrLog.path ? readLastLines(stderrLog.path, STDERR_LOG_TAIL_LINES) : []
  const debug = debugLog.path ? readLastLines(debugLog.path, DEBUG_LOG_TAIL_LINES) : []

  let bridgeLife: ReturnType<typeof readBridgeLife> | undefined
  let alive: boolean | undefined
  let lifePath: string | undefined
  if (req.pid !== undefined) {
    const lifeRoot = bridgeEndpoint ? dirname(bridgeEndpoint) : stateDir
    const rawLifePath = bridgeLifePath(lifeRoot, req.sessionId, req.pid)
    const lifeDir = bridgeLifeDir(lifeRoot)
    const resolvedLife = resolveContained(rawLifePath, lifeDir)
    if (resolvedLife === null) {
      return { ok: false, reason: `bridge-life path is outside ${lifeDir}` }
    }
    lifePath = rawLifePath
    bridgeLife = readBridgeLife(resolvedLife)
    alive = pidAlive(req.pid)
    if (!alive && writable && req.unlinkDeadBridgeLife === true) {
      try { unlinkSync(resolvedLife) } catch {}
    }
  }

  return {
    ok: true,
    tail,
    ...(exitFileExists !== undefined && { exitFileExists }),
    ...(exitFileLines !== undefined && { exitFileLines }),
    ...(stderr.length > 0 && { stderrTail: stderr }),
    ...(debug.length > 0 && { debugTail: debug }),
    ...(bridgeLife !== undefined && { bridgeLife }),
    ...(alive !== undefined && { pidAlive: alive }),
    ...(lifePath !== undefined && { bridgeLifePath: lifePath }),
  }
}
