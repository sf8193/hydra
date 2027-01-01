#!/usr/bin/env bun
/**
 * Chat routing daemon — orchestrator.
 *
 * Platform-agnostic message router that holds a single chat gateway connection
 * (Discord or Slack) and routes messages to/from Claude sessions via unix sockets.
 *
 * Top-level imports resolve modules only; all startup side effects run in explicit
 * order inside `boot()`, invoked only when `daemon.ts` is the entry point.
 */

// First: records the boot step `loading modules` before the rest of the graph loads.
import { EARLY_STATE_DIR } from './infra/boot-first.js'
import { join } from 'path'
import { readFileSync, writeFileSync, unlinkSync, existsSync } from 'fs'
import { connect } from 'net'
import { bootRefusal, BOOT_REFUSED_FILE } from './infra/migrate.js'
// DEFAULT_SESSION_CHANNEL is a live binding: resolveDefaultChannel fills it after boot.
import { gateway, TOKEN, PLATFORM, STATE_DIR, SOCK_PATH, heartbeatPath, DEFAULT_SESSION_CHANNEL, resolveDefaultChannel } from './infra/config.js'
import { syncMods } from './infra/mods.js'
import { syncDaemonBridge } from './engines/bridge-sync.js'
import { registry, threadRegistry, reattachAdapters, engineRecords } from './sessions/registry.js'
import { engines, resolveEngine } from './sessions/engine-instances.js'
import { startCodexRuntime } from './app/codex-runtime.js'
import { bindDaemon } from './app/bind.js'
import { transport, setDeliveryGate } from './sessions/bridge-transport.js'
import { deliveryRefusal } from './app/restricted.js'
import { operatorIds, notifyOperator } from './sessions/access.js'
import { bindButtonClicks } from './app/button-clicks.js'
import { socketServer, startBridgeServer } from './app/bridge-server.js'
import { announceUnsavedTranscripts } from './app/protocol/save-and-strike.js'
import { announceRestartComplete } from './app/commands/global.js'
import { deliverWatchdogAlert } from './app/watchdog-alert.js'
import { autoRecoverAfterBoot, autoRecoverHost, bootHandledHosts, bootRecoveryCandidate } from './app/recovery.js'
import { setHostRecoveryHandler, startHosts, stopHosts } from './app/host-fleet.js'
import { sendRecoveryReport, sendLateNote } from './app/recovery-report.js'
import { backfillTargets } from './app/backfill-targets.js'
import { backfillLastReplyIds, backfillArtifacts, startBackgroundBackfills } from './app/startup-backfills.js'
import { startJobsClock, stopJobsClock, realDeps } from './connectors/clock/jobs-clock.js'
import { deliverToTarget, conversationSessionRunning, placesFree } from './app/targets.js'
import { logSubscriptions, emit } from './infra/event-bus.js'
import { initPhaseBudgets } from './sessions/phase-budget.js'
import { initIdleLimits } from './sessions/idle-limit.js'
import { paneProbe } from './sessions/occupancy.js'
import { killedByHydra, backfillAnchorChannelIds } from './app/session-lifecycle.js'
import { runHomeStatusAction, runHomeSpawnAction } from './app/home-actions.js'
import { liveDeps, startWebServer } from './app/web-server.js'
import { exposed, machineName, serveConfig, webPorts } from './infra/tailscale.js'
import { buildPage } from './web/build.js'
import { startLoopWatch, timed, pendingGap, heldNotAsleep } from './shared/loop-watch.js'
import { createResumeDetector, installResumeDetector } from './shared/resume.js'
import { sysctlLastSleep } from './infra/last-sleep.js'
import { startVitalsSnapshots } from './sessions/observability.js'
import { startWaitsClock } from './app/waits.js'
import { threadWaits } from './sessions/waits.js'
import { pruneWaitLog } from './infra/wait-log.js'
import { refreshDashboard, refreshDashboardNow, startDashboardTimers } from './app/dashboard.js'
import { drainRestored, loadHeld } from './app/specialist-thread.js'
import { startPrWatcher, watchedThread } from './connectors/github/pr-watch.js'
import { boundThreads, startConversationTable, stopConversationTable, startSlackListener, bindSlackDelivery } from './connectors/slack/runtime.js'
import { addThreadHolder } from './sessions/thread-holders.js'
import { pruneEvents } from './infra/events.js'
import { pruneProgressLog } from './infra/progress-log.js'
import { startHydraConfig, stopHydraConfig, retryHydraConfigAlert, currentHydraConfig, onHydraConfigLoad, reloadHydraConfig, hydraConfigLoadedOk } from './infra/hydra-config.js'
import { jobsFromSchedules } from './shared/schedules.js'
import { schedulesAreSource } from './infra/schedule-source.js'
import { readDaemonState } from './infra/job-files.js'
import { pollActivityOnce, notePendingReply, clearPendingReply } from './app/reply-guard.js'
import { pollClosingStatus } from './app/latest-status.js'
import { flushAllHeld } from './app/typed-delivery.js'
import { checkExpectations } from './app/delivery-expectation.js'
import { probeAllSessions, mainStuckCause, paneProbeSeams } from './app/pane-probe.js'
import { currentStuckState } from './app/stuck-reading.js'
import { bindProbeSeams, bindReplyGuard, bindSignInRelaunch, returnToLogin } from './app/login-outage.js'
import { relaunchForSignIn } from './app/login-fallback.js'
import { markToolsDue, relaunchWaiting } from './app/relaunch.js'
import { safeSend } from './infra/util.js'
import { startSessionHealthPoll } from './app/session-health.js'
import { markBootStep } from './infra/boot-step.js'
import { afterGatewayUp } from './app/boot-after-gateway.js'
import { startGoneCrashSweep, intervalClock } from './app/gone-crashes.js'
import { resumeRuns, resumeWaitingRunsForHost } from './app/protocol/resume.js'
import { bootDecisions } from './app/decisions.js'
import { loadConfigProposals } from './app/config-proposals.js'
import { nowMs } from './shared/clock.js'

const OUTAGE_THRESHOLD_MS = 10 * 60_000
const GATEWAY_RETRY_INTERVAL_MS = 10_000
const GATEWAY_MAX_RETRIES = 30

async function startGateway(startupGapMs: number | null, attempt = 0): Promise<void> {
  if (attempt > 0) {
    try { writeFileSync(heartbeatPath, String(nowMs()) + '\n') } catch {}
  }
  try {
    await gateway.start(TOKEN)
    process.stderr.write(`daemon: ${PLATFORM} gateway started\n`)
    await resolveDefaultChannel(operatorIds())
    if (DEFAULT_SESSION_CHANNEL) emit('operator-dm:resolved', {})
    void announceRestartComplete()
    void deliverWatchdogAlert()
    void retryHydraConfigAlert()
    // Send the standalone recovery report only if auto-recovery won't post: otherwise the gap is folded into its summary
    // (~30s later), and this report would mislead with "N disconnected" right before recovery fixes them. Recovery posts when
    // it has a candidate (bootRecoveryCandidate: the one test both read; a record already left dead as idle is none).
    if (startupGapMs !== null) {
      const standalone = ![...registry.values()].some(bootRecoveryCandidate) || (process.env.HYDRA_AUTO_RECOVER || '') !== '1'
      void (gateway.bootBackfill?.done ?? Promise.resolve(null)).then(late => {
        if (standalone) sendRecoveryReport(startupGapMs, late ?? undefined)
        else if (late) sendLateNote(late)
      })
    }
  } catch (err) {
    if (attempt >= GATEWAY_MAX_RETRIES) {
      process.stderr.write(`daemon: gateway start failed after ${attempt} attempts, exiting: ${err}\n`)
      process.exit(1)
    }
    process.stderr.write(`daemon: gateway start failed (attempt ${attempt + 1}/${GATEWAY_MAX_RETRIES}), retrying in ${GATEWAY_RETRY_INTERVAL_MS / 1000}s: ${err}\n`)
    await new Promise(r => setTimeout(r, GATEWAY_RETRY_INTERVAL_MS))
    return startGateway(startupGapMs, attempt + 1)
  }
}

let shuttingDown = false
let webServer: ReturnType<typeof startWebServer> | undefined

function shutdown(): void {
  if (shuttingDown) return
  shuttingDown = true
  process.stderr.write('daemon: shutting down\n')

  stopConversationTable()
  stopJobsClock()
  stopHydraConfig()
  stopHosts()
  webServer?.stop()
  registry.persist()
  threadRegistry.persist()
  transport.persistQueues()
  socketServer.close()
  try { unlinkSync(SOCK_PATH) } catch {}

  for (const [, bridge] of transport.bridges) {
    try { bridge.socket.end() } catch {}
  }
  transport.clear()

  setTimeout(() => process.exit(0), 2000)
  // A save still waiting on the platform dies with this process: say so in its thread first.
  void announceUnsavedTranscripts().finally(() => Promise.resolve(gateway.stop()).finally(() => process.exit(0)))
}

/** Explicit daemon boot sequence — runs every startup gate, bind, engine start, and timer in order. */
export async function boot(): Promise<void> {
  // ---------------------------------------------------------------------------
  // Singleton enforcement — best-effort PID diagnostic; socket probe below is authoritative.
  // ---------------------------------------------------------------------------

  const stateDirEarly = EARLY_STATE_DIR
  const pidFile = join(stateDirEarly, 'daemon.pid')

  try {
    if (existsSync(pidFile)) {
      const oldPid = parseInt(readFileSync(pidFile, 'utf8').trim(), 10)
      if (oldPid && oldPid !== process.pid) {
        try {
          process.kill(oldPid, 0)
          process.stderr.write(`daemon: another daemon may be running (PID ${oldPid}) — socket probe will decide\n`)
        } catch {}
      }
    }
  } catch {}

  // ---------------------------------------------------------------------------
  // hydra.toml beside the old state it replaces: refuse before anything connects, and say why where the watchdog,
  // `hydra health` and the daemon log will show it (a daemon that never connects can't reach chat).
  // ---------------------------------------------------------------------------

  {
    const refused = bootRefusal(stateDirEarly)
    const marker = join(stateDirEarly, BOOT_REFUSED_FILE)
    if (refused) {
      process.stderr.write(`daemon: ${refused}\n`)
      try { writeFileSync(marker, JSON.stringify({ reason: refused, at: Math.floor(nowMs() / 1000) }) + '\n') } catch {}
      process.exit(78) // EX_CONFIG
    }
    try { unlinkSync(marker) } catch {}
  }

  threadRegistry.boot(registry)
  reattachAdapters(resolveEngine)
  for (const info of registry.values()) {
    if (!info.adapter) throw new Error(`boot: session ${info.sessionId} (${info.tmuxName}) has no adapter after reattach`)
  }

  // ---------------------------------------------------------------------------
  // Singleton enforcement — socket probe (more reliable than PID-only check).
  // Must run BEFORE startBridgeServer() creates the socket.
  // ---------------------------------------------------------------------------

  if (existsSync(SOCK_PATH)) {
    const alive = await new Promise<boolean>(resolve => {
      const sock = connect(SOCK_PATH)
      sock.on('connect', () => { sock.end(); resolve(true) })
      sock.on('error', () => resolve(false))
      setTimeout(() => { sock.destroy(); resolve(false) }, 1000)
    })
    if (alive) {
      process.stderr.write(`daemon: another daemon is already listening on ${SOCK_PATH}. Exiting.\n`)
      process.exit(1)
    }
  }

  // The pid file is written only here, once no other daemon is running, and removed on exit only
  // while it still holds this daemon's pid. A second daemon used to write it at startup, find the
  // first one running, exit, and delete the running daemon's file on the way out.
  writeFileSync(pidFile, `${process.pid}\n`)
  markBootStep(stateDirEarly, 'starting')
  process.on('exit', () => {
    try { if (readFileSync(pidFile, 'utf8').trim() === String(process.pid)) unlinkSync(pidFile) } catch {}
  })

  // What was queued for a session is held to the same rule when it is flushed (bridge-transport.ts).
  setDeliveryGate(deliveryRefusal)
  transport.restorePersistedQueues()
  const proposalsRestored = loadConfigProposals()
  if (proposalsRestored) process.stderr.write(`daemon: restored ${proposalsRestored} waiting config proposal(s)\n`)
  startBridgeServer()

  bindDaemon()
  // Start each engine over its persisted records. Not awaited; each start logs its own outcome.
  // Codex has no start of its own: its sweep (startCodexRuntime) reconnects its sessions to their app-server sockets.
  for (const adapter of Object.values(engines)) {
    adapter.start(engineRecords(adapter)).catch(err => {
      process.stderr.write(`daemon: ${adapter.provider} start failed: ${err}\n`)
    })
  }
  // Codex: reconnect the live records to their app-server sockets.
  void startCodexRuntime(engineRecords(engines.codex))

  queueMicrotask(logSubscriptions)

  initPhaseBudgets(killedByHydra)
  initIdleLimits(killedByHydra)

  // Before the backfill: a web thread's parent is the operator's DM.
  if ('operators' in gateway) {
    gateway.operators = operatorIds
  }

  backfillAnchorChannelIds().catch(err => {
    process.stderr.write(`daemon: anchorChannelId backfill failed: ${err}\n`)
  })

  // The loop watch hands each unexplained gap to the resume detector, which every age-based alarm reads; a gap the OS
  // says was no sleep comes back to the watch as a stall, alerted under its limit.
  const resumes = createResumeDetector({ lastSleep: sysctlLastSleep, pendingGap, onStalled: heldNotAsleep })
  installResumeDetector(resumes)
  startLoopWatch({ alert: notifyOperator, onResume: (gapMs, at, servedAt) => { resumes.noteResume(gapMs, at, servedAt); emit('clock:resumed', { at, gapMs }) } })

  startVitalsSnapshots((id) => transport.has(id), { alert: notifyOperator })

  registry.onPersist = refreshDashboard
  paneProbe.stuckState = currentStuckState
  bindSlackDelivery({ deliverToTarget, conversationSessionRunning, placesFree })

  if ('homeTabHandler' in gateway) {
    gateway.homeTabHandler = async (_userId: string) => {
      refreshDashboardNow()
    }
  }

  if ('homeStatusHandler' in gateway) {
    gateway.homeStatusHandler = runHomeStatusAction
  }

  if ('homeSpawnHandler' in gateway) {
    gateway.homeSpawnHandler = runHomeSpawnAction
  }

  gateway.onReconnectAfterOutage = sendRecoveryReport
  gateway.backfillTargets = backfillTargets

  // ---------------------------------------------------------------------------
  // Permission UI
  // ---------------------------------------------------------------------------

  bindButtonClicks(gateway)

  // ---------------------------------------------------------------------------
  // Mods — copy mod/ and mods.local/* where every session loads them (infra/mods.ts)
  // ---------------------------------------------------------------------------

  // Each step is recorded before it runs: a daemon frozen inside one is named by it (the watchdog reads it, cli/watchdog-freeze.ts).
  const step = (name: string) => markBootStep(STATE_DIR, name)
  step('syncing mods')
  process.stderr.write(`daemon: synced mods into ${STATE_DIR}/mods: ${syncMods(import.meta.dir, STATE_DIR).join(', ')}\n`)

  // ---------------------------------------------------------------------------
  // Bridge sync — keep plugin cache in sync with repo bridge.ts
  // ---------------------------------------------------------------------------

  step('syncing the bridge plugin')
  try {
    // Not awaiting `ready`: boot never waits on the registry. A spawn awaits it (claude-engine.ts).
    const { dirs, relinked } = syncDaemonBridge()
    process.stderr.write(`daemon: synced the bridge plugin in ${dirs.length} version dir(s)${relinked.length ? `; relinked server.ts in ${relinked.join(', ')}` : ''}\n`)
  } catch (err) {
    process.stderr.write(`daemon: bridge sync skipped (non-fatal): ${err instanceof Error ? err.message : String(err)}\n`)
  }

  // ---------------------------------------------------------------------------
  // Startup-time outage detection — check heartbeat gap from prior daemon
  // ---------------------------------------------------------------------------

  step('reading the last heartbeat')
  let startupGapMs: number | null = null
  let lastHeartbeat: number | undefined
  try {
    lastHeartbeat = parseInt(readFileSync(heartbeatPath, 'utf8').trim(), 10) || undefined
    if (lastHeartbeat) {
      const gapMs = nowMs() - lastHeartbeat
      if (gapMs > OUTAGE_THRESHOLD_MS) startupGapMs = gapMs
    }
  } catch {}

  // ---------------------------------------------------------------------------
  // Gateway start & post-connect startup tasks
  // ---------------------------------------------------------------------------

  // Before the gateway: a message held once it is up rewrites held-for-specialist.json from memory, which must already hold the file.
  // Built before the gateway starts: from there to the listeners boot must not pause, or its own work runs half set up.
  const page = gateway.page && await buildPage().catch(err => {
    process.stderr.write(`daemon: cannot build the web page: ${err instanceof Error ? err.message : err}\n`)
    process.exit(1)
  })
  loadHeld()
  // Load hydra.toml and start the WSS host hub before connecting the gateway so
  // remote hosts can attach before boot recovery runs. hydra-config.ts queues & retries alerts via retryHydraConfigAlert().
  step('loading hydra.toml')
  startHydraConfig({ alert: notifyOperator })
  // After the load: whether there is a second door is hydra.toml's to say.
  if (gateway.page) {
    try {
      const ports = webPorts()
      const login = () => currentHydraConfig().tailscaleLogin
      webServer = startWebServer(gateway.page, ports.local, page!, liveDeps, login() ? { port: ports.remote, login, devices: () => currentHydraConfig().tailscaleDevices ?? [], machine: machineName, pages: () => currentHydraConfig().pages ?? [], hydras: currentHydraConfig().hydras ?? {} } : undefined)
      // Said, not waited on: Tailscale can be slow at boot.
      void serveConfig().then(serve => { for (const line of serve ? exposed(serve, ports.local, ports.remote) : ['could not check how Tailscale Serve is set']) process.stderr.write(`daemon: WARNING: ${line}\n`) })
    } catch (err) {
      process.stderr.write(`daemon: cannot serve the web page: ${err instanceof Error ? err.message : err}\n`)
      process.exit(1)
    }
    process.stderr.write(`daemon: web page on http://127.0.0.1:${webServer.port}\n`)
  }

  step('starting the hosts')
  startHosts(currentHydraConfig().hosts ?? {}, currentHydraConfig().hostServer)

  step('starting the gateway')
  void startGateway(startupGapMs).then(() => afterGatewayUp({
    startSlack: startSlackListener,
    backfills: async () => {
      await backfillLastReplyIds()
      await backfillArtifacts()
    },
    recover: () => {
      step('auto-recovering sessions')
      return autoRecoverAfterBoot(startupGapMs ?? undefined, undefined, lastHeartbeat)
        .finally(() => setHostRecoveryHandler(
          name => autoRecoverHost(name, startupGapMs ?? undefined, lastHeartbeat),
          bootHandledHosts(),
          resumeWaitingRunsForHost,
        ))
    },
    resumeRuns,
    drainRestored,
    startDecisions: bootDecisions,
    startWaits: startWaitsClock,
    releaseBootBackfill: () => gateway.bootBackfill?.release(),
    log: line => process.stderr.write(line),
  })).then(() => { startGoneCrashSweep({ exists: id => gateway.threadExists(id), isThreadId: id => gateway.isThreadId(id), log: line => process.stderr.write(line), every: intervalClock }); step('running') })

  // ---------------------------------------------------------------------------
  // Background watchers, timers, and schedules
  // ---------------------------------------------------------------------------

  step('starting the PR watcher')
  startPrWatcher({
    deliver: deliverToTarget,
    // A merged or closed PR leaves every session's artifact list and the home tab.
    onWatchRemoved: entry => { registry.dropArtifact(entry.prUrl); refreshDashboard() },
  })
  step('starting the conversation table')
  startConversationTable()
  addThreadHolder(t => boundThreads().includes(t))   // a thread holding a Slack conversation is revived at boot, however idle
  addThreadHolder(watchedThread)   // a thread a PR is watched for, likewise
  addThreadHolder(threadWaits)   // and a thread that waits for a time (shared/waits.ts)
  step('pruning events')
  pruneEvents()
  pruneProgressLog()
  pruneWaitLog()
  step('starting background work')
  startBackgroundBackfills()
  startSessionHealthPoll()
  startDashboardTimers()

  // Reply guard: poll session activity every 20s (see pollActivityOnce). The same tick releases
  // typed-delivery messages held for an idle session (app/typed-delivery.ts): no timer of its own.
  setInterval(() => {
    timed('reply-guard', () => {
      pollActivityOnce(Math.floor(nowMs() / 1000))
      void flushAllHeld()
    })
    timed('delivery-expectation', () => { try { checkExpectations() } catch (err) { process.stderr.write(`daemon: delivery-expectation error: ${err}\n`) } })
  }, 20_000)

  // `[threads] latest_status` on a platform that shows it as a message: look for turns that have ended.
  const up = nowMs()
  setInterval(() => timed('latest-status', () => pollClosingStatus(up)), 3_000)

  // Pane probe: detect CC sessions stuck on interactive prompts (plan mode, login).
  // Lower cadence than reply guard — these stalls are minutes-scale. The login outage acts through its panes.
  bindProbeSeams(paneProbeSeams)
  bindReplyGuard({ notePendingReply, clearPendingReply })
  bindSignInRelaunch(relaunchForSignIn)
  // A session keeps the tools it loaded (toolsFixedAtLaunch): when this build serves other tool definitions than the last boot's, each live one is
  // marked due, and relaunched by resume, silently, once it has finished a turn since and been quiet a while (relaunchWaiting, below).
  const toolsDue = markToolsDue([...registry.values()])
  if (toolsDue.length) process.stderr.write(`daemon: tools changed since these sessions launched: ${toolsDue.join(', ')} relaunch after their next turn\n`)
  setInterval(() => timed('pane-probe', () => { probeAllSessions().then(returnToLogin).then(relaunchWaiting).catch(err => process.stderr.write(`daemon: pane-probe error: ${err}\n`)) }), 60_000)

  // Jobs clock: runs jobs.toml's jobs, or once migrate has moved them, hydra.toml's [schedules], as detached attempts and
  // applies their results (connectors/clock/jobs-clock.ts). A job's failure goes to its `to` target, then main; a schedule's to its `target`, then main;
  // if neither can take one, straight to a channel. A main stuck on a prompt is told and the channel hears it too, with the cause.
  step('starting the jobs clock')
  startJobsClock(realDeps({
    stateDir: STATE_DIR,
    platform: PLATFORM,
    hydraEntry: join(import.meta.dir, 'cli', 'hydra.ts'),
    toMain: (text, initiator) => {
      if (!transport.has('main')) return false
      transport.sendOrQueue('main', { type: 'notification', content: text, meta: { source: 'jobs', initiator } })
      return true
    },
    mainStuck: mainStuckCause,
    toTarget: async (to, text, initiator) => (await deliverToTarget({ to }, text, { initiator, queue: true })).ok,
    schedules: () => jobsFromSchedules(currentHydraConfig()),
    reloadSchedules: reloadHydraConfig,
    schedulesLoadedOk: hydraConfigLoadedOk,
    // The clock resolves job channel → top-level channel → home channel; this only sends.
    direct: async (text, channel) => {
      if (!channel) { process.stderr.write(`daemon: jobs alert has no channel: ${text}\n`); return false }
      return (await safeSend(channel, text)).length > 0
    },
    homeChannel: () => DEFAULT_SESSION_CHANNEL || undefined,
    gatewayConnected: () => gateway.isConnected(),
  }))
  // An edited [schedules] re-registers its launchd entries: `schedules sync` asks this daemon for them, and its reload
  // finds the file unchanged, so it can't come back here.
  onHydraConfigLoad(() => {
    if (!schedulesAreSource(STATE_DIR, readDaemonState(STATE_DIR).state)) return
    const p = Bun.spawn([process.execPath, join(import.meta.dir, 'cli', 'hydra.ts'), '--state-dir', STATE_DIR, 'schedules', 'sync', PLATFORM], { stdout: 'ignore', stderr: 'pipe' })
    void p.exited.then(async code => { if (code) process.stderr.write(`daemon: schedules sync after a hydra.toml change exited ${code}: ${(await new Response(p.stderr).text()).trim().slice(-300)}\n`) })
  })

  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
  step('waiting for the gateway')
}

if (import.meta.main) {
  boot().catch(err => {
    process.stderr.write(`daemon: boot failed: ${err instanceof Error ? (err.stack ?? err.message) : err}\n`)
    process.exit(1)
  })
}
