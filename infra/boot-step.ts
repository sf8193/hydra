// The step of its boot the daemon last reached, kept in the state dir. A daemon whose main thread is parked in a system call
// can say nothing about itself, so the watchdog (cli/watchdog-freeze.ts) reads this to tell where it stopped.
import { join } from 'path'
import { BOOT_STEP_FILE } from '../shared/constants.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { nowMs } from '../shared/clock.js'

export type BootStep = { step: string; at: number; pid: number }

/** Records `step` as the one this daemon is in. A write that fails is skipped: the record is evidence, never a reason to stop a boot. */
export function markBootStep(stateDir: string, step: string, now = nowMs()): void {
  try { atomicWriteFileSync(join(stateDir, BOOT_STEP_FILE), JSON.stringify({ step, at: now, pid: process.pid } satisfies BootStep) + '\n') } catch {}
}
