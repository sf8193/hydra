// The watchdog's tick, as decisions: why the daemon is restarted, and what is done before a restart of a frozen or spinning daemon
// (its record taken, the operator told once, the restart held back once restarts keep freezing). cli/lifecycle.ts acts on them.
import { execFileSync } from 'child_process'
import { existsSync, readFileSync, statSync, unlinkSync } from 'fs'
import { join } from 'path'
import { BOOT_STEP_FILE, SPIN_CPU_PERCENT } from '../shared/constants.js'
import { FROZEN_BACKOFF_AFTER, RESTART_BACKOFF_S, restartDue, type RestartKind } from './watchdog-restarts.js'
import { captureFreeze, freezeAlertText, noteBeating, noteFreeze, readBootStep, recoveredText, type Probes } from './watchdog-freeze.js'

export type DaemonProbe = {
  tmuxExists(): boolean
  /** Seconds since the heartbeat file was written; null when there is none. */
  heartbeatAgeS(): number | null
  tmuxAgeS(): number | null
  networkUp(): boolean
  /** Samples the daemon's CPU (and keeps the sample): the reading when it is spinning, else null. */
  cpu(): { pct: number; samples: number } | null
}

/** Why the daemon is restarted: `missing` (no daemon to look at), `frozen` (alive but not beating), `spinning` (beating, CPU pinned). */
/** What the tick found: the kind, and its cause in words without the action, which reasonLine adds for the log. */
export type RestartReason = { kind: RestartKind; cause: string }
/** The watchdog log's line for a restart: the cause, then what the watchdog does about it. */
export const reasonLine = (r: RestartReason): string => `${r.cause}, ${r.kind === 'missing' ? 'starting' : 'restarting daemon'}`

/** What the watchdog makes of the daemon this tick: a restart and why, `beating` (its heartbeat is fresh), or null (neither: booting, or the network is down). */
export type Verdict = RestartReason | { kind: 'beating' } | null

/**
 * The tick's verdict on the daemon. Checks run in order and stop at the first restart, so the CPU sample is taken only when
 * nothing earlier restarted the daemon (a new daemon would be measured as a fresh baseline anyway).
 */
export function tickVerdict(p: DaemonProbe, staleSeconds: number): Verdict {
  if (!p.tmuxExists()) return { kind: 'missing', cause: 'Daemon tmux session missing' }
  const heartbeat = p.heartbeatAgeS()
  if (heartbeat === null) {
    const age = p.tmuxAgeS()
    if (age !== null && age > staleSeconds) return { kind: 'frozen', cause: `No heartbeat after ${age}s` }
  } else if (heartbeat > staleSeconds && p.networkUp()) {
    return { kind: 'frozen', cause: `Heartbeat stale (${heartbeat}s > ${staleSeconds}s)` }
  }
  const pinned = p.cpu()
  if (pinned && p.networkUp()) return { kind: 'spinning', cause: `Daemon CPU pinned (${pinned.pct}% >= ${SPIN_CPU_PERCENT}% for ${pinned.samples} ticks)` }
  return heartbeat !== null && heartbeat <= staleSeconds ? { kind: 'beating' } : null
}

/** The platform's API answers. While it doesn't, a stale heartbeat or a busy reconnecting daemon is the network's doing, and a restart wouldn't help. */
export function networkUp(platform: string): boolean {
  const healthUrl = platform === 'slack'
    ? 'https://slack.com/api/api.test'
    : 'https://discord.com/api/v10/gateway'
  try {
    execFileSync('curl', ['-sS', '--max-time', '5', healthUrl], { stdio: 'pipe', env: process.env as Record<string, string> })
    return true
  } catch {
    return false
  }
}

/** When the daemon last wrote its heartbeat, in epoch seconds; null when it never has. */
export const heartbeatAt = (stateDir: string): number | null => {
  const path = join(stateDir, 'daemon.alive')
  return existsSync(path) ? Math.floor(statSync(path).mtimeMs / 1000) : null
}

/** The daemon's pid as it recorded it; undefined when there is no such file or no number in it. */
const daemonPid = (stateDir: string): number | undefined => {
  try { return parseInt(readFileSync(join(stateDir, 'daemon.pid'), 'utf8').trim(), 10) || undefined } catch { return undefined }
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
  const pid = daemonPid(d.stateDir)
  // Only this daemon's step: a step another one wrote (the last boot's `running`) would point at the wrong place.
  const recorded = readBootStep(d.stateDir, nowS * 1000)
  const step = recorded && recorded.pid === pid ? recorded : undefined
  const taken = pid ? captureFreeze(d.stateDir, pid, nowS * 1000, d.probes) : { frames: [], error: 'no daemon.pid' }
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
export async function runTick(d: TickDeps, v: Verdict, beatAt: number | null, nowS: number, act: TickActions): Promise<boolean> {
  if (v === null) return false
  if (v.kind === 'beating') { await whileBeating(d, nowS); return false }
  d.log(reasonLine(v))
  if (!await act.compiles()) { d.log('COMPILE FAILED — refusing to restart daemon'); return false }
  if (!await beforeRestart(d, v, beatAt, nowS)) return false
  // The daemon being replaced is done with: its pid and boot step go, so a new one that freezes before writing its own is
  // reported as having none, not as the one before it.
  for (const f of ['daemon.pid', BOOT_STEP_FILE]) try { unlinkSync(join(d.stateDir, f)) } catch {}
  await act.restart(v)
  return true
}

/** Whether this tick may start the bot session: not while the daemon is being restarted, or held back from one (no socket to start it against). */
export const byteRevivalAllowed = (v: Verdict): boolean => v === null || v.kind === 'beating'
