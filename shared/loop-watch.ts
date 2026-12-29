// The daemon's event loop, measured. Every connection the daemon keeps alive (Slack Socket Mode,
// the Discord gateway, the CLI and bridge sockets) is served by timers on its one thread, and a
// long enough block drops Slack's socket (its client gives up once a pong is SLACK_CLIENT_PING_TIMEOUT_MS
// old, and an overdue timer runs before the pong waiting on the socket is read). Nothing measured the
// loop, so a sync call on a timer showed up only as a connection flapping.
//
// A drift probe: a beat every LOOP_BEAT_MS, and the lateness of each beat is how long the loop was
// held. Not `monitorEventLoopDelay`: under bun 1.4.4 its histogram stayed at 2 ms through a 300 ms
// busy loop.
//
// What held it: periodic jobs and the daemon's request entry points (a CLI command, a bridge message, a web
// request, an inbound chat message) run under `timed(name, …)`, and the work inside them known to block (a sync tmux
// call, a context % read) under `metered(part, …)`. Each run's own time, less the timed or metered runs inside it,
// is charged to a ledger the beat reads and empties: per owner (the timed work the run was started by, carried across
// `await` and timers by an AsyncLocalStorage), per part, with a count. So sixty 10 ms tmux calls in one beat add up
// under one name, and an async handler's work after its first `await` is still charged to it through the parts it
// meters. Beside it, the process's own CPU time across the beat tells working from waiting.

import { AsyncLocalStorage } from 'node:async_hooks'
import { SLACK_SOCKET_SAFE_BLOCK_MS } from './constants.js'
import { nowMs } from './clock.js'

/** The probe's period. */
export const LOOP_BEAT_MS = 500
/** A single timed run this long is remembered, to explain a gap that would otherwise read as a sleep (see `unexplainedSince`). */
export const SLOW_CALLBACK_MS = 250
/** A beat this late is a stall, and is logged. */
export const STALL_LOG_MS = 1_000
/** Stall lines are at least this far apart, unless the stall reaches STALL_ALERT_MS; the stalls between are counted into the next line. */
export const STALL_LOG_SPACING_MS = 10_000
/** A stall this long tells the operator, well before SLACK_SOCKET_SAFE_BLOCK_MS, where Slack's socket can drop. */
export const STALL_ALERT_MS = 4_000
/** At most one stall alert per this long; every stall is still in the log. */
export const STALL_ALERT_EVERY_MS = 3_600_000
/** A gap this long, beyond what any timed work explains, is taken as the machine waking from sleep, not a stall. */
export const RESUME_GAP_MS = 60_000
/** How far back `recentWorstLagMs` looks: past the one ping interval by which a dropped Slack socket follows the block that dropped it. */
export const LOOP_RECENT_MS = 30_000

/**
 * `every` starts a repeating beat and returns its cancel. The clock seam `awakeTimeout` (shared/jobs.ts) takes too.
 * The loop watch's alone: `tick`, a finer clock for how long a run took (`now` when absent), and `usage`, the
 * process's own usage so far (none when absent).
 */
export type LoopClock = { now: () => number; every: (beat: () => void, ms: number) => () => void; tick?: () => number; usage?: () => ProcessUsage }

/** The process's own CPU time (user and system) and major page faults (pages read back from disk, swap included), so far. */
export type ProcessUsage = { cpuMs: number; pageIns: number }

/** The time charged to one part of a stall: its runs' own time, how many runs, and the slowest one's: one long wait and many short ones add up alike. */
export type Charge = { ms: number; runs: number; maxMs: number }
/** What a stall was charged to: an owner (the timed work it was started by), its total and runs, and its parts, largest first. */
export type StallOwner = { name: string; ms: number; runs: number; parts: Array<{ name: string } & Charge> }

/** The last stall: how late the beat was, when, how long since the beat before (what its charges cover), what the process did across the beat, and what it was charged to, largest first. */
export type LoopStall = { ms: number; at: number; beatMs: number; cpuMs?: number; pageIns?: number; owners?: StallOwner[] }

/** Where the watch reports: everything it says goes through here. */
export type LoopWatchOutlets = {
  /** Reaches the operator (the daemon passes `notifyOperator`). */
  alert: (text: string) => Promise<boolean>
  log?: (line: string) => void
  /**
   * A gap of RESUME_GAP_MS or more that no timed work explains: the resume detector's input (shared/resume.ts),
   * which names it in the log. `servedAt` is the beat before it, when the loop was last known to run. Without one,
   * the watch logs the gap itself.
   */
  onResume?: (gapMs: number, now: number, servedAt: number) => void
}

export type LoopWatch = {
  /** Starts the probe. Returns its stop. */
  start(outlets: LoopWatchOutlets): () => void
  /**
   * Runs `fn` as timed work and returns or throws what it does. Its synchronous run is charged to `name`, and so is
   * every part metered in work it starts, after an `await` or on a timer included, unless timed work nearer the part
   * has a name of its own: a timer it sets that outlives it should be timed under its own name. An async `fn`'s own unmetered code after its first `await` is not timed. `name` comes
   * from a fixed set, never from a message, an id or a URL.
   */
  timed<T>(name: string, fn: () => T): T
  /** Runs `fn` as a part of the timed work it is in (of none: under its own name), charged to that work with a count. Returns or throws what `fn` does. */
  metered<T>(part: string, fn: () => T): T
  /** What has been charged since the last call, owners largest first, then starts over: the beat's read (a second reader takes from it). */
  takeCharged(): StallOwner[]
  /** The worst lateness since the last call, then resets: the vitals header reads it once per tick. */
  takeWorstLagMs(): number
  /** The worst lateness over the last LOOP_RECENT_MS, resetting nothing, to explain an event by the loop just before it. Null while the watch is not running. */
  recentWorstLagMs(): number | null
  /** For `hydra health`: the worst lateness since start, and the last stall with what held it, as the log says it. */
  health(): { loopLagMaxMs: number; loopLastStall?: { ms: number; at: string; cpuMs?: number; pageIns?: number; cause: string } }
  /**
   * The gap the next beat will report as a resume, read early: a timer that fires on wake can run before the beat
   * does. Null while the loop has been served within RESUME_GAP_MS, and before `start`.
   */
  pendingGap(now: number): { from: number; to: number } | null
  /**
   * A gap handed to onResume that the OS says was no sleep: the loop was held after all. Counted, kept as the last
   * stall and alerted as one, under the same hourly limit; not logged again (the resume detector has said it).
   */
  heldNotAsleep(ms: number, at: number): void
}

// The process's own usage: resourceUsage gives CPU time in microseconds.
const processUsage = (): ProcessUsage => {
  const r = process.resourceUsage()
  return { cpuMs: (r.userCPUTime + r.systemCPUTime) / 1000, pageIns: r.majorPageFault }
}

const realClock: LoopClock = {
  now: nowMs,
  every: (beat, ms) => { const t = setInterval(beat, ms); t.unref(); return () => clearInterval(t) },
  tick: () => performance.now(),
  usage: processUsage,
}

const stderr = (line: string) => { process.stderr.write(line) }
const seconds = (ms: number) => `${+(ms / 1000).toFixed(1)}s`
const millis = (ms: number) => `${Math.round(ms)}ms`
// For a person: seconds, or milliseconds under one.
const spoken = (ms: number) => ms < 1_000 ? millis(ms) : seconds(ms)
const runs = (n: number) => n > 1 ? ` ×${n}` : ''
// A part's time, its runs and, of several, the slowest.
const spent = (c: Charge) => `${millis(c.ms)}${runs(c.runs)}${c.runs > 1 ? ` max ${millis(c.maxMs)}` : ''}`

/** The part an owner's own code is charged to: its runs, less the named parts inside them. */
export const OWN_CODE = 'own code'
/** A stall names at most this many owners, and this many parts of each. */
const NAMED_OWNERS = 2
const NAMED_PARTS = 5

/** What the process did across a stalled beat, as the log and `hydra health` say it: "cpu 140ms, 12 page-ins". */
export const processUse = (cpuMs: number, pageIns = 0): string => `cpu ${millis(cpuMs)}${pageIns ? `, ${pageIns} page-ins` : ''}`

/**
 * What held the loop, judged once for the log, `hydra health` and the alert. Charges cover the whole beat (the stall
 * and the beat before it), so each is weighed against the beat's length: one owner with half of it or more held it
 * (`held`); owners that reach half only together held it together (`together`); less, and timed work explains only
 * part of it (`partly`); no owner with 1 ms or more, and the cause is unknown.
 */
type Verdict = { kind: 'held' | 'together' | 'partly'; owners: StallOwner[]; total: number } | { kind: 'unknown' }
function judge(s: Pick<LoopStall, 'ms' | 'beatMs' | 'owners'>): Verdict {
  // What rounds to 0 ms says nothing.
  const owners = (s.owners ?? []).filter(o => Math.round(o.ms) > 0)
  if (!owners.length) return { kind: 'unknown' }
  const half = s.beatMs / 2
  const total = owners.reduce((sum, o) => sum + o.ms, 0)
  return { kind: owners[0].ms >= half ? 'held' : total >= half ? 'together' : 'partly', owners, total }
}

const UNKNOWN = 'no timed work took 1ms or more, so the cause is unknown'
// The owners a stall names, and how many it leaves out.
const more = (owners: StallOwner[]) => owners.length > NAMED_OWNERS ? `; and ${owners.length - NAMED_OWNERS} more` : ''

/** What held the loop, as the log and `hydra health` say it. */
export function stallCause(s: Pick<LoopStall, 'ms' | 'beatMs' | 'owners'>): string {
  const v = judge(s)
  if (v.kind === 'unknown') return UNKNOWN
  const said = v.owners.slice(0, NAMED_OWNERS).map(o => {
    // An owner with one part that is only itself (its own code, or a part metered outside timed work) says no parts.
    const parts = o.parts.filter(p => Math.round(p.ms) > 0)
    const shown = parts.length > 1 || (parts[0] && parts[0].name !== OWN_CODE && parts[0].name !== o.name) ? parts.slice(0, NAMED_PARTS) : []
    // A part metered outside timed work is its own owner, and says what a part says.
    const itself = !shown.length && parts[0]?.name === o.name ? parts[0] : undefined
    return `${o.name} ${itself ? spent(itself) : `${millis(o.ms)}${runs(o.runs)}`}${shown.length ? ` (${shown.map(p => `${p.name} ${spent(p)}`).join(', ')})` : ''}`
  })
  if (v.kind === 'held') return `held by ${said[0]}${said[1] ? `; also ${said[1]}` : ''}${more(v.owners)}`
  const listed = `${said.join('; ')}${more(v.owners)}`
  return v.kind === 'together'
    ? `held by timed work together, ${millis(v.total)} in all: ${listed}`
    : `timed work explains only ${millis(v.total)}: ${listed}`
}

/** The stall for the operator, in plain sentences after `lead`: what held the loop, and whether the daemon was working or waiting. The log has the numbers. */
function alertText(lead: string, s: LoopStall): string {
  const v = judge(s)
  const names = (owners: StallOwner[]) => {
    const shown = owners.slice(0, NAMED_OWNERS).map(o => `\`${o.name}\``)
    return owners.length > NAMED_OWNERS ? `${shown.join(', ')} and ${owners.length - NAMED_OWNERS} more` : shown.join(' and ')
  }
  let held: string
  if (v.kind === 'unknown') held = ' No timed work took 1ms or more, so the cause is unknown.'
  else if (v.kind === 'partly') held = ` Timed work explains only ${spoken(v.total)} of it (${names(v.owners)}).`
  else if (v.kind === 'together') held = ` Timed work held it together: ${names(v.owners)}.`
  else {
    const [top] = v.owners
    // The largest part, unless that is the owner's own code: a smaller part named alone would take the blame for it. No time: charges cover the whole beat, so it can read longer than the stall.
    const [largest] = top.parts
    const part = largest.name !== OWN_CODE && largest.name !== top.name ? largest : undefined
    held = ` \`${top.name}\` held it${part ? `, ${part.ms >= top.ms / 2 ? 'most of the time' : 'the longest part'} in ${part.name}${part.runs > 1 ? ` (${part.runs} calls)` : ''}` : ''}.`
  }
  const did = s.cpuMs === undefined ? ''
    : s.cpuMs >= s.beatMs / 2 ? ` The daemon was working: it used ${spoken(s.cpuMs)} of CPU.`
    : ` The daemon was mostly waiting: it used ${spoken(s.cpuMs)} of CPU${s.pageIns ? ` and read ${s.pageIns} pages back from disk` : ''}.`
  return `${lead}${held}${did}`
}

/** `clock` is the only thing fixed at construction; where the watch reports is given to `start`. */
export function createLoopWatch(clock: LoopClock = realClock): LoopWatch {
  let worstMs = 0
  let maxMs = 0
  let lastStall: LoopStall | undefined
  // Each counted lateness over the last LOOP_RECENT_MS, oldest first.
  let recent: Array<{ at: number; ms: number }> = []
  // A lateness the loop was held for, whichever path it came by.
  const count = (ms: number, at: number) => {
    worstMs = Math.max(worstMs, ms)
    maxMs = Math.max(maxMs, ms)
    recent.push({ at, ms })
    while (recent[0].at < at - LOOP_RECENT_MS) recent.shift()
  }
  // The slowest single timed run since the last beat, in wall time: a maximum, never a sum (a run nested in another is
  // inside it, and many short runs are not one long one). What `unexplainedSince` reads to tell a stall from a sleep.
  let slowest: { name: string; ms: number } | undefined
  // Since the last beat: each owner's parts, with their own time and runs. The beat reads it and starts another.
  let ledger = new Map<string, Map<string, Charge>>()
  const charge = (owner: string, part: string, ms: number) => {
    let parts = ledger.get(owner)
    if (!parts) ledger.set(owner, parts = new Map())
    const c = parts.get(part)
    if (c) { c.ms += ms; c.runs++; c.maxMs = Math.max(c.maxMs, ms) } else parts.set(part, { ms, runs: 1, maxMs: ms })
  }
  // The ledger as owners, largest first, each with its parts largest first (its own code among them); a new ledger starts.
  const takeCharged = (): StallOwner[] => {
    const taken = ledger
    ledger = new Map()
    return [...taken].map(([name, parts]) => ({
      name,
      ms: [...parts.values()].reduce((sum, c) => sum + c.ms, 0),
      // A part metered outside any timed work is its own owner, and counts its own runs. An owner whose only runs this
      // beat were parts (its work after an await) has no count of its own.
      runs: (parts.get(OWN_CODE) ?? parts.get(name))?.runs ?? 1,
      parts: [...parts].map(([part, c]) => ({ name: part, ...c })).sort((a, b) => b.ms - a.ms),
    })).sort((a, b) => b.ms - a.ms)
  }
  // The timed work a run was started by, carried across `await` and timers.
  const owner = new AsyncLocalStorage<string>()
  // The runs open on the stack, innermost last, each with the time of the runs inside it: a run is charged only its own.
  const open: Array<{ inner: number }> = []
  const tick = clock.tick ?? clock.now
  // Runs `fn` and gives `done` its own time, whatever `fn` returns or throws.
  const run = <T>(fn: () => T, done: (own: number) => void): T => {
    const frame = { inner: 0 }
    open.push(frame)
    const t = tick()
    try { return fn() } finally {
      const whole = tick() - t
      open.pop()
      if (open.length) open[open.length - 1].inner += whole
      done(whole - frame.inner)
    }
  }
  let stop: (() => void) | undefined
  // When the loop was last served (null before start), and how a hold the OS says was no sleep is reported (set by start).
  let last: number | null = null
  let held: ((ms: number, at: number) => void) | undefined
  // The process's usage at the last beat, to difference.
  let usedAt: ProcessUsage | undefined
  // The last gap handed to onResume, with what was charged and used across it.
  let gap: Omit<LoopStall, 'ms'> | undefined
  // How long the loop has gone unserved by `now`, less what the slowest timed run since the last beat explains.
  // The beat and pendingGap both read it, so a gap is the same gap whenever it is read.
  const unexplainedSince = (now: number, cbMs = slowest?.ms ?? 0) => now - last! - LOOP_BEAT_MS - cbMs

  return {
    start({ alert, log = stderr, onResume }) {
      if (stop) return stop
      let lastLineAt = -Infinity
      let unlogged = 0
      let lastAlertAt = -Infinity
      last = clock.now()
      usedAt = clock.usage?.()
      takeCharged()   // what ran before the watch did is no beat's

      // At most one stall alert an hour, whichever path the stall came by.
      const alertStall = (ms: number, now: number, what: string) => {
        if (ms < STALL_ALERT_MS || now - lastAlertAt < STALL_ALERT_EVERY_MS) return
        lastAlertAt = now
        const text = `⚠️ ${what} Every connection waits while it is held, and a stall of ${seconds(SLACK_SOCKET_SAFE_BLOCK_MS)} or more can drop Slack's live connection. Each stall is in the daemon log; this alert repeats at most once an hour.`
        void alert(text).then(
          sent => { if (!sent) log('daemon: event loop stall alert not delivered to any operator\n') },
          err => log(`daemon: event loop stall alert failed: ${err}\n`),
        )
      }

      const stalled = (stall: LoopStall) => {
        lastStall = stall
        const { ms, at: now } = stall
        if (ms >= STALL_ALERT_MS || now - lastLineAt >= STALL_LOG_SPACING_MS) {
          log(`daemon: event loop stalled ${ms}ms${stall.cpuMs === undefined ? '' : ` (${processUse(stall.cpuMs, stall.pageIns)})`}: ${stallCause(stall)}${unlogged ? `; ${unlogged} more since the last line` : ''}\n`)
          lastLineAt = now
          unlogged = 0
        } else unlogged++
        alertStall(ms, now, alertText(`The daemon's event loop stalled for ${seconds(ms)}.`, stall))
      }

      // The resume detector has logged the gap; this line adds what held it, from the charges kept with the gap.
      held = (ms, at) => {
        const stall: LoopStall = gap?.at === at ? { ms, ...gap } : { ms, at, beatMs: ms }
        lastStall = stall
        count(ms, at)
        log(`daemon: event loop held ${ms}ms, not asleep${stall.cpuMs === undefined ? '' : ` (${processUse(stall.cpuMs, stall.pageIns)})`}: ${stallCause(stall)}\n`)
        alertStall(ms, at, alertText(`The daemon's event loop was held for ${seconds(ms)}, not asleep: the OS says the machine did not sleep.`, stall))
      }

      const cancel = clock.every(() => {
        const now = clock.now()
        const servedAt = last!
        const late = Math.max(0, now - servedAt - LOOP_BEAT_MS)
        const unexplained = unexplainedSince(now)
        const charged = takeCharged()
        const used = clock.usage?.()
        const did = used && usedAt && { cpuMs: Math.round(used.cpuMs - usedAt.cpuMs), pageIns: used.pageIns - usedAt.pageIns }
        last = now
        slowest = undefined
        usedAt = used
        // Longer than any timed work explains: a sleep, most likely (timed work that ran on wake explains only its
        // own run). Not a stall, so neither counted nor alerted here; if the OS says it was no sleep, the detector hands
        // it back through `heldNotAsleep`.
        if (unexplained >= RESUME_GAP_MS) {
          // Kept for `heldNotAsleep`, which the detector calls with this beat's time if the OS says there was no sleep.
          gap = { at: now, beatMs: now - servedAt, ...did, ...(charged.length && { owners: charged }) }
          if (onResume) onResume(unexplained, now, servedAt)
          else log(`daemon: event loop gap ${late}ms that no timed work explains (a sleep, or an untimed block)\n`)
          return
        }
        count(late, now)
        if (late >= STALL_LOG_MS) stalled({ ms: late, at: now, beatMs: now - servedAt, ...did, ...(charged.length && { owners: charged }) })
      }, LOOP_BEAT_MS)
      stop = () => { cancel(); stop = undefined; last = null; held = undefined; gap = undefined; recent = []; ledger = new Map() }
      return stop
    },
    timed(name, fn) {
      // The gap rule reads wall time, as the beat does: a finer `tick` need not count a sleep the run was caught in.
      const t = clock.now()
      return run(() => owner.run(name, fn), own => {
        charge(name, OWN_CODE, own)
        const ms = clock.now() - t
        if (ms >= SLOW_CALLBACK_MS && ms > (slowest?.ms ?? 0)) slowest = { name, ms }
      })
    },
    metered(part, fn) {
      const by = owner.getStore() ?? part
      return run(fn, own => charge(by, part, own))
    },
    pendingGap(now) {
      if (last === null) return null
      const gap = unexplainedSince(now)
      return gap >= RESUME_GAP_MS ? { from: now - gap, to: now } : null
    },
    heldNotAsleep(ms, at) {
      held?.(ms, at)
    },
    takeCharged,
    takeWorstLagMs() {
      const w = worstMs
      worstMs = 0
      return w
    },
    recentWorstLagMs() {
      if (!stop) return null
      const since = clock.now() - LOOP_RECENT_MS
      return recent.reduce((worst, b) => b.at >= since ? Math.max(worst, b.ms) : worst, 0)
    },
    health() {
      const s = lastStall
      return {
        loopLagMaxMs: maxMs,
        ...(s && { loopLastStall: { ms: s.ms, at: new Date(s.at).toISOString(), ...(s.cpuMs !== undefined && { cpuMs: s.cpuMs, pageIns: s.pageIns ?? 0 }), cause: stallCause(s) } }),
      }
    },
  }
}

/** The daemon's one watch: work anywhere in the daemon wraps itself with `timed`, and its known blocking parts with `metered`. */
const daemonWatch = createLoopWatch()
export const { start: startLoopWatch, timed, metered, takeWorstLagMs, recentWorstLagMs, health: loopHealth, pendingGap, heldNotAsleep } = daemonWatch

/** The daemon watch's ledger, for tests of what each entry point is charged to. */
export const __test = process.env.NODE_ENV === 'test' ? { takeCharged: daemonWatch.takeCharged } : undefined
