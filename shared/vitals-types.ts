// The machine as a host reads it, as data: what `Host.snapshot()` answers (shared/host-protocol.ts). The readers are infra/vitals-snapshot.ts and infra/cpu-spin.ts.

export type ProcStat = { ppid: number; rssKb?: number; cpuSec: number; elapsedSec: number; comm?: string }

/** macOS's own memory pressure level (`kern.memorystatus_vm_pressure_level`). */
export type MemoryPressure = 'normal' | 'warn' | 'critical'

/**
 * The machine as the vitals tick reads it. `load15` and `idlePct` are what host health judges overload by: macOS load
 * counts waiting threads, not busy cores, so load alone overstates. `idlePct` is unrounded, and undefined on the first tick
 * (no baseline), after a change in core count, or when the CPU clock did not move. `memoryPressure` is macOS only, and
 * undefined there when the read failed or the OS lacks it.
 */
export type SystemPressure = {
  load1: number; load15?: number; cores: number; idlePct?: number
  memoryPressure?: MemoryPressure; swapUsedMB?: number; swapTotalMB?: number
  /** macOS only: the RAM the kernel counts free (`kern.memorystatus_level`% of `hw.memsize`), what placement ranks hosts by. Undefined, never 0, when it could not be read. */
  freeRamMB?: number; totalRamMB?: number
  /** Where it was read: on darwin memory is judged by `memoryPressure` alone. Absent is not darwin. */
  platform?: NodeJS.Platform
}

export type PaneVitals = { pid?: number; rssMB?: number; panePid?: number }

/** The vitals tick's one read of a machine; a read that failed is undefined. `pane` and `root` are derived from `procs` and `roots` (`snapshotFrom`, infra/vitals-snapshot.ts). */
export type VitalsSnapshot = {
  /** Undefined when `ps` failed: every pane then reads `?`, since a 0 would overwrite the last real RSS sample. */
  procs?: Map<number, ProcStat>
  /** The session's pane root pid, as tmux reported it. */
  root: (tmuxName: string) => number | undefined
  pane: (tmuxName: string) => PaneVitals
  /** Each session's pane root pid by tmux name; undefined when `tmux` failed. Host health names a process's session from it. */
  roots?: Map<string, number>
  pressure: SystemPressure
}
