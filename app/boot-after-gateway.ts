// What the daemon does once its gateway is up: the answers held when it last stopped (read into memory before the gateway
// started: app/specialist-thread.ts loadHeld) go to their specialists, the Slack connector starts, then the backfills and boot
// recovery. Slack connects without waiting for recovery, which can take minutes. A message for a session recovery has not reached yet does not race it: the delivery fills its
// specialist (app/specialist-deliver.ts ensureSpecialist) under the thread's target lock, and recovery revives a thread
// only under that same lock and only while nobody is home (app/recovery.ts recoverLocked), so while the specialist still owns
// that thread it gets one session either way, and recovery reports it `already-live`. (A fill moves a specialist to a new thread
// only when its old one is gone from the platform: app/specialist-deliver.ts fill.)

export type AfterGatewayDeps = {
  startSlack(): Promise<void>
  backfills(): Promise<void>
  /** Boot recovery (HYDRA_AUTO_RECOVER); its failure is logged, never thrown. */
  recover(): Promise<void>
  /** Starts the specialists of the answers loadHeld read back. */
  drainRestored(): void
  log(line: string): void
}

export async function afterGatewayUp(d: AfterGatewayDeps): Promise<void> {
  // Each goes to its specialist under the thread's lock, as a Slack delivery does: one recovery then finds `already-live`.
  d.drainRestored()
  // Never throws, never blocks the boot.
  void d.startSlack().catch(err => d.log(`daemon: slack connector failed to start: ${err instanceof Error ? err.message : err}\n`))
  await d.backfills()
  // Opt-in (HYDRA_AUTO_RECOVER=1): revive dead workers after a reboot. Runs after the gateway is up (respawns post to their threads).
  await d.recover().catch(err => d.log(`daemon: auto-recovery failed: ${err instanceof Error ? err.message : err}\n`))
}
