// The daemon's tmux. Every sync tmux call goes through tmuxSync: bounded, killed with SIGKILL, and after a
// timeout held off for a while, since a sync call blocks the daemon's one event loop and a hung tmux server
// would otherwise hold it for good. A tmux that doesn't answer reads as "not responding", never as dead:
// what the daemon does on "dead" (mark it, recover over it, report it stopped) can't be taken back.
// The async window-activity reads live here too, outside the hold by design: they never block the loop.

import { execFileSync, execFile } from 'child_process'
import { tmuxNewSession } from './tmux-session.js'
import type { SessionLiveness } from '../shared/host-protocol.js'

/** How long a sync tmux call on the daemon's loop may take before it is killed. */
export const TMUX_TIMEOUT_MS = 2_000
/** After a sync tmux call times out, tmux is not asked to read anything for this long: the hold. */
export const TMUX_HOLD_MS = 30_000

/** A sync tmux call was killed at its timeout, or not made because of the hold. */
export const tmuxTimedOut = (err: unknown): boolean => (err as { code?: string }).code === 'ETIMEDOUT'

// Calls that act. They still try during the hold, since not acting would be its own answer; every other
// call, a new one included, fails at once as timed out.
const TMUX_ACTS = new Set(['kill-session', 'pipe-pane', 'send-keys', 'new-window'])

// The hold: the server timed out, so one hung server costs one timeout, not one per session per tick.
// `heldUntil` stays set past its end until tmux next answers, so that answer can be logged.
let heldUntil = 0
// The hang: when tmux began not answering (until it answers) and how many reads timed out since (one per hold at most), and the
// answer that ended the last hang of two or more: a session with no bridge is not blamed for the time before it. One timeout is
// a blip and moves nothing; a later blip never undoes an earlier long hang.
const hang: { since: number | undefined; timeouts: number; graceFrom: number } = { since: undefined, timeouts: 0, graceFrom: 0 }

// The test seam: what runs tmux, the clock the hold reads, and the default read timeout. With no argument, the real ones again.
let tmuxExec: typeof execFileSync = execFileSync
let tmuxNow: () => number = Date.now
let tmuxTimeoutMs: number = TMUX_TIMEOUT_MS
export function _setTmuxForTesting(seam: { exec?: typeof execFileSync; now?: () => number; timeoutMs?: number } = {}): void {
  tmuxExec = seam.exec ?? execFileSync
  tmuxNow = seam.now ?? Date.now
  tmuxTimeoutMs = seam.timeoutMs ?? TMUX_TIMEOUT_MS
  heldUntil = 0
  hang.since = undefined
  hang.timeouts = 0
  hang.graceFrom = 0
  freezeFound = undefined
}

/**
 * When tmux began not answering, or undefined while it answers, after one ask of tmux once the hold is over and nothing has asked
 * since (one call per hold at most): an answer ends the hang, a timeout renews it. Blocks for up to the read timeout. A hang is claimed only for a tmux seen not answering.
 */
export function tmuxProbeHang(): number | undefined {
  if (hang.since !== undefined) tmuxServerState()   // the hold refuses the ask until it ends
  return hang.since
}
/** When tmux last answered after a hang of at least two timed-out reads, or 0 if it never did in this run. */
export const tmuxGraceFrom = (): number => hang.graceFrom

/**
 * The daemon's one way to run tmux synchronously: killed with SIGKILL at `timeout` (TMUX_TIMEOUT_MS unless
 * a call names a reason for another), since a hung tmux server must not hold the daemon's loop. A timeout
 * within TMUX_TIMEOUT_MS starts the hold; a call given longer (send-keys) was allowed to be slow, so its
 * timeout says less about the server. Returns stdout; throws as execFileSync does, and a timeout (or a read refused by the
 * hold) as `code: 'ETIMEDOUT'`, see tmuxTimedOut. `ignoreHold`: the server has just answered another call.
 */
export function tmuxSync(args: string[], opts: { timeout?: number; ignoreHold?: boolean } = {}): string {
  const { timeout = tmuxTimeoutMs } = opts
  refuseIfHeld(args, opts.ignoreHold)
  try {
    const out = String(tmuxExec('tmux', args, { encoding: 'utf8', stdio: 'pipe', timeout, killSignal: 'SIGKILL' }))
    answered()
    return out
  } catch (err) {
    noteFailure(args, err, timeout, timeout <= tmuxTimeoutMs)
    throw err
  }
}

/** A read during the hold is not made: it fails at once as timed out. Calls that act still try. */
function refuseIfHeld(args: string[], ignoreHold?: boolean): void {
  if (!TMUX_ACTS.has(args[0]!) && !ignoreHold && tmuxNow() < heldUntil) {
    throw Object.assign(new Error(`tmux ${args[0]}: not asked, tmux timed out within the last ${TMUX_HOLD_MS / 1000}s`), { code: 'ETIMEDOUT' })
  }
}

/** What a failed call says of the server: an exit status is an answer; a timeout, when `startsHold`, starts the hold so one hung server costs one timeout, not one per caller. */
function noteFailure(args: string[], err: unknown, timeout: number, startsHold: boolean): void {
  if (exitedWithStatus(err)) answered()   // an exit status is still an answer: the server is there
  if (!tmuxTimedOut(err) || !startsHold) return
  // A timeout inside the hold (a kill, a spawn's read) is the same stall, not another look at it.
  if (tmuxNow() >= heldUntil) {
    process.stderr.write(`daemon: tmux ${args[0]} timed out at ${timeout}ms; tmux reads not asked for ${TMUX_HOLD_MS / 1000}s (a session with no bridge reads as unreachable)\n`)
    hang.timeouts++
  }
  hang.since ??= tmuxNow()
  heldUntil = tmuxNow() + TMUX_HOLD_MS
}

function answered(): void {
  if (!heldUntil) return
  heldUntil = 0
  if (hang.timeouts >= 2) hang.graceFrom = tmuxNow()
  hang.since = undefined
  hang.timeouts = 0
  process.stderr.write('daemon: tmux is answering again\n')
}

// Only tmux exiting with a status is an answer. A timeout, the hold, or a tmux that never ran or was killed
// (ENOENT, EAGAIN, a signal) says nothing about the session or the server.
const exitedWithStatus = (err: unknown): boolean => typeof (err as { status?: unknown }).status === 'number'

// A session named exactly this: a bare `-t name` also matches a session whose name only starts with it.
// display-message needs the trailing colon; `-t =name` there prints nothing, even for no such session.
const exactSession = (name: string) => `=${name}`
const exactSessionPane = (name: string) => `=${name}:`

/** A session as tmux reports it: `dead` only when tmux answered that it isn't there (see tmuxSync's `ignoreHold`). */
export function tmuxSessionState(name: string, opts: { ignoreHold?: boolean } = {}): 'alive' | 'dead' | 'not responding' {
  try {
    tmuxSync(['has-session', '-t', exactSession(name)], opts)
    return 'alive'
  } catch (err) {
    return exitedWithStatus(err) ? 'dead' : 'not responding'
  }
}

/** A session's liveness as tmux reports it: a tmux that does not answer is 'unreachable', not 'dead'. */
export function tmuxLiveness(name: string, opts: { ignoreHold?: boolean } = {}): SessionLiveness {
  const state = tmuxSessionState(name, opts)
  return state === 'not responding' ? 'unreachable' : state
}

/**
 * A new tmux session, for the daemon, and its state just after: tmuxNewSession, then a has-session asked past
 * the hold (the server has just answered). new-session's bound (NEW_SESSION_TIMEOUT_MS unless `opts` names one)
 * may kill it after the server made the session, so on a timeout the session counts as created only if tmux
 * made it since this call began: during a hold the name check misses tmux's own names, and a session left
 * under the name is not ours. Anything else is killed, best effort, so no pane outlives its failed spawn, and
 * the timeout is thrown.
 */
export function tmuxCreateSession(name: string, args: string[], opts?: Parameters<typeof tmuxNewSession>[1]): 'alive' | 'dead' | 'not responding' {
  const since = Math.floor(tmuxNow() / 1000)
  try {
    tmuxNewSession(['-d', '-s', name, ...args], opts, tmuxExec)
  } catch (err) {
    if (!tmuxTimedOut(err)) throw err
    if (createdSince(name, since)) return 'alive'
    try { tmuxSync(['kill-session', '-t', exactSession(name)]) } catch {}
    throw err
  }
  return tmuxSessionState(name, { ignoreHold: true })
}

/** tmux made a session of exactly this name at `epochSec` or later. False if tmux can't say. */
function createdSince(name: string, epochSec: number): boolean {
  try {
    return Number(tmuxSync(['display-message', '-p', '-t', exactSessionPane(name), '#{session_created}'], { ignoreHold: true }).trim()) >= epochSec
  } catch { return false }
}

/** The tmux server as `hydra health` reports it. */
export function tmuxServerState(): 'running' | 'not running' | 'not responding' {
  try {
    tmuxSync(['list-sessions'])
    return 'running'
  } catch (err) {
    return exitedWithStatus(err) ? 'not running' : 'not responding'
  }
}

// Looked up once, found or not, with no spawn: a freeze installed later is seen after a daemon restart.
let freezeFound: boolean | undefined
/** Whether `freeze` (the pane-to-PNG renderer paneScreenshot needs) is on PATH. */
export function hasFreeze(): boolean {
  return freezeFound ??= Bun.which('freeze') !== null
}

/**
 * A pane's colored text (a host's `screen` with `ansi`) as a PNG at `outPath`, rendered by `freeze` (which must be
 * installed). Throws if it fails. `freeze` keeps its own 10 s: it renders, it does not wait on tmux.
 */
export function renderPaneScreenshot(ansi: string, outPath: string): void {
  execFileSync('freeze', ['-o', outPath, '--language', 'bash'], { input: ansi, stdio: 'pipe', timeout: 10_000, killSignal: 'SIGKILL' })
}

const windowActivityArgs = (target: string) => ['display-message', '-t', target, '-p', '#{window_activity}']

/** tmux window_activity (epoch seconds) of a target; 0 if unparsable. Throws if tmux fails. */
export function tmuxWindowActivity(target: string): number {
  return parseInt(tmuxSync(windowActivityArgs(target)).trim()) || 0
}

// window_activity epoch (seconds) of a tmux target, or null when tmux could not answer (error,
// timeout, unparsable). Callers decide what "unknown" means.
function windowActivitySync(name: string): number | null {
  try {
    const epoch = parseInt(tmuxSync(windowActivityArgs(name)).trim(), 10)
    return isNaN(epoch) ? null : epoch
  } catch { return null }
}

/**
 * The async twin of tmuxSync for reads, under the same hold: refused during it, and a timeout starts it (whatever the
 * timeout, since a read that takes this long says the server is hung). `underHold` false: the window-activity reads, outside the hold by design. SIGKILLed at `timeoutMs`; never blocks the loop.
 * Rejects as execFile does, a timeout as `code: 'ETIMEDOUT'`.
 */
export async function tmuxAsync(args: string[], timeoutMs: number, underHold = true): Promise<string> {
  if (underHold) refuseIfHeld(args)
  try {
    const out = tmuxExec !== execFileSync
      ? String(tmuxExec('tmux', args, { encoding: 'utf8', stdio: 'pipe', timeout: timeoutMs, killSignal: 'SIGKILL' }))
      // SIGKILL: a child that ignored the default SIGTERM would leave this pending past its timeout.
      : (await new Promise<{ stdout: string }>((resolve, reject) => {
          execFile('tmux', args, { encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL' }, (err, stdout) => err ? reject(err) : resolve({ stdout }))
        })).stdout
    if (underHold) answered()
    return out
  } catch (err) {
    // execFile reports what execFileSync does, differently: a kill as `killed`, an exit status as a numeric `code`.
    const { killed, code } = err as { killed?: boolean; code?: unknown }
    const failure = killed === true ? Object.assign(err as Error, { code: 'ETIMEDOUT' }) : typeof code === 'number' ? Object.assign(err as Error, { status: code }) : err
    if (underHold) noteFailure(args, failure, timeoutMs, true)
    throw failure
  }
}

// async: outside the hold, never blocks the loop.
async function windowActivity(name: string): Promise<number | null> {
  try {
    const epoch = parseInt((await tmuxAsync(windowActivityArgs(name), TMUX_TIMEOUT_MS, false)).trim(), 10)
    return isNaN(epoch) ? null : epoch
  } catch { return null }
}

const ageS = (epoch: number) => Date.now() / 1000 - epoch

/** Active within the last `thresholdSeconds`; a failed lookup reads as not active. */
export function isTmuxRecentlyActiveSync(name: string, thresholdSeconds = 60): boolean {
  const epoch = windowActivitySync(name)
  return epoch !== null && ageS(epoch) < thresholdSeconds
}

export async function isTmuxRecentlyActive(name: string, thresholdSeconds = 60): Promise<boolean> {
  const epoch = await windowActivity(name)
  return epoch !== null && ageS(epoch) < thresholdSeconds
}

/** Silent for MORE than `seconds`: true only when tmux answered. A failed lookup is unknown, not silence. */
export function tmuxSilentLongerThanSync(name: string, seconds: number): boolean {
  const epoch = windowActivitySync(name)
  return epoch !== null && ageS(epoch) > seconds
}

export async function tmuxSilentLongerThan(name: string, seconds: number): Promise<boolean> {
  const epoch = await windowActivity(name)
  return epoch !== null && ageS(epoch) > seconds
}
