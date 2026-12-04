// The watchdog's crash-loop alert. Every daemon restart it makes is recorded in the state dir;
// when RESTART_ALERT_COUNT of them land within RESTART_ALERT_WINDOW_S, it leaves an alert for the
// operator in WATCHDOG_ALERT_FILE. The watchdog holds no chat connection, so the daemon posts it
// once its gateway is up (app/watchdog-alert.ts) — the next daemon of the loop, typically.
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { WATCHDOG_ALERT_FILE } from '../shared/constants.js'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import { freezeTold } from './watchdog-freeze.js'

export const RESTART_ALERT_COUNT = 3
export const RESTART_ALERT_WINDOW_S = 3600

export type Restart = { at: number; reason: string }
/** `frozenInRow`: how many restarts in a row started a daemon that never wrote a heartbeat (the last restart's included once the next tick finds it so). */
type Log = { restarts: Restart[]; alertedAt?: number; frozenInRow?: number }

/**
 * After this many restarts in a row into a daemon that never beat, the watchdog stops restarting every tick: a daemon that freezes
 * at boot freezes again (4 Dec: 19 restarts, 2 min apart, each frozen at the same step). Then it waits RESTART_BACKOFF_S[n - FROZEN_BACKOFF_AFTER]
 * (the last entry once past the end) since the last restart before the next.
 */
export const FROZEN_BACKOFF_AFTER = 3
/** Why the watchdog restarted the daemon: it was gone, it froze (alive, no heartbeat), or it spun (beating, CPU pinned). */
export type RestartKind = 'missing' | 'frozen' | 'spinning'
export const RESTART_BACKOFF_S = [480, 960, 1800] as const

const logPath = (stateDir: string) => join(stateDir, 'watchdog-restarts.json')

function readLog(stateDir: string): Log {
  try {
    if (!existsSync(logPath(stateDir))) return { restarts: [] }
    const log = JSON.parse(readFileSync(logPath(stateDir), 'utf8')) as Log
    return Array.isArray(log.restarts) ? log : { restarts: [] }
  } catch {
    return { restarts: [] }
  }
}

/** The alert text for a window of restarts, oldest first. */
export function formatRestartAlert(restarts: Restart[], logFile: string): string {
  const time = (at: number) => new Date(at * 1000).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false })
  return [
    `⚠️ The watchdog restarted the daemon ${restarts.length} times in the last hour:`,
    ...restarts.map(r => `• ${time(r.at)} — ${r.reason}`),
    `It keeps restarting it while this lasts. Details: \`${logFile}\`.`,
  ].join('\n')
}

/** Restarts in a row whose daemon never beat, as of now: the recorded count, plus the last restart when the heartbeat is still older than it. */
export function frozenInRow(stateDir: string, beatAt: number | null): number {
  const log = readLog(stateDir)
  const last = log.restarts.at(-1)
  if (!last) return 0
  return (beatAt === null || beatAt < last.at) ? (log.frozenInRow ?? 0) + 1 : 0
}

/** Whether a restart may be made now: always, until FROZEN_BACKOFF_AFTER restarts in a row froze; then once the back-off since the last restart has passed. */
export function restartDue(stateDir: string, now: number, beatAt: number | null): { due: true; frozen: number } | { due: false; frozen: number; waitS: number } {
  const frozen = frozenInRow(stateDir, beatAt)
  const last = readLog(stateDir).restarts.at(-1)
  if (frozen < FROZEN_BACKOFF_AFTER || !last) return { due: true, frozen }
  const backoff = RESTART_BACKOFF_S[Math.min(frozen - FROZEN_BACKOFF_AFTER, RESTART_BACKOFF_S.length - 1)]!
  return now - last.at >= backoff ? { due: true, frozen } : { due: false, frozen, waitS: backoff - (now - last.at) }
}

/**
 * Record a restart the watchdog just made. Returns the alert text when this restart brings the
 * last hour to RESTART_ALERT_COUNT and nothing in that hour was alerted yet (written to the alert
 * file as well); otherwise null. A loop that goes on is alerted again once its window no longer
 * holds the restart that was alerted, about once an hour.
 */
export function noteRestart(stateDir: string, now: number, reason: string, logFile: string, beatAt: number | null, kind: RestartKind): string | null {
  // A daemon that is gone died; it did not freeze. Its restart starts the count again, so a daemon that dies at boot is not backed off.
  const frozen = kind === 'missing' ? 0 : frozenInRow(stateDir, beatAt)
  const log = readLog(stateDir)
  const restarts = [...log.restarts.filter(r => now - r.at < RESTART_ALERT_WINDOW_S), { at: now, reason }]
  const alerted = log.alertedAt !== undefined && log.alertedAt >= restarts[0].at
  // The operator was told of the freeze episode this restart is part of (watchdog-freeze.ts noteFreeze), whatever this restart's
  // kind (a told freeze can go on as a daemon that dies or spins): they hear of the episode once, and once when it ends.
  const alert = restarts.length >= RESTART_ALERT_COUNT && !alerted && !freezeTold(stateDir) ? formatRestartAlert(restarts, logFile) : null
  const alertedAt = alert ? now : log.alertedAt
  const next: Log = { restarts, ...(alertedAt !== undefined && { alertedAt }), ...(frozen && { frozenInRow: frozen }) }
  try {
    atomicWriteFileSync(logPath(stateDir), JSON.stringify(next) + '\n')
    if (alert) atomicWriteFileSync(join(stateDir, WATCHDOG_ALERT_FILE), JSON.stringify({ text: alert, at: now }) + '\n')
  } catch (err) {
    process.stderr.write(`watchdog: could not record the restart: ${err}\n`)
  }
  return alert
}
