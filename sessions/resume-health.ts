/** Whether the spawn wrapper's exit-marker file is there; 'unconfigured' when the session has no path for one, 'unknown' when its host could not be asked. */
export type ExitMarker = 'present' | 'absent' | 'unconfigured' | 'unknown'

/**
 * Discriminates two causes of a bridge timeout after resume:
 *
 * (a) Claude never started or already exited — nothing valuable exists.
 *     Kill is correct; the cascade should proceed to the next tier.
 *
 * (b) Claude is running with restored context but the bridge hasn't
 *     connected — an orphan worth preserving. Killing discards recovered
 *     context; cascading spawns a duplicate.
 *
 * The exit-marker file is written by the spawn wrapper when Claude exits
 * (session-lifecycle.ts). Its presence is authoritative: Claude is done.
 * tmux liveness without an exit marker means Claude is still running —
 * but only when the exit file path was configured. When pane capture
 * failed and no path exists, we cannot distinguish "exited" from
 * "running", so we default to kill (absence of evidence is not evidence
 * of liveness).
 *
 * See also: app/session-health.ts periodic orphan detector, which checks
 * the same condition (tmux-alive + bridge-absent) for long-running sessions.
 * Both paths must preserve — if this predicate kills and that one preserves,
 * or vice versa, the incoherence is itself a bug.
 *
 * A remote host's exit file is asked for over the network, and a host that cannot be asked
 * says nothing about its session: neither verdict holds, so it is 'unknown' and the caller
 * leaves the session alone until the host answers.
 *
 * Pure so it can be unit-tested without the process layer.
 */
export function classifyResumeFailure(opts: {
  /** tmux session for this spawn is still alive. */
  tmuxAlive: boolean
  exitMarker: ExitMarker
}): 'kill' | 'orphan' | 'unknown' {
  if (opts.exitMarker === 'present' || opts.exitMarker === 'unconfigured' || !opts.tmuxAlive) return 'kill'
  return opts.exitMarker === 'unknown' ? 'unknown' : 'orphan'
}
