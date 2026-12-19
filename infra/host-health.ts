// Host health on the vitals tick: judges the machine the tick already read, with no spawn of its own. Two readings
// mislead most on a laptop, and each is judged with what corrects it:
// - Load. macOS load counts waiting threads, not busy cores (11 Nov: load 40–62 on 16 cores, CPU ~44% idle), so
//   overload is high 15-minute load *and* little CPU idle. Not judged just after a wake from sleep: every due job
//   fires on wake. A held loop is the host's own trouble, so it is judged, where the OS can tell a stall from a sleep
//   (macOS); elsewhere, or when that read fails, a stall of 60 s or more holds overload back like a sleep.
// - Memory. It fills silently (11 Nov: 15.1 of 16 GB swap, from long-lived helpers). On macOS the swap total grows by
//   whole swap files on demand, so used/total moves with allocation, not with pressure: the OS's own pressure level is
//   judged instead, as two episodes. Memory-low: warn or critical for `ticks` in a row. Critical: critical, at once, so it
//   escalates past a memory-low alert already sent. On macOS a missing level is no reading. Off macOS (Linux, whose swap
//   has a fixed size) memory-low is swap used % of total. The alert names the biggest processes and whose they are.
// Each condition alerts once per episode, and re-arms once it clears or the alert is not delivered; a retry after an
// undelivered alert waits RETRY_UNDELIVERED_MS, since with nobody to tell every send fails. Episodes and the memory
// cooldowns (one per memory episode) live in memory: a daemon restart starts them afresh.
// Thresholds are `[vitals]` in hydra.toml, read each tick.

import type { MemoryPressure, ProcStat, SystemPressure } from './cpu-spin.js'
import { formatPressure } from './cpu-spin.js'
import type { Vitals } from '../config/types.js'
import { VITALS_DEFAULTS } from '../config/load.js'
import { currentHydraConfig } from './hydra-config.js'
import { awakeSince, suspendedSince } from '../shared/resume.js'
import { tmuxProbeHang } from './tmux.js'

/** How many processes the memory alert lists. */
const TOP_PROCESSES = 5
/** tmux not answering for longer than this is told to the operator: shorter hangs (the 30 s hold, a slow start) heal on their own. */
export const TMUX_HANG_ALERT_MS = 120_000
/** After an alert that was not delivered, the episode tries again at most this often. */
export const RETRY_UNDELIVERED_MS = 15 * 60_000

/**
 * One condition's episode. A tick with no reading (undefined) breaks the streak but does not end the episode: a
 * failed read is not a recovery. `cooldownMs` spaces alerts across episodes.
 */
export function createEpisode() {
  let streak = 0
  let alerted = false
  let lastAlertAt = -Infinity
  let lastAlertBefore = -Infinity
  let retryAt = -Infinity
  // Which firing is current: a retract for any other is stale.
  let firing = 0
  let firedAt = -Infinity
  const fire = (now: number) => {
    alerted = true
    lastAlertBefore = lastAlertAt
    lastAlertAt = now
    firedAt = now
    return ++firing
  }
  return {
    /** A token on the tick that should alert, for `retract`; undefined otherwise. */
    observe(holds: boolean | undefined, now: number, ticks: number, cooldownMs = 0): number | undefined {
      if (holds === undefined) { streak = 0; return undefined }
      if (!holds) { streak = 0; alerted = false; return undefined }
      streak++
      if (streak < ticks || alerted || now - lastAlertAt < cooldownMs || now < retryAt) return undefined
      return fire(now)
    },
    /**
     * Counts as alerted now, as if it had fired, because a bigger alert covered it; a token for `retract`, or undefined
     * when already alerted.
     */
    cover(now: number): number | undefined {
      return alerted ? undefined : fire(now)
    },
    /**
     * The alert for `token` was not delivered: as if it never fired, so a tick that still holds tries again, no sooner
     * than RETRY_UNDELIVERED_MS after it. A late failure from an earlier firing changes nothing.
     */
    retract(token: number): void {
      if (token !== firing) return
      alerted = false
      lastAlertAt = lastAlertBefore
      retryAt = firedAt + RETRY_UNDELIVERED_MS
    },
  }
}

/** Undefined when a reading it needs is missing (no idle reading yet, no load average). */
export function overloaded(p: SystemPressure, v: Vitals): boolean | undefined {
  if (p.load15 === undefined || p.idlePct === undefined || p.cores === 0) return undefined
  return p.load15 >= v.overloadLoadPerCore * p.cores && p.idlePct < v.overloadIdlePct
}

/**
 * The two memory conditions; undefined is no reading. macOS: `low` is a level of warn or critical, `critical` is
 * critical, and a missing level is no reading for either, never the swap rule. Elsewhere: `low` is swap used % of
 * total, and there is no `critical`.
 */
export function memoryState(p: SystemPressure, v: Vitals): { low: boolean | undefined; critical: boolean | undefined } {
  if (p.platform === 'darwin') {
    const level = p.memoryPressure
    return level === undefined ? { low: undefined, critical: undefined } : { low: level !== 'normal', critical: level === 'critical' }
  }
  const swap = swapPct(p)
  return { low: swap === undefined ? undefined : swap >= v.swapUsedPct, critical: false }
}

export function swapPct(p: SystemPressure): number | undefined {
  if (p.swapUsedMB === undefined || !p.swapTotalMB) return undefined
  return p.swapUsedMB / p.swapTotalMB * 100
}

// Floored for display; judging uses the exact value. Under a `<` limit (idle) a shown value never contradicts it:
// 14.6% under 15% reads "14%". Under a `>=` limit (swap) that holds only for whole-number limits.
const pct = (n: number) => `${Math.floor(n)}%`

export type BigProcess = { pid: number; comm: string; rssMB: number; owner: string }

/** The largest processes by RSS, each with its session (the pane it runs under) or else its parent. */
export function topByRss(procs: Map<number, ProcStat>, roots: Map<string, number> | undefined, n = TOP_PROCESSES): BigProcess[] {
  const sessionOfRoot = new Map([...roots ?? []].map(([name, pid]) => [pid, name]))
  const commOf = (pid: number) => procs.get(pid)?.comm?.split('/').pop() ?? '?'
  const owner = (pid: number): string => {
    // Bounded: a process table is a forest, but this walk must end even on a malformed one.
    for (let cur: number | undefined = pid, depth = 0; cur !== undefined && cur > 1 && depth < 32; depth++) {
      const session = sessionOfRoot.get(cur)
      if (session) return `session ${session}`
      cur = procs.get(cur)?.ppid
    }
    const ppid = procs.get(pid)?.ppid
    return ppid === undefined ? 'parent ?' : `parent \`${commOf(ppid)}\` pid ${ppid}`
  }
  return [...procs]
    .filter(([, st]) => st.rssKb !== undefined)
    .sort(([, a], [, b]) => b.rssKb! - a.rssKb!)
    .slice(0, n)
    .map(([pid, st]) => ({ pid, comm: commOf(pid), rssMB: Math.round(st.rssKb! / 1024), owner: owner(pid) }))
}

const hours = (ms: number) => `${+(ms / 3_600_000).toFixed(1)} h`

export function formatOverloadAlert(p: SystemPressure, v: Vitals): string {
  return `🔥 **The host is overloaded**: 15-minute load ${p.load15!.toFixed(1)} on ${p.cores} cores (alert at ${v.overloadLoadPerCore}× cores) with CPU ${pct(p.idlePct!)} idle, for at least ${v.ticks} vitals ticks. (${formatPressure(p)})`
}

/** Which memory episode alerts: `critical` (macOS only) or `memory-low`. */
export type MemoryAlert = 'critical' | 'memory-low'

const levelHeader = (which: MemoryAlert, level: MemoryPressure, v: Vitals) =>
  which === 'critical' ? '**Memory pressure is critical**'
  : level === 'critical' ? `**Memory pressure is critical** (warn or worse for at least ${v.ticks} vitals ticks)`
  : `**Memory pressure is at ${level}** for at least ${v.ticks} vitals ticks`

/** `top` undefined: the tick's process list could not be read. */
export function formatMemoryAlert(p: SystemPressure, v: Vitals, which: MemoryAlert, top: BigProcess[] | undefined): string {
  const swap = p.swapUsedMB === undefined || p.swapTotalMB === undefined ? '' : ` (swap ${p.swapUsedMB} of ${p.swapTotalMB} MB)`
  const head = p.memoryPressure !== undefined
    ? `${levelHeader(which, p.memoryPressure, v)}${swap}`
    : `**Swap is ${pct(swapPct(p)!)} full**${swap} for at least ${v.ticks} vitals ticks`
  return [
    `🧠 ${head}. The largest by resident memory (swapped-out memory not counted):`,
    ...top ? top.map(t => `• \`${t.comm}\` pid ${t.pid}: ${t.rssMB} MB, ${t.owner}`) : ['(the process list could not be read this tick)'],
    `This alert repeats at most once every ${hours(v.memoryCooldownMs)} while the daemon runs.`,
  ].join('\n')
}

/** The tick's reading of the machine (vitals-snapshot.ts `VitalsSnapshot`). */
export type HostReading = { pressure: SystemPressure; procs?: Map<number, ProcStat>; roots?: Map<string, number> }

export type HostHealthDeps = {
  /** Reaches the operator (the daemon passes `notifyOperator`). */
  alert: (text: string) => Promise<boolean>
  log?: (line: string) => void
  limits?: () => Vitals
  /** Whether the machine woke from sleep in the `ms` before `now` (shared/resume.ts). */
  resumedWithin?: (ms: number, now: number) => boolean
  /** When tmux began not answering, while it still does not: asks tmux once, see tmuxProbeHang (infra/tmux.ts). */
  tmuxProbeHang?: () => number | undefined
  /** How long the machine was awake between two times (shared/resume.ts): a hang across a sleep is not as long as the clock says. */
  awakeMs?: (since: number, now: number) => number
}

export function createHostHealth({
  alert,
  log = line => { process.stderr.write(line) },
  limits = () => currentHydraConfig().vitals ?? VITALS_DEFAULTS,
  // A held loop is a suspension too, but not a wake: a stalling, saturated host must still be judged. A gap not yet
  // named ('asleep or stalled') counts as a wake until the OS says otherwise.
  resumedWithin = (ms, now) => { const s = suspendedSince(now - ms, now); return s !== null && s.cause !== 'stalled' },
  tmuxProbeHang: hungSince = tmuxProbeHang,
  awakeMs = (since, now) => awakeSince(since, now),
}: HostHealthDeps) {
  const overload = createEpisode()
  const low = createEpisode()
  const critical = createEpisode()
  const tmuxHang = createEpisode()
  // The hang the operator was told about; the recovery line is said once it ends.
  let toldHangSince: number | undefined
  const send = (what: string, text: string, retract: () => void) => {
    void alert(text).then(
      sent => { if (!sent) { retract(); log(`daemon: host ${what} alert not delivered to any operator\n`) } },
      err => { retract(); log(`daemon: host ${what} alert failed: ${err}\n`) },
    )
  }
  return {
    tick({ pressure: p, procs, roots }: HostReading, now: number): void {
      const v = limits()
      const settling = resumedWithin(v.resumeSettleMs, now)
      // Just after a wake the tmux hang read is a stale one: nothing has asked tmux since.
      if (!settling) {
        const since = hungSince()
        const hungFor = since === undefined ? 0 : awakeMs(since, now)
        const hungFired = tmuxHang.observe(hungFor > TMUX_HANG_ALERT_MS, now, 1)
        if (hungFired !== undefined) {
          toldHangSince = since
          log(`daemon: tmux has not answered for ${Math.round(hungFor / 1000)}s\n`)
          send('tmux hang', `🔌 **tmux is not answering**: no answer for ${Math.round(hungFor / 60_000)} min. Sessions with no bridge are left alone (not orphaned, not dead) until it answers.`, () => { tmuxHang.retract(hungFired); if (toldHangSince === since) toldHangSince = undefined })
        } else if (toldHangSince !== undefined && since === undefined) {
          toldHangSince = undefined
          log('daemon: tmux is answering again\n')
          // Best-effort by design: the hang alert retries; this recovery line is only a courtesy.
          send('tmux recovery', '🔌 **tmux is answering again.**', () => {})
        }
      }
      const overloadFired = overload.observe(settling ? undefined : overloaded(p, v), now, v.ticks)
      if (overloadFired !== undefined) {
        log(`daemon: host overloaded (${formatPressure(p)})\n`)
        send('overload', formatOverloadAlert(p, v), () => overload.retract(overloadFired))
      }
      const m = memoryState(p, v)
      const criticalFired = critical.observe(m.critical, now, 1, v.memoryCooldownMs)
      const lowFired = low.observe(m.low, now, v.ticks, v.memoryCooldownMs)
      // Critical covers memory-low: one alert, and memory-low counts as alerted, so a critical is never followed by a memory-low.
      const which: MemoryAlert | undefined = criticalFired !== undefined ? 'critical' : lowFired !== undefined ? 'memory-low' : undefined
      if (which) {
        const covered = which === 'critical' ? lowFired ?? low.cover(now) : lowFired
        const retract = () => {
          if (criticalFired !== undefined) critical.retract(criticalFired)
          if (covered !== undefined) low.retract(covered)
        }
        const top = procs ? topByRss(procs, roots) : undefined
        // The kind `memory-low` reads as "host memory low", not "host memory memory-low".
        const level = which === 'memory-low' ? 'low' : which
        log(`daemon: host memory ${level} (${formatPressure(p)}); largest: ${top ? top.map(t => `${t.comm} ${t.pid} ${t.rssMB}MB ${t.owner}`).join(', ') : 'process list unread'}\n`)
        send(`memory ${level}`, formatMemoryAlert(p, v, which, top), retract)
      }
    },
  }
}

export type HostHealth = ReturnType<typeof createHostHealth>
