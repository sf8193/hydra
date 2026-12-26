// The watchdog's tick, as decisions: why the daemon is restarted, and what is done before a restart of a frozen or spinning daemon
// (its record taken, the operator told once, the restart held back once restarts keep freezing). cli/lifecycle.ts acts on them.
import { execFileSync, spawnSync } from 'child_process'
import { existsSync, readFileSync, statSync, unlinkSync } from 'fs'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import { basename, join } from 'path'
import { tmuxPanePid } from './helpers.js'
import { BOOT_STEP_FILE, SPIN_CPU_PERCENT } from '../shared/constants.js'
import { FROZEN_BACKOFF_AFTER, RESTART_BACKOFF_S, restartDue, type RestartKind } from './watchdog-restarts.js'
import { captureFreeze, freezeAlertText, noteBeating, noteFreeze, readBootStep, recoveredText, type Probes } from './watchdog-freeze.js'
import { gatewaySetupOf } from '../gateways/setup.js'

export type DaemonProbe = {
  tmuxExists(): boolean
  /** Seconds since the heartbeat file was written; null when there is none. */
  heartbeatAgeS(): number | null
  tmuxAgeS(): number | null
  networkUp(): boolean
  /** Samples the daemon's CPU (and keeps the sample): the reading when it is spinning, else null. */
  cpu(): { pct: number; samples: number } | null
}

/** What the tick found: the kind, and its cause in words without the action, which reasonLine adds for the log. */
export type RestartReason = { kind: RestartKind; cause: string }
/** The watchdog log's line for a restart: the cause, then what the watchdog does about it. */
export const reasonLine = (r: RestartReason): string => `${r.cause}, ${r.kind === 'missing' ? 'starting' : 'restarting daemon'}`

/**
 * What the watchdog makes of the daemon this tick: a restart and why; `held`, the restart it would make but for the platform's
 * API not answering (runTick bounds the hold); `beating` (its heartbeat is fresh); or null (neither: it is still booting).
 */
export type Verdict = RestartReason | { kind: 'held'; restart: RestartReason } | { kind: 'beating' } | null

/**
 * The tick's verdict on the daemon. Checks run in order and stop at the first restart, so the CPU sample is taken only when
 * nothing earlier restarted the daemon (a new daemon would be measured as a fresh baseline anyway).
 */
export function tickVerdict(p: DaemonProbe, staleSeconds: number): Verdict {
  if (!p.tmuxExists()) return { kind: 'missing', cause: 'Daemon tmux session missing' }
  const age = p.tmuxAgeS()
  const beat = p.heartbeatAgeS()
  // A heartbeat older than the daemon's tmux session is the daemon's before it: this one has not beaten yet (it does once its
  // gateway connects), so it gets the same grace as one that never has.
  const heartbeat = beat !== null && age !== null && beat > age ? null : beat
  const stopped: RestartReason | undefined = heartbeat === null
    ? (age !== null && age > staleSeconds ? { kind: 'frozen', cause: `No heartbeat after ${age}s` } : undefined)
    : (heartbeat > staleSeconds ? { kind: 'frozen', cause: `Heartbeat stale (${heartbeat}s > ${staleSeconds}s)` } : undefined)
  let online: boolean | undefined
  const up = () => online ??= p.networkUp()
  if (stopped && up()) return stopped
  const pinned = p.cpu()
  if (pinned && up()) return { kind: 'spinning', cause: `Daemon CPU pinned (${pinned.pct}% >= ${SPIN_CPU_PERCENT}% for ${pinned.samples} ticks)` }
  // Not beating while the platform's API does not answer: a daemon that cannot connect cannot beat, so a restart may not help.
  if (stopped) return { kind: 'held', restart: stopped }
  return heartbeat !== null && heartbeat <= staleSeconds ? { kind: 'beating' } : null
}

/**
 * curl's exit codes for a request that reached no server: the host did not resolve (6), the connection failed (7), or it timed
 * out (28). Only these count as the network being down. Any HTTP answer is up, an error status included (a 429 or a 5xx: the
 * API answered), and so is any other failure of the check itself (TLS, a proxy): it is not evidence of an outage.
 */
const NO_CONNECTION = new Set([6, 7, 28])

/** Whether `url` can be reached: false only for a connection failure (NO_CONNECTION). */
export function reachable(url: string, timeoutS = 5): boolean {
  const r = spawnSync('curl', ['-sS', '-o', '/dev/null', '--max-time', String(timeoutS), url], { stdio: 'pipe', timeout: (timeoutS + 5) * 1000, killSignal: 'SIGKILL', env: process.env as Record<string, string> })
  return !NO_CONNECTION.has(r.status ?? 0)
}

/** The platform's API answers, where it has one. While it doesn't, a stale heartbeat or a busy reconnecting daemon is the network's doing, and a restart may not help. */
export const networkUp = (platform: string): boolean => {
  const url = gatewaySetupOf(platform).healthUrl
  return url === undefined || reachable(url)
}

const HOLD_FILE = 'network-hold.json'
/**
 * The longest the watchdog leaves a daemon that is not beating alone because the API does not answer: the longest back-off.
 * The network check can be wrong (the watchdog's environment is not the daemon's), and a daemon frozen at boot would stay down
 * and unreported for as long as it is.
 */
export const NETWORK_HOLD_MAX_S = RESTART_BACKOFF_S.at(-1)!

/**
 * A held verdict: how long the hold has lasted, opening it (and logging it, once per hold) on its first tick. Returns the restart
 * once the hold has passed NETWORK_HOLD_MAX_S, with the hold in its cause; undefined while it holds.
 */
function pastHold(d: TickDeps, restart: RestartReason, nowS: number): RestartReason | undefined {
  let since: number | undefined
  try { since = (JSON.parse(readFileSync(join(d.stateDir, HOLD_FILE), 'utf8')) as { since: number }).since } catch {}
  if (since === undefined) {
    since = nowS
    try { atomicWriteFileSync(join(d.stateDir, HOLD_FILE), JSON.stringify({ since }) + '\n') } catch {}
    d.log(`${restart.cause}, but not restarting: the ${d.platform} API did not answer. Restarting anyway if it still has not in ${NETWORK_HOLD_MAX_S / 60} min`)
  }
  if (nowS - since < NETWORK_HOLD_MAX_S) return undefined
  return { ...restart, cause: `${restart.cause}; the ${d.platform} API has not answered for ${Math.round((nowS - since) / 60)} min` }
}

/** When the daemon last wrote its heartbeat, in epoch seconds; null when it never has. */
export const heartbeatAt = (stateDir: string): number | null => {
  const path = join(stateDir, 'daemon.alive')
  return existsSync(path) ? Math.floor(statSync(path).mtimeMs / 1000) : null
}

/** The daemon's pid as it recorded it; undefined when there is no such file, no number in it, or no such process. */
const daemonPid = (stateDir: string): number | undefined => {
  try {
    const pid = parseInt(readFileSync(join(stateDir, 'daemon.pid'), 'utf8').trim(), 10)
    if (!pid) return undefined
    process.kill(pid, 0)   // throws for a process that is gone (the daemon is the watchdog's own user's, so never refused)
    return pid
  } catch { return undefined }
}

/**
 * The daemon among the processes under its tmux pane (`ps -A -o pid=,ppid=,comm=` rows): the pane's own process or a descendant
 * whose command is bun. Undefined when there is none.
 */
export function daemonInPane(panePid: number, ps: string): number | undefined {
  const rows = ps.split('\n').map(l => l.trim().split(/\s+/)).filter(r => r.length >= 3).map(([pid, ppid, ...comm]) => ({ pid: Number(pid), ppid: Number(ppid), comm: comm.join(' ') }))
  const under = new Set([panePid])
  for (let grew = true; grew;) {
    grew = false
    for (const r of rows) if (under.has(r.ppid) && !under.has(r.pid)) { under.add(r.pid); grew = true }
  }
  return rows.find(r => under.has(r.pid) && basename(r.comm) === 'bun')?.pid
}

/** The daemon found from its tmux session, for one that froze before writing daemon.pid. */
export const paneDaemon = (tmuxName: string) => (): number | undefined => {
  const pane = tmuxPanePid(tmuxName)
  if (!pane) return undefined
  try { return daemonInPane(pane, execFileSync('ps', ['-A', '-o', 'pid=,ppid=,comm='], { stdio: 'pipe', timeout: 5_000, killSignal: 'SIGKILL', encoding: 'utf8' })) } catch { return undefined }
}

/** Largest output kept from one probe: lsof of a busy daemon runs long, and the record is for reading. */
const PROBE_MAX_BYTES = 256 * 1024

/** `sample` and `lsof`, each bounded in time and size. `sample` is macOS's; elsewhere the record says it is not there. */
export const systemProbes = (scratch: string): Probes => ({
  sample: (pid, seconds) => {
    if (process.platform !== 'darwin') return 'sample: not on this system (macOS only)'
    const out = join(scratch, `.sample-${pid}.txt`)
    try {
      // SIGKILL: a probe of a process stuck in the kernel may not answer SIGTERM, and a probe that never returns stops the watchdog.
      execFileSync('/usr/bin/sample', [String(pid), String(seconds), '-file', out], { stdio: 'pipe', timeout: (seconds + 20) * 1000, killSignal: 'SIGKILL' })
      return readFileSync(out, 'utf8').slice(0, PROBE_MAX_BYTES)
    } catch (err) { return `sample failed: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}` } finally { try { unlinkSync(out) } catch {} }
  },
  lsof: pid => {
    // -n -P: no host or port lookups, which hang while the network is what is wrong.
    try { return execFileSync('lsof', ['-n', '-P', '-p', String(pid)], { stdio: 'pipe', timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 8 * PROBE_MAX_BYTES }).toString().slice(0, PROBE_MAX_BYTES) } catch (err) {
      return `lsof failed: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`
    }
  },
})

export type TickDeps = {
  stateDir: string
  platform: string
  log: (line: string) => void
  /** Tells the operator through the platform's web API; returns why it could not, or undefined. */
  send: (text: string) => Promise<string | undefined>
  probes: Probes
  /** The daemon's pid found from its tmux session: for one that has not written daemon.pid (it froze first, or it is new). */
  paneDaemon: () => number | undefined
}

/**
 * Before the watchdog restarts the daemon. A restart is held back while restarts keep freezing (watchdog-restarts.ts restartDue).
 * Otherwise a frozen or spinning daemon's record is taken before it is killed, and a frozen one is told to the operator once per
 * episode. Returns whether to restart now.
 */
export async function beforeRestart(d: TickDeps, reason: RestartReason, beatAt: number | null, nowS: number): Promise<boolean> {
  if (reason.kind === 'missing') return true
  const due = restartDue(d.stateDir, nowS, beatAt)
  const frozen = due.frozen
  if (!due.due) { d.log(`not restarting: ${frozen} restarts in a row froze; next in ${due.waitS}s`); return false }
  const pid = daemonPid(d.stateDir) ?? d.paneDaemon()
  // Only this daemon's step: a step another one wrote (the last boot's `running`) would point at the wrong place.
  const recorded = readBootStep(d.stateDir, nowS * 1000)
  const step = recorded && recorded.pid === pid ? recorded : undefined
  const taken = pid ? captureFreeze(d.stateDir, pid, nowS * 1000, d.probes) : { frames: [], error: 'no daemon.pid, and no daemon under its tmux session' }
  d.log(`${reason.kind} daemon${pid ? ` (pid ${pid})` : ''} at boot step ${step ? `"${step.step}" (${step.ageS}s ago)` : '(none recorded)'}; main thread: ${taken.frames.join(' < ') || '(no stack)'}${taken.path ? `; record ${taken.path}` : ''}${taken.error ? `; record not kept: ${taken.error}` : ''}`)
  if (reason.kind === 'frozen') {
    const restart = `is restarting it${frozen ? ` (restart ${frozen + 1} in a row of a daemon that froze)` : ''}. Once ${FROZEN_BACKOFF_AFTER} restarts in a row have frozen, it waits ${RESTART_BACKOFF_S.map(s => s / 60).join(', then ')} min between them`
    await noteFreeze(d.stateDir, nowS, freezeAlertText(d.platform, { why: reason.cause, step: step?.step, frames: taken.frames, record: taken.path, restart }), d.send, d.log)
  }
  return true
}

/** The heartbeat is fresh: an open freeze episode closes, and the operator, if told of it, hears it recovered. */
export const whileBeating = (d: TickDeps, nowS: number): Promise<void> => noteBeating(d.stateDir, nowS, s => recoveredText(d.platform, s), d.send, d.log)

/** What the tick does that lifecycle.ts runs: the compile check, and the restart itself (which records it). */
export type TickActions = { compiles(): Promise<boolean>; restart(reason: RestartReason): Promise<void> }

/**
 * Acts on a tick's verdict (after the boot-refusal check, which is lifecycle.ts's). The compile check comes before anything is
 * taken or sent: a build that will not compile is never restarted, so a record and a message each tick would only repeat.
 * Returns whether the daemon was restarted.
 */
export async function runTick(d: TickDeps, verdict: Verdict, beatAt: number | null, nowS: number, act: TickActions): Promise<boolean> {
  if (verdict?.kind !== 'held') try { unlinkSync(join(d.stateDir, HOLD_FILE)) } catch {}
  if (verdict === null) return false
  if (verdict.kind === 'beating') { await whileBeating(d, nowS); return false }
  const v = verdict.kind === 'held' ? pastHold(d, verdict.restart, nowS) : verdict
  if (!v) return false
  d.log(reasonLine(v))
  if (!await act.compiles()) { d.log('COMPILE FAILED — refusing to restart daemon'); return false }
  if (!await beforeRestart(d, v, beatAt, nowS)) return false
  // The daemon being replaced is done with: its pid and boot step go, so a new one that freezes before writing its own is
  // reported as having none, not as the one before it. A hold ends with the restart: the next is bounded afresh.
  for (const f of ['daemon.pid', BOOT_STEP_FILE, HOLD_FILE]) try { unlinkSync(join(d.stateDir, f)) } catch {}
  await act.restart(v)
  return true
}

/**
 * Whether this tick may start the bot session: not while the daemon is being restarted, or held back from one by the back-off
 * (no socket to start it against). A hold for the network leaves it as before; after a restart, lifecycle.ts waits for the socket instead.
 */
export const byteRevivalAllowed = (v: Verdict): boolean => v === null || v.kind === 'beating' || v.kind === 'held'
