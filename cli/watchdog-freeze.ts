// What the watchdog does with a frozen daemon before it kills it, and how it tells the operator. A daemon whose main thread is
// parked in a system call (4 Dec: `openat` under a file read, 0% CPU, no log) can say nothing itself, and a timer inside it
// cannot fire, so the evidence is taken from outside: `sample` (the threads' stacks; no root needed for one's own process) and
// `lsof` (its open files), into a file in the state dir, with the boot step the daemon last recorded (infra/boot-step.ts).
// The operator hears of it from here, through the platform's web API (alertOperator): no daemon is up to post it.
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { BOOT_STEP_FILE } from '../shared/constants.js'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import type { BootStep } from '../infra/boot-step.js'

/** Freeze records kept in the state dir's `freezes/`: the oldest go first. */
export const FREEZE_RECORDS_KEPT = 10
/** Sends tried for one episode's alert before it is left to the log: one per tick. */
export const FREEZE_ALERT_TRIES = 3
/** How many of the main thread's innermost frames the alert and the log show. */
export const TOP_FRAMES = 6

const EPISODE_FILE = 'freeze-episode.json'

/** The external commands, run with a bound: `sample` for `seconds`, `lsof` once. Each returns its output, or why it could not. */
export type Probes = { sample(pid: number, seconds: number): string; lsof(pid: number): string }

/** The step the daemon last recorded, and how long ago; undefined when it never wrote one or the record is unreadable. */
export function readBootStep(stateDir: string, nowMs: number): { step: string; ageS: number; pid: number } | undefined {
  try {
    const b = JSON.parse(readFileSync(join(stateDir, BOOT_STEP_FILE), 'utf8')) as BootStep
    return typeof b.step === 'string' ? { step: b.step, ageS: Math.max(0, Math.round((nowMs - b.at) / 1000)), pid: b.pid } : undefined
  } catch { return undefined }
}

/**
 * The main thread's innermost named frames in a `sample` report, innermost last: the heaviest path from the thread's root to a leaf
 * (sample lists each node's children heaviest first, so it is the run of lines whose depth keeps growing), without the frames
 * sample could not name (`???`: bun's own, which ships without symbols). Empty when the report has no main thread.
 */
export function mainThreadTopFrames(report: string, n = TOP_FRAMES): string[] {
  const lines = report.split('\n')
  const start = lines.findIndex(l => l.includes('com.apple.main-thread'))
  if (start < 0) return []
  const frame = /^([\s+!:|]*)\d+\s+(.+?)\s+\(in ([^)]+)\)/
  const path: string[] = []
  let depth = -1
  for (const line of lines.slice(start + 1)) {
    const m = frame.exec(line)
    if (!m) break
    if (m[1]!.length <= depth) break
    depth = m[1]!.length
    if (!m[2]!.startsWith('???')) path.push(`${m[2]} (${m[3]})`)
  }
  return path.slice(-n)
}

/** Takes the record of a frozen daemon into `freezes/freeze-<time>.txt` and keeps the newest FREEZE_RECORDS_KEPT. Never throws. */
export function captureFreeze(stateDir: string, pid: number, nowMs: number, probes: Probes): { path?: string; frames: string[]; error?: string } {
  const report = probes.sample(pid, 2)
  const frames = mainThreadTopFrames(report)
  const dir = join(stateDir, 'freezes')
  try {
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `freeze-${new Date(nowMs).toISOString().replace(/[:.]/g, '-')}.txt`)
    writeFileSync(path, `pid ${pid}\n\n== sample\n${report}\n\n== lsof\n${probes.lsof(pid)}\n`, { mode: 0o600 })
    // The record is kept whether or not the old ones can be pruned.
    try {
      const records = readdirSync(dir).filter(f => /^freeze-.*\.txt$/.test(f)).sort()
      for (const old of records.slice(0, Math.max(0, records.length - FREEZE_RECORDS_KEPT))) unlinkSync(join(dir, old))
    } catch {}
    return { path, frames }
  } catch (err) {
    return { frames, error: err instanceof Error ? err.message : String(err) }
  }
}

/** One freeze episode: from the first restart of a frozen daemon to the first tick that finds the heartbeat fresh again. */
type Episode = { since: number; tries: number; alerted: boolean }

const readEpisode = (stateDir: string): Episode | undefined => {
  try { return existsSync(join(stateDir, EPISODE_FILE)) ? JSON.parse(readFileSync(join(stateDir, EPISODE_FILE), 'utf8')) as Episode : undefined } catch { return undefined }
}

/** Whether the operator has been told of the freeze episode now open: its restarts need no crash-loop alert of their own. */
export const freezeTold = (stateDir: string): boolean => readEpisode(stateDir)?.alerted === true

/** `why`: the cause tickVerdict found, without the action. */
export type FreezeInfo = { why: string; step?: string; frames: string[]; record?: string; restart: string }

export function freezeAlertText(platform: string, f: FreezeInfo): string {
  // Innermost kevent: the event loop is waiting, not parked in a call, so the daemon runs but its connection stopped beating.
  const idle = /^_*kevent/.test(f.frames.at(-1) ?? '')
  return [
    idle
      ? `⚠️ hydra on ${platform} stopped beating (${f.why}): its event loop is idle, so its connection to ${platform} is stuck. The watchdog ${f.restart}.`
      : `⚠️ hydra on ${platform} froze (${f.why}), so nothing it runs can post. The watchdog ${f.restart}.`,
    `Boot step: ${f.step ?? '(none recorded)'}`,
    ...(f.frames.length ? ['Main thread, innermost last:', ...f.frames.map(x => `• ${x}`)] : ['Main thread: no stack (sample could not read it)']),
    ...(f.record ? [`Record: \`${f.record}\``] : []),
    'You hear again once it recovers; nothing more until then.',
  ].join('\n')
}

export const recoveredText = (platform: string, sinceS: number): string => `✅ hydra on ${platform} is beating again: down about ${Math.max(1, Math.round(sinceS / 60))} min from the first restart of the frozen daemon.`

/**
 * A frozen daemon was found this tick: the operator is told once per episode. The first freeze opens the episode; a send that
 * fails is tried again on later ticks, FREEZE_ALERT_TRIES in all. The count is written before each send, so a state dir that
 * cannot be written sends nothing instead of a message every tick.
 */
export async function noteFreeze(stateDir: string, nowS: number, text: string, send: (text: string) => Promise<string | undefined>, log: (line: string) => void): Promise<void> {
  const e = readEpisode(stateDir) ?? { since: nowS, tries: 0, alerted: false }
  if (e.alerted || e.tries >= FREEZE_ALERT_TRIES) return
  try { atomicWriteFileSync(join(stateDir, EPISODE_FILE), JSON.stringify({ ...e, tries: e.tries + 1 }) + '\n') } catch {
    return log(`could not tell the operator of the freeze: ${stateDir} is not writable, so the message would repeat every tick`)
  }
  const failed = await send(text)
  if (failed) return log(`could not tell the operator of the freeze: ${failed}`)
  try { atomicWriteFileSync(join(stateDir, EPISODE_FILE), JSON.stringify({ ...e, tries: e.tries + 1, alerted: true }) + '\n') } catch {
    log(`told the operator of the freeze, but could not record it in ${stateDir}: the next tick may tell them again`)
  }
}

/** The heartbeat is fresh this tick: an open episode ends, and its operator, if told of it, hears it is over (once: the episode is gone after). */
export async function noteBeating(stateDir: string, nowS: number, text: (sinceS: number) => string, send: (text: string) => Promise<string | undefined>, log: (line: string) => void): Promise<void> {
  const e = readEpisode(stateDir)
  if (!e) return
  try { unlinkSync(join(stateDir, EPISODE_FILE)) } catch { return log(`could not close the freeze episode in ${stateDir}`) }
  if (!e.alerted) return
  const failed = await send(text(nowS - e.since))
  if (failed) log(`could not tell the operator the daemon recovered: ${failed}`)
}
