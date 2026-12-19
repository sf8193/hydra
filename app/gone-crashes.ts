// A crash stays on the board until the operator has seen it (sessions/session-end.ts endIsTrouble). One whose thread is gone from
// the platform can never be seen: nobody can write in it. The platform is asked, from the history entries (a thread with no live
// record is reached), at boot and each hour; the gateway's `threadExists` says gone only on a definitive answer, so a failure keeps it.
import { threadRegistry } from '../sessions/registry.js'

export const GONE_SWEEP_MS = 60 * 60_000

/** Marks seen the unseen crash of every thread `exists` says is gone. Returns the threads it cleared. */
export async function sweepGoneCrashes(exists: (threadId: string) => Promise<boolean>, isThreadId: (id: string) => boolean = () => true): Promise<string[]> {
  // An id the platform cannot address (a home session's) is no gone thread, though `threadExists` says false for it: it stays listed.
  const crashed = threadRegistry.unseenCrashes().map(c => c.thread.threadId).filter(isThreadId)
  const cleared: string[] = []
  for (const threadId of crashed) if (!(await exists(threadId)) && threadRegistry.markEndSeen(threadId)) cleared.push(threadId)
  return cleared
}

export type GoneSweepDeps = {
  exists: (threadId: string) => Promise<boolean>
  isThreadId: (id: string) => boolean
  log: (line: string) => void
  /** The clock: setInterval and clearInterval in the daemon, a fake in a test. */
  every: (run: () => void, ms: number) => () => void
}

/** Starts the sweep: once now, then every GONE_SWEEP_MS. Returns its stop. */
export function startGoneCrashSweep(d: GoneSweepDeps): () => void {
  const run = () => void sweepGoneCrashes(d.exists, d.isThreadId).then(
    cleared => { if (cleared.length) d.log(`daemon: ${cleared.length} crashed session(s) cleared, their thread is gone: ${cleared.join(', ')}\n`) },
    err => d.log(`daemon: gone-crash sweep failed: ${err instanceof Error ? err.message : err}\n`))
  run()
  return d.every(run, GONE_SWEEP_MS)
}

/** The daemon's clock for the sweep. */
export const intervalClock = (run: () => void, ms: number): (() => void) => { const t = setInterval(run, ms); return () => clearInterval(t) }
