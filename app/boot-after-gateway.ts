// What the daemon does once its gateway is up: the answers held when it last stopped (read into memory before the gateway
// started: app/specialist-thread.ts loadHeld) go to their specialists, the Slack connector starts, then the backfills and boot
// recovery. Slack connects without waiting for recovery, which can take minutes. A message for a session recovery has not
// reached yet does not race it: the delivery fills its specialist (app/specialist-deliver.ts ensureSpecialist) under the
// specialist's lock, and recovery revives that specialist's dead session only under the same lock and only while nobody is home,
// in its old thread or in a new one a fill moved it to because the old one was gone from the platform (app/recovery.ts
// recoverLocked). So the specialist gets one session either way, and recovery reports it `already-live`. A per-conversation
// specialist counts the sessions recovery is about to revive against its max_sessions (app/targets.ts placesTaken).

export type AfterGatewayDeps = {
  startSlack(): Promise<void>
  backfills(): Promise<void>
  /** Boot recovery (HYDRA_AUTO_RECOVER); its failure is logged, never thrown. */
  recover(): Promise<void>
  /** Takes up the protocol runs the last daemon left (app/protocol/resume.ts); its failure is logged, never thrown. */
  resumeRuns(): Promise<void>
  /** Starts the specialists of the answers loadHeld read back. */
  drainRestored(): void
  /** Starts the decisions' expiry sweep, if they are on (app/decisions.ts): it closes the decisions past their expiry. An expiry edits its card, which needs the gateway, and tells the thread's session, which recovery may have just revived. */
  startDecisions(): void
  /** Starts the clock that wakes sessions for their waits (app/waits.ts). After recovery, so a due wait does not race it for the same session. */
  startWaits(): void
  /** The gateway may now fetch what the daemon's downtime lost: the sessions recovery revives are there to take their threads' messages. */
  releaseBootBackfill(): void
  log(line: string): void
}

export async function afterGatewayUp(d: AfterGatewayDeps): Promise<void> {
  // Each goes to its specialist under the thread's lock, as a Slack delivery does: one recovery then finds `already-live`.
  d.drainRestored()
  // A run's guest is running through this boot: it is re-attached to its run now, not left for the backfills or recovery to meet. Not awaited: a resume can wait on a session's bridge.
  void d.resumeRuns().catch(err => d.log(`daemon: resuming runs failed: ${err instanceof Error ? err.message : err}\n`))
  // Never throws, never blocks the boot.
  void d.startSlack().catch(err => d.log(`daemon: slack connector failed to start: ${err instanceof Error ? err.message : err}\n`))
  // The expiry sweep and the waits clock start whether or not a backfill throws: a decision that ran out, or a wait that is due, must not wait for the next restart.
  try {
    await d.backfills()
    // Opt-in (HYDRA_AUTO_RECOVER=1): revive dead workers after a reboot. Runs after the gateway is up (respawns post to their threads).
    await d.recover().catch(err => d.log(`daemon: auto-recovery failed: ${err instanceof Error ? err.message : err}\n`))
  } finally {
    // After recovery: an expiry is told to the thread's session, held for the next one if none can hear it, so a decision that ran out during the downtime, in a thread recovery
    // just revived, reaches the session that must apply its default.
    d.startDecisions()
    d.startWaits()
    d.releaseBootBackfill()
  }
}
