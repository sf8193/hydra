// What the daemon does once its gateway is up: the answers held when it last stopped, the Slack connector, the backfills and boot
// recovery. The held answers are read back first, before Slack connects and before recovery starts: a hold rewrites
// held-for-specialist.json from memory (app/specialist-thread.ts persist), so one taken before the file is read drops every answer in
// it. A Discord message can still be held in the short gap between the gateway starting and this step. Slack connects next and does not wait for recovery (4 Dec: 43 sessions took about 3 minutes to revive
// while every Slack bot was deaf). A message for a session recovery has not reached yet does not race it: the delivery fills its
// specialist (app/specialist-deliver.ts ensureSpecialist) under the thread's target lock, and recovery revives a thread
// only under that same lock and only while nobody is home (app/recovery.ts recoverLocked), so while the specialist still owns
// that thread it gets one session either way, and recovery reports it `already-live`. (A fill moves a specialist to a new thread
// only when its old one is gone from the platform: app/specialist-deliver.ts fill.)

export type AfterGatewayDeps = {
  startSlack(): Promise<void>
  backfills(): Promise<void>
  /** Boot recovery (HYDRA_AUTO_RECOVER); its failure is logged, never thrown. */
  recover(): Promise<void>
  restoreHeld(): void
  log(line: string): void
}

export async function afterGatewayUp(d: AfterGatewayDeps): Promise<void> {
  // Each goes to its specialist under the thread's lock, as a Slack delivery does: one recovery then finds `already-live`.
  d.restoreHeld()
  // Never throws, never blocks the boot.
  void d.startSlack().catch(err => d.log(`daemon: slack connector failed to start: ${err instanceof Error ? err.message : err}\n`))
  await d.backfills()
  // Opt-in (HYDRA_AUTO_RECOVER=1): revive dead workers after a reboot. Runs after the gateway is up (respawns post to their threads).
  await d.recover().catch(err => d.log(`daemon: auto-recovery failed: ${err instanceof Error ? err.message : err}\n`))
}
