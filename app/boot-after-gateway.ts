// What the daemon does once its gateway is up: the backfills, boot recovery, the answers held when it last stopped, and the
// Slack connector. Slack connects first and does not wait for recovery (4 Dec: 43 sessions took about 3 minutes to revive
// while every Slack bot was deaf). A message for a session recovery has not reached yet does not race it: the delivery fills its
// specialist (app/specialist-deliver.ts ensureSpecialist) under the thread's target lock, and recovery revives a thread
// only under that same lock and only while nobody is home (app/recovery.ts recoverLocked), so the thread gets one session
// either way, and recovery reports it `already-live`.

export type AfterGatewayDeps = {
  startSlack(): Promise<void>
  backfills(): Promise<void>
  /** Boot recovery (HYDRA_AUTO_RECOVER); its failure is logged, never thrown. */
  recover(): Promise<void>
  restoreHeld(): void
  log(line: string): void
}

export async function afterGatewayUp(d: AfterGatewayDeps): Promise<void> {
  // Never throws, never blocks the boot.
  void d.startSlack().catch(err => d.log(`daemon: slack connector failed to start: ${err instanceof Error ? err.message : err}\n`))
  await d.backfills()
  // Opt-in (HYDRA_AUTO_RECOVER=1): revive dead workers after a reboot. Runs after the gateway is up (respawns post to their threads).
  await d.recover().catch(err => d.log(`daemon: auto-recovery failed: ${err instanceof Error ? err.message : err}\n`))
  // After recovery: answers held for a specialist when the daemon last stopped go to whoever recovery put there.
  d.restoreHeld()
}
