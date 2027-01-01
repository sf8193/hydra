import { existsSync, statSync, lstatSync, unlinkSync, readFileSync, writeFileSync, mkdirSync, rmSync, readlinkSync, realpathSync } from 'fs'
import { join, dirname, resolve } from 'path'
import { homedir, tmpdir } from 'os'
import { execFileSync } from 'child_process'

import type { ByteModel, HydraConfig } from './helpers.js'
import {
  resolveConfig, tmuxExists, tmuxKill, tmuxSpawn, tmuxSessionAge,
  compileCheck, killOrphanBytes, hasOrphanBytes, appendLog, shq,
  waitForSocket, buildDaemonEnvs, pinnedBun, pinnedBunVersion, requireSpawnCwd, probeDaemonHealth, byteModel,
} from './helpers.js'
import { daemonTmuxSpawn } from './daemon-env.js'
import { installCLILink, launchConfig, linuxToolIssue } from './launch-tools.js'
import { restartRefusedBy } from './restart-guard.js'
import { CLAUDE_OAUTH_TOKEN_VAR, isKnownModel } from '../shared/constants.js'
import { claudeSignInSync, describeSignIn } from '../infra/claude-signin.js'
import { exactTarget } from '../infra/tmux-target.js'
import { byteAuthExport, mainSignInVerdict, signInReport } from './main-signin.js'
import { ensureBridgePlugin } from './init-claude.js'
import { FALLBACK_TOKEN_VAR } from '../shared/claude-signin.js'
import { modsExport, syncMods } from '../infra/mods.js'
import { checkDaemonCpu } from './watchdog-cpu.js'
import { plistLabel, unitPaths, userUnits } from '../infra/watchdog-loaded.js'
import { controlTimer, installTimer, lingerWarning, WATCHDOG_INTERVAL_S } from './systemd-watchdog.js'
import { noteRestart } from './watchdog-restarts.js'
import { startOnce } from './start-once.js'
import { bootRefusal } from '../infra/migrate.js'
import { noteBootRefusal } from './boot-refusal.js'
import { alertOperator, alertOperatorOnce } from './boot-refusal-alert.js'
import { MANAGED_SETTINGS_PATH, channelsEnabled } from './managed-settings.js'
import { BYPASS_ACCEPTED_SETTING, ONBOARDED_FLAG, bypassScreenAccepted } from '../infra/claude-trust.js'
import { byteRevivalAllowed, heartbeatAt, networkUp, paneDaemon, reasonLine, runTick, systemProbes, tickVerdict, type RestartReason } from './watchdog-tick.js'
import { clearMainRecord, writeMainRecord } from '../infra/main-record.js'
import { bridgeInstallHint, bridgePluginCache, bridgePluginVersions, isLinkedTo, syncHydraBridge, type BridgeSyncResult } from '../infra/plugin-manifest.js'
import { nowMs } from '../shared/clock.js'
import { gatewaySetupOf } from '../gateways/setup.js'
import { GATEWAY_PLATFORMS } from '../shared/gateways/index.js'

// ---------------------------------------------------------------------------
// Start byte (replaces start-byte.sh)
// ---------------------------------------------------------------------------

/** Starts main if it is missing, one caller at a time. Wait for the daemon's socket first: without it startByte exits and leaves the lock. */
const startMain = (cfg: HydraConfig, before = () => {}): Promise<void> =>
  startOnce(join(cfg.stateDir, 'main-start.lock'), () => tmuxExists(cfg.byteTmux), () => { before(); return startByte(cfg) })

export async function startByte(cfg: HydraConfig): Promise<void> {
  if (!existsSync(cfg.sockPath) || !statSync(cfg.sockPath).isSocket()) {
    console.error(`error: daemon socket not found at ${cfg.sockPath}`)
    console.error(`Start the daemon first: hydra up ${cfg.platform}`)
    process.exit(1)
  }

  tmuxKill(cfg.byteTmux)
  killOrphanBytes(cfg.sockPath, cfg.byteLog)
  await Bun.sleep(2000)
  killOrphanBytes(cfg.sockPath, cfg.byteLog, '-9')

  // Link bridge.ts into every plugin version dir and write the daemon config there — the same sync the daemon
  // runs at boot and before each spawn, so a plugin update that lands before a byte restart cannot leave it bridgeless.
  const bridgeSrc = join(cfg.hydraDir, 'bridge.ts')
  if (!existsSync(bridgeSrc)) {
    console.error(`error: bridge.ts missing at ${bridgeSrc}`)
    process.exit(1)
  }
  let sync: BridgeSyncResult
  try {
    sync = syncHydraBridge({ claudeConfig: cfg.configDir, hydraDir: cfg.hydraDir, platform: cfg.platform, sockPath: cfg.sockPath, log: line => appendLog(cfg.byteLog, line) })
  } catch { sync = { dirs: [], relinked: [], failed: [], ready: Promise.resolve() } }
  if (sync.dirs.length === sync.failed.length) {
    console.error(`error: discord bridge plugin not found under ${cfg.configDir}`)
    console.error(`Install it: ${bridgeInstallHint(cfg.configDir)}`)
    process.exit(1)
  }
  await sync.ready
  appendLog(cfg.byteLog, `synced the bridge plugin in ${sync.dirs.length} version dir(s)${sync.relinked.length ? `; relinked server.ts in ${sync.relinked.join(', ')}` : ''}`)

  // Build prompt
  let prompt: string
  if (cfg.byteChannel) {
    prompt = `You just restarted with a fresh context. You're running on ${cfg.platform} via the bridge. Read your memory files, then send a brief greeting to chat ${cfg.byteChannel} using reply(chat_id=${cfg.byteChannel}).`
  } else {
    prompt = `You just restarted with a fresh context. You're running on ${cfg.platform} via the bridge. Read your memory files to orient, then wait silently for incoming messages — do NOT post anything proactively. When a message arrives, reply with the reply tool using the chat_id from the incoming message.`
  }

  const { step: authExport, signIn } = byteAuthExport(cfg)
  if (signIn) appendLog(cfg.byteLog, `main signs in with ${describeSignIn(signIn)}`)
  const oauthToken = process.env[CLAUDE_OAUTH_TOKEN_VAR]

  // HYDRA_AUTH=keychain: copy the macOS keychain credential into the config dir so a
  // detached tmux byte that can't read the keychain still authenticates. Opt-in —
  // default 'auto' preserves today's behavior (token env, else claude's native keychain read).
  if (cfg.byteAuth === 'keychain' && !oauthToken && process.platform === 'darwin') {
    const credFile = join(cfg.configDir, '.credentials.json')
    if (!existsSync(credFile)) {
      try {
        const cred = execFileSync('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()
        if (cred) {
          JSON.parse(cred)
          writeFileSync(credFile, cred, { mode: 0o600 })
          appendLog(cfg.byteLog, 'HYDRA_AUTH=keychain: copied keychain credential into config dir')
        }
      } catch (err) {
        appendLog(cfg.byteLog, `HYDRA_AUTH=keychain: keychain copy failed (non-fatal): ${err}`)
      }
    }
  }

  // The watchdog can restart byte under a daemon that predates the mods sync, so sync here too.
  syncMods(cfg.hydraDir, cfg.stateDir)
  const { model: { model, from, problem }, command: inner } = byteLaunch(cfg, prompt, authExport)
  if (problem) {
    console.warn(`\u26a0\ufe0f  ${problem}`)
    appendLog(cfg.byteLog, problem)
  }
  if (!isKnownModel(model)) {
    console.warn(`\u26a0\ufe0f  Unrecognized model "${model}" \u2014 may be a new release or typo. Starting anyway.`)
  }

  // The daemon reads main's context on its launch model's window from this; without it, from the pane footer.
  // A failed write must not keep the byte from starting, nor leave an earlier launch's model in place.
  try { writeMainRecord(cfg.stateDir, { model, ...(signIn && { signInVia: signIn.via }) }) } catch (err) {
    clearMainRecord(cfg.stateDir)
    appendLog(cfg.byteLog, `main record not written (context % falls back to the pane footer): ${err}`)
  }
  tmuxSpawn(cfg.byteTmux, inner)

  appendLog(cfg.byteLog, `${cfg.platform} byte started (daemon+bridge) on ${model}, from ${from}`)
  console.log(`${cfg.platform} byte started. Attach with: tmux attach -t ${cfg.byteTmux}`)
}

/** What main is started with: its model (byteModel: `[main] model`, else the spawn default) and the shell command its tmux session runs. */
export function byteLaunch(cfg: HydraConfig, prompt: string, authExport: string, os = process.platform): { model: ByteModel; command: string } {
  const model = byteModel(cfg)
  const command = [
    `cd ${shq(cfg.byteCwd)}`,
    `export DAEMON_SOCK=${shq(cfg.sockPath)}`,
    `export CLAUDE_CONFIG_DIR=${shq(cfg.configDir)}`,
    `export CHAT_PLATFORM=${cfg.platform}`,
    `export HYDRA_ROLE=main`,
    modsExport(cfg.stateDir),
    authExport || null,
    `${os === 'darwin' ? 'caffeinate -i ' : ''}claude --model ${shq(model.model)} --channels plugin:discord@claude-plugins-official --dangerously-skip-permissions ${shq(prompt)}`,
  ].filter(Boolean).join(' && ')
  return { model, command }
}

// ---------------------------------------------------------------------------
// Transcription sidecar (voice dictation)
// ---------------------------------------------------------------------------

// Delegates to start-transcribe.sh --auto: quiet no-op unless the sidecar is
// set up (or explicitly enabled), idempotent when already running. Returns a
// message to surface, or null when there's nothing to report. Never throws —
// dictation must not block the daemon lifecycle.
function startTranscribeAuto(cfg: HydraConfig): string | null {
  try {
    const out = execFileSync(join(cfg.hydraDir, 'start-transcribe.sh'), ['--auto'], {
      encoding: 'utf-8', stdio: 'pipe', timeout: 15_000,
      env: { ...process.env, HYDRA_STATE_DIR: cfg.stateDir, CHAT_PLATFORM: cfg.platform } as Record<string, string>,
    })
    return out.trim() || null
  } catch (err: unknown) {
    return `transcribe sidecar autostart failed: ${err instanceof Error ? err.message : err}`
  }
}

// ---------------------------------------------------------------------------
// up (replaces start-daemon.sh + start-byte.sh)
// ---------------------------------------------------------------------------

export async function lifecycleUp(platform: string): Promise<void> {
  const cfg = launchConfig(platform)

  requireSpawnCwd(cfg)
  refuseIfBootWouldBeRefused(cfg, false)

  const aliveSessions = [cfg.daemonTmux, cfg.byteTmux].filter(tmuxExists)
  if (aliveSessions.length > 0) {
    console.error(`error: ${platform} is already running (${aliveSessions.join(', ')})`)
    console.error(`use 'hydra restart ${platform}' to restart the daemon, or 'hydra down ${platform}' first`)
    process.exit(1)
  }

  if (hasOrphanBytes(cfg.sockPath)) {
    console.error(`error: orphaned claude processes found for ${platform}`)
    console.error(`run 'hydra down ${platform}' first to clean them up`)
    process.exit(1)
  }

  console.log('compile check...')
  const check = await compileCheck(cfg.hydraDir)
  if (!check.ok) {
    console.error('compile check FAILED — refusing to start:')
    console.error(check.errors)
    appendLog(cfg.daemonLog, 'COMPILE FAILED — refusing to start daemon')
    process.exit(1)
  }

  try { unlinkSync(cfg.sockPath) } catch {}

  console.log(`starting ${platform} daemon...`)
  daemonTmuxSpawn(cfg, cfg.daemonTmux,
    `cd ${shq(cfg.hydraDir)} && ${buildDaemonEnvs(cfg)} bun run daemon.ts 2>&1 | tee -a ${cfg.daemonLog}`)
  appendLog(cfg.daemonLog, `Daemon started in tmux session '${cfg.daemonTmux}' (SPAWN_CWD=${cfg.spawnCwd})`)

  const transcribeMsg = startTranscribeAuto(cfg)
  if (transcribeMsg) console.log(transcribeMsg)

  if (!await waitForSocket(cfg.sockPath, cfg.socketTimeout)) {
    console.error(`error: ${platform} daemon socket did not appear`)
    process.exit(1)
  }

  console.log(`starting ${platform} byte...`)
  await startMain(cfg)

  setWatchdog(platform, 'start')

  console.log(`${platform} is up`)
}

// ---------------------------------------------------------------------------
// down (replaces stop-byte.sh + daemon kill)
// ---------------------------------------------------------------------------

/** The transcribe server is shared, so `down` leaves it while another platform's daemon runs. */
export const anotherDaemonRuns = (platform: string, running: (session: string) => boolean): boolean =>
  GATEWAY_PLATFORMS.some(p => p !== platform && running(`${p}-daemon`))

export async function lifecycleDown(platform: string): Promise<void> {
  const cfg = resolveConfig(platform)

  console.log(`stopping ${platform}...`)

  setWatchdog(platform, 'stop')

  tmuxKill(cfg.byteTmux)
  killOrphanBytes(cfg.sockPath, cfg.byteLog)
  await Bun.sleep(2000)
  killOrphanBytes(cfg.sockPath, cfg.byteLog, '-9')

  tmuxKill(cfg.daemonTmux)
  if (!anotherDaemonRuns(cfg.platform, tmuxExists)) {
    tmuxKill(cfg.transcribeTmux)
  }

  for (const f of ['daemon.sock', 'daemon.pid']) {
    try { unlinkSync(join(cfg.stateDir, f)) } catch {}
  }

  // Clean up credential file copied by HYDRA_AUTH=keychain
  if (cfg.byteAuth === 'keychain') {
    const credFile = join(cfg.configDir, '.credentials.json')
    if (existsSync(credFile)) {
      try { unlinkSync(credFile) } catch {}
    }
  }

  console.log(`${platform} is down`)
}

// ---------------------------------------------------------------------------
// restart — fast by default, +v opts into module validation before kill
// ---------------------------------------------------------------------------

export async function lifecycleRestart(platform: string, opts?: { validate?: boolean; dryRun?: boolean; force?: boolean }): Promise<void> {
  const cfg = launchConfig(platform)
  const validate = opts?.validate ?? false

  requireSpawnCwd(cfg)
  // Before anything is stopped: a daemon that would refuse to start must not replace one that runs.
  refuseIfBootWouldBeRefused(cfg, true)
  // A restart cuts the turn a run's holder is in the middle of: name what is running, and stop unless told to go on.
  const refusal = opts?.force ? undefined : await restartRefusedBy(platform, cfg.sockPath, cfg.stateDir)
  if (refusal) { console.error(`${refusal}\nnothing was stopped: the running daemon is left as it is`); process.exit(1) }
  if (opts?.dryRun) { console.log('ok: the daemon would start'); return }

  appendLog(cfg.daemonLog, `Restart requested${validate ? ' (+v)' : ''}`)

  console.log('pre-flight compile check...')
  const check = await compileCheck(cfg.hydraDir)
  if (!check.ok) {
    console.error('compile check FAILED — old daemon left running.')
    console.error(check.errors)
    appendLog(cfg.daemonLog, 'Restart ABORTED — compile check failed (old daemon untouched)')
    process.exit(1)
  }

  if (validate) {
    console.log('module validation...')
    const probeResult = await validateModuleGraph(cfg)
    if (!probeResult.ok) {
      console.error('module validation FAILED — old daemon left running.')
      console.error(`  ${probeResult.error}`)
      appendLog(cfg.daemonLog, `Restart ABORTED — module validation failed: ${probeResult.error}`)
      process.exit(1)
    }
    console.log('module validation passed')
  }

  if (tmuxExists(cfg.daemonTmux)) {
    console.log('killing daemon...')
    tmuxKill(cfg.daemonTmux)
    await Bun.sleep(500)
  } else {
    console.log('no daemon running.')
  }

  try { unlinkSync(cfg.sockPath) } catch {}

  console.log('starting daemon...')
  daemonTmuxSpawn(cfg, cfg.daemonTmux,
    `cd ${shq(cfg.hydraDir)} && ${buildDaemonEnvs(cfg)} bun run daemon.ts 2>&1 | tee -a ${cfg.daemonLog}`)

  if (!tmuxExists(cfg.daemonTmux)) {
    appendLog(cfg.daemonLog, 'CRITICAL: tmuxSpawn failed — no daemon process created')
    console.error('CRITICAL: tmuxSpawn failed — no daemon running')
    process.exit(1)
  }

  if (await waitForSocket(cfg.sockPath, cfg.socketTimeout)) {
    appendLog(cfg.daemonLog, `Daemon restarted successfully${validate ? ' (+v)' : ''}`)
    console.log(`${platform} daemon restarted`)
  } else {
    appendLog(cfg.daemonLog, 'Restart FAILED — socket timeout')
    console.error('TIMEOUT — socket did not appear after 15s')
    process.exit(1)
  }
}

// ---------------------------------------------------------------------------
// Module graph validation — runs inside a tmux pane (same execution context
// as the real daemon) to catch broken imports, missing exports, and top-level
// evaluation errors that compile checks miss.
// ---------------------------------------------------------------------------

async function validateModuleGraph(cfg: HydraConfig): Promise<{ ok: boolean; error?: string }> {
  const scratchDir = join(tmpdir(), `hydra-probe-${process.pid}`)
  const scratchSock = join(scratchDir, 'probe.sock')
  const probeTmux = `${cfg.platform}-module-probe-${process.pid}`
  mkdirSync(scratchDir, { recursive: true })
  try { unlinkSync(scratchSock) } catch {}
  tmuxKill(probeTmux)

  const probeScript = join(cfg.hydraDir, 'boot-probe.ts')
  try {
    daemonTmuxSpawn(cfg, probeTmux,
      `cd ${shq(cfg.hydraDir)} && ${buildDaemonEnvs(cfg)} HYDRA_PROBE_SOCK=${shq(scratchSock)} bun run ${shq(probeScript)}`)

    const socketReady = await waitForSocket(scratchSock, cfg.socketTimeout, true)
    if (!socketReady) {
      let paneOutput = ''
      try {
        paneOutput = execFileSync('tmux', ['capture-pane', '-t', exactTarget(probeTmux), '-p'],
          { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()
      } catch {}
      const lastLine = paneOutput.split('\n').filter(l => l.trim()).pop() ?? 'probe failed to start'
      return { ok: false, error: lastLine }
    }

    const health = await probeDaemonHealth(scratchSock, cfg.socketTimeout)
    if (!health.ok) {
      return { ok: false, error: `modules loaded but health check failed: ${health.error}` }
    }

    return { ok: true }
  } finally {
    tmuxKill(probeTmux)
    try { unlinkSync(scratchSock) } catch {}
    try { rmSync(scratchDir, { recursive: true }) } catch {}
  }
}

// ---------------------------------------------------------------------------
// watchdog (replaces watchdog.sh)
// ---------------------------------------------------------------------------

export async function lifecycleWatchdog(platform: string): Promise<void> {
  const cfg = launchConfig(platform)
  const staleSeconds = 300
  const now = Math.floor(nowMs() / 1000)

  try {
    execFileSync('tmux', ['-V'], { stdio: 'pipe', env: process.env as Record<string, string> })
  } catch (err: unknown) {
    if ((err as { code?: unknown } | null)?.code === 'ENOENT') {
      appendLog(cfg.watchdogLog, `ERROR: tmux not found in PATH (${process.env.PATH})`)
      process.exit(1)
    }
  }

  const beatAt = heartbeatAt(cfg.stateDir)
  const verdict = tickVerdict({
    tmuxExists: () => tmuxExists(cfg.daemonTmux),
    heartbeatAgeS: () => beatAt === null ? null : now - beatAt,
    tmuxAgeS: () => tmuxSessionAge(cfg.daemonTmux),
    networkUp: () => networkUp(platform),
    cpu: () => checkDaemonCpu(cfg.stateDir, now, msg => appendLog(cfg.watchdogLog, msg)),
  }, staleSeconds)
  const reason = verdict?.kind === 'beating' ? null : verdict?.kind === 'held' ? verdict.restart : verdict
  // A daemon that would refuse to start isn't restarted into a loop: the reason is logged once, and kept where
  // `hydra health` reads it, until the state dir is fixed.
  const refused = reason ? bootRefusal(cfg.stateDir) : undefined
  if (reason && refused) {
    const line = noteBootRefusal(cfg.stateDir, refused, now)
    if (line) appendLog(cfg.watchdogLog, `${reasonLine(reason)}, but not restarting: ${line}`)
    // The bot is silent in chat, so say it there: once, and again on later ticks only while the DM keeps failing.
    await alertOperatorOnce(cfg.stateDir, platform, refused,
      `hydra on ${platform} can't start: ${refused}\n\nOr paste this message to Claude Code in the hydra checkout and ask it to walk you through the migration (it should start with hydra migrate ${platform} --dry-run).`,
      m => appendLog(cfg.watchdogLog, m))
    return
  }
  const tick = { stateDir: cfg.stateDir, platform, log: (m: string) => appendLog(cfg.watchdogLog, m), send: (t: string) => alertOperator(cfg.stateDir, platform, t), probes: systemProbes(cfg.stateDir), paneDaemon: paneDaemon(cfg.daemonTmux) }
  const restarted = await runTick(tick, verdict, beatAt, now, {
    compiles: async () => (await compileCheck(cfg.hydraDir)).ok,
    restart: r => restartDaemonForWatchdog(cfg, { reason: r, now, beatAt }),
  })

  // Not when the daemon was due a restart and didn't get one. One that is starting is waited for, so that after a fresh install or a
  // reboot main starts with it, not a tick (120 s) later.
  if ((restarted || byteRevivalAllowed(verdict)) && !tmuxExists(cfg.byteTmux) && tmuxExists(cfg.daemonTmux)) {
    if (await waitForSocket(cfg.sockPath, cfg.socketTimeout, true)) await startMain(cfg, () => appendLog(cfg.watchdogLog, `Bot session '${cfg.byteTmux}' missing (daemon alive), reviving`))
    else appendLog(cfg.watchdogLog, `Bot session '${cfg.byteTmux}' missing, not started: the daemon's socket did not appear`)
  }

  if (!tmuxExists(cfg.transcribeTmux)) {
    const transcribeMsg = startTranscribeAuto(cfg)
    if (transcribeMsg) appendLog(cfg.watchdogLog, transcribeMsg)
  }
}

/** `hydra up` / `hydra restart`: say why the daemon would refuse to start, and stop before touching anything. */
function refuseIfBootWouldBeRefused(cfg: HydraConfig, restarting: boolean): void {
  const refused = bootRefusal(cfg.stateDir)
  if (!refused) return
  console.error(`error: the daemon would be ${refused}`)
  if (restarting) console.error('nothing was stopped: the running daemon, if any, is left as it is')
  process.exit(1)
}

/**
 * Restart the daemon (runTick has run the compile check). A restart is recorded, and any crash-loop
 * alert written, before the new daemon starts, so that daemon finds the alert when its gateway is up.
 */
async function restartDaemonForWatchdog(cfg: HydraConfig, why: { reason: RestartReason; now: number; beatAt: number | null }): Promise<void> {
  const alert = noteRestart(cfg.stateDir, why.now, reasonLine(why.reason), cfg.watchdogLog, why.beatAt, why.reason.kind)
  if (alert) appendLog(cfg.watchdogLog, `Crash loop: ${alert.split('\n')[0]} — alert left for the daemon to post`)

  if (cfg.spawnCwdBlank) {
    appendLog(cfg.watchdogLog, `SPAWN_CWD is set but empty — restarting daemon with it unset so auto-recovery bails and alerts instead of resolving worktrees against ${homedir()}; check ${join(cfg.stateDir, '.env')} and the watchdog configuration`)
  }

  tmuxKill(cfg.daemonTmux)
  try { unlinkSync(cfg.sockPath) } catch {}
  daemonTmuxSpawn(cfg, cfg.daemonTmux,
    `cd ${shq(cfg.hydraDir)} && ${buildDaemonEnvs(cfg)} bun run daemon.ts 2>&1 | tee -a ${cfg.daemonLog}`)
}

// ---------------------------------------------------------------------------
// preflight (replaces preflight.sh)
// ---------------------------------------------------------------------------

/** Whether the file names a top-level `operator`: the one thing without which every DM is dropped. */
export function tomlNamesOperator(path: string): boolean {
  try { return typeof (Bun.TOML.parse(readFileSync(path, 'utf8')) as { operator?: unknown }).operator === 'string' } catch { return false }
}

/**
 * What one plugin version's server.ts says about the bridge, judged from the checkout preflight runs from (`bridgeSrc`). The link
 * belongs to the checkout the daemon runs, which is not always this one (a worktree): a link to another checkout is a warning that
 * this checkout is not the installed one, never a fix, since following one would point every new session of the running daemon at
 * this checkout. A link that is missing, dangling or a copy is the daemon's to repair: it relinks to its own checkout at boot and
 * before each spawn.
 */
export function bridgeLinkVerdict(version: string, serverTs: string, bridgeSrc: string): { level: 'ok' | 'warn' | 'bad'; msg: string } {
  if (isLinkedTo(serverTs, bridgeSrc)) return { level: 'ok', msg: `${version}/server.ts links to bridge.ts` }
  let target: string | undefined
  try { target = lstatSync(serverTs).isSymbolicLink() ? resolve(dirname(serverTs), readlinkSync(serverTs)) : undefined } catch {}
  const relink = 'start or restart the daemon: it relinks to its own checkout'
  if (target === undefined) return { level: 'bad', msg: existsSync(serverTs) ? `${serverTs} is not a link (a copy breaks every new bridge); ${relink}` : `${serverTs} is missing; ${relink}` }
  let real: string | undefined
  try { real = realpathSync(target) } catch {}
  if (real === undefined) return { level: 'bad', msg: `${serverTs} links to ${target}, which is not there; ${relink}` }
  try { if (real === realpathSync(bridgeSrc)) return { level: 'ok', msg: `${version}/server.ts links to bridge.ts` } } catch {}
  return { level: 'warn', msg: `${serverTs} links to ${target}: this checkout is not the installed one, so this preflight checks this checkout, not the code the running daemon starts sessions from` }
}

export async function lifecyclePreflight(platform: string, stateDirOpt?: string): Promise<void> {
  await preflight(launchConfig(platform, stateDirOpt), stateDirOpt)
}

async function preflight(cfg: HydraConfig, stateDirOpt?: string): Promise<void> {
  const { platform } = cfg
  let fail = false
  let warn = false

  const ok = (msg: string) => console.log(`  \x1b[32m✓\x1b[0m ${msg}`)
  const bad = (msg: string) => { console.log(`  \x1b[31m✗\x1b[0m ${msg}`); fail = true }
  const wrn = (msg: string) => { console.log(`  \x1b[33m⚠\x1b[0m ${msg}`); warn = true }

  console.log(`hydra preflight — platform=${platform}`)
  console.log(`  state dir : ${cfg.stateDir}`)
  console.log(`  config dir: ${cfg.configDir}`)
  console.log()

  const toolChecks: [string, string[]][] = [['bun', ['--version']], ['tmux', ['-V']], ['claude', ['--version']]]
  for (const [cmd, args] of toolChecks) {
    try {
      const version = execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe', env: process.env as Record<string, string> }).trim()
      const issue = process.platform === 'linux' && linuxToolIssue(cmd, version)
      if (issue) bad(issue)
      else if (process.platform === 'linux' && cmd === 'claude') ok(`${cmd} on PATH: ${Bun.which(cmd, { PATH: process.env.PATH })} — ${version}`)
      else ok(`${cmd} on PATH`)
    } catch {
      bad(`${cmd} not found on PATH`)
    }
  }

  const bun = pinnedBun(cfg.hydraDir)
  if (bun.fallback) wrn(bun.fallback); else ok(`pinned bun ${pinnedBunVersion(cfg.hydraDir)} (.tool-versions): ${bun.path}`)

  try {
    execFileSync('freeze', ['--version'], { stdio: 'pipe', env: process.env as Record<string, string> })
    ok('freeze on PATH (pane screenshots)')
  } catch {
    wrn('freeze not installed — reply guard escalation will fall back to text.' + (process.platform === 'darwin' ? ' Install: brew install charmbracelet/tap/freeze' : ''))
  }

  const check = await compileCheck(cfg.hydraDir)
  if (check.ok) {
    ok('daemon + bridge compile')
  } else {
    bad('compile FAILED — daemon would crash-loop on boot:')
    console.log(check.errors.split('\n').map(l => `      ${l}`).join('\n'))
  }

  const envFile = join(cfg.stateDir, '.env')
  if (existsSync(envFile)) {
    ok('.env present')
    const envContent = readFileSync(envFile, 'utf-8')
    for (const { env, prefix } of gatewaySetupOf(platform).tokens) {
      if (new RegExp(`^${env}=${prefix ?? '.+'}`, 'm').test(envContent)) ok(`${env} set${prefix ? ` (${prefix})` : ''}`); else bad(`${env} missing${prefix ? ` or not ${prefix}` : ''} in .env`)
    }
  } else if (gatewaySetupOf(platform).tokens.length) {
    bad(`.env missing at ${envFile} (see .env.example)`)
  }

  const tomlPath = join(cfg.stateDir, 'hydra.toml')
  if (tomlNamesOperator(tomlPath)) {
    ok('hydra.toml names an operator')
  } else {
    wrn(`no operator in ${tomlPath}, so every DM is dropped — run: hydra ${stateDirOpt ? `--state-dir ${shq(cfg.stateDir)} ` : ''}migrate ${cfg.platform} --operator <your user id>`)
  }

  const versions = bridgePluginVersions(cfg.configDir)
  if (versions.length > 0) ok('bridge plugin present in config dir')
  else bad(`bridge plugin NOT in ${cfg.configDir} — sessions can't reach the daemon. Install: ${bridgeInstallHint(cfg.configDir)}`)
  // A copy of bridge.ts cannot find ./shared/*: every bridge started from it dies at load.
  for (const v of versions) {
    const verdict = bridgeLinkVerdict(v, join(bridgePluginCache(cfg.configDir), v, 'server.ts'), join(cfg.hydraDir, 'bridge.ts'))
    if (verdict.level === 'ok') ok(verdict.msg); else if (verdict.level === 'warn') wrn(verdict.msg); else bad(verdict.msg)
  }

  if (existsSync(MANAGED_SETTINGS_PATH)) {
    let parsed: unknown = null
    try { parsed = JSON.parse(readFileSync(MANAGED_SETTINGS_PATH, 'utf-8')) } catch {}
    if (channelsEnabled(parsed)) {
      ok('channelsEnabled=true (managed settings)')
    } else if (process.platform === 'darwin') {
      wrn(`channelsEnabled missing, unreadable or not true in managed settings — on Team/Enterprise plans inbound is SILENTLY dropped. Fix: sudo write {"channelsEnabled": true} to ${MANAGED_SETTINGS_PATH}`)
    } else {
      wrn(`On Team/Enterprise plans Claude needs channelsEnabled=true in managed settings. Ask your administrator to check ${MANAGED_SETTINGS_PATH}.`)
    }
  }

  // The byte runs `claude` with CLAUDE_CONFIG_DIR=<configDir>, so it reads
  // <configDir>/.claude.json. Un-onboarded flags there hang a detached tmux byte
  // on the theme/trust/bypass first-run screens.
  const byteConfigJson = join(cfg.configDir, '.claude.json')
  try {
    const cj = JSON.parse(readFileSync(byteConfigJson, 'utf-8'))
    if (cj[ONBOARDED_FLAG]) {
      ok('byte config dir onboarded (no first-run screen; the bypass screen is checked below)')
    } else {
      wrn(`byte config dir not fully onboarded (${byteConfigJson}) — a detached byte will stop at a first-run screen. Set ${ONBOARDED_FLAG}, or complete once via tmux attach`)
    }
  } catch {
    wrn(`byte config state missing (${byteConfigJson}) — first byte start will hit interactive onboarding`)
  }
  const settingsJson = join(cfg.configDir, 'settings.json')
  if (bypassScreenAccepted(cfg.configDir)) ok(`bypass-permissions screen pre-accepted (${settingsJson})`)
  else wrn(`${BYPASS_ACCEPTED_SETTING} is not true in ${settingsJson} — every session will stop at Claude's bypass-permissions screen. Add "${BYPASS_ACCEPTED_SETTING}": true there (hydra init does)`)

  const signIn = claudeSignInSync(cfg.configDir)
  const mainSignIn = mainSignInVerdict(cfg, signIn)
  if (mainSignIn === 'signed-in') ok('main will be signed in (a token its launch is handed, or the login in its config dir)')
  else if (mainSignIn === 'unknown') wrn(`main's sign-in could not be read (claude auth status): main takes the login in ${cfg.configDir}, and stops at "Not logged in" if there is none`)
  else bad(`main is not signed in and will stop at "Not logged in": run CLAUDE_CONFIG_DIR=${shq(cfg.configDir)} claude auth login, or add ${FALLBACK_TOKEN_VAR} to ${join(cfg.stateDir, '.env')} (docs/claude-token.md)`)
  for (const [level, line] of signInReport(signIn, nowMs(), !!process.env[CLAUDE_OAUTH_TOKEN_VAR], cfg.configDir)) (level === 'ok' ? ok : wrn)(line)

  console.log()
  if (fail) {
    console.log('RESULT: NOT READY — fix the ✗ items above.')
    process.exit(1)
  } else if (warn) {
    console.log('RESULT: ready, with warnings (⚠) — review above.')
  } else {
    console.log('RESULT: all checks passed.')
  }
}

// ---------------------------------------------------------------------------
// Per-platform watchdog
// ---------------------------------------------------------------------------

export function plistPath(platform: string): string {
  return join(homedir(), 'Library', 'LaunchAgents', `${plistLabel(platform)}.plist`)
}

export function watchdogPaths(platform: string, os = process.platform): string[] {
  if (os === 'linux') return unitPaths(userUnits(platform))
  return os === 'darwin' ? [plistPath(platform)] : []
}

function setWatchdog(platform: string, action: 'start' | 'stop'): void {
  if (process.platform === 'linux') return controlTimer(userUnits(platform), action)
  if (process.platform !== 'darwin') return
  const plist = plistPath(platform)
  if (existsSync(plist)) {
    const cmd = action === 'start' ? 'load' : 'unload'
    try { execFileSync('launchctl', [cmd, plist], { stdio: 'pipe' }) } catch {}
    console.log(`${cmd}ed watchdog`)
  }
}

function escapeXmlText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function buildPlist(platform: string, opts: { stateDir: string; spawnCwd: string; configDir: string }): string {
  const bunPath = execFileSync('which', ['bun'], { encoding: 'utf-8', env: process.env as Record<string, string> }).trim()
  const hydraTs = join(import.meta.dir, 'hydra.ts')
  const logFile = join(homedir(), platform === 'discord' ? 'hydra-watchdog.log' : `hydra-watchdog-${platform}.log`)

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${escapeXmlText(plistLabel(platform))}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${escapeXmlText(bunPath)}</string>
        <string>${escapeXmlText(hydraTs)}</string>
        <string>watchdog</string>
        <string>${escapeXmlText(platform)}</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>HOME</key>
        <string>${escapeXmlText(homedir())}</string>
        <key>PATH</key>
        <string>${escapeXmlText(process.env.PATH ?? '')}</string>
        <key>CHAT_PLATFORM</key>
        <string>${escapeXmlText(platform)}</string>
        <key>HYDRA_STATE_DIR</key>
        <string>${escapeXmlText(opts.stateDir)}</string>
        <key>SPAWN_CWD</key>
        <string>${escapeXmlText(opts.spawnCwd)}</string>
        <key>CLAUDE_CONFIG_DIR</key>
        <string>${escapeXmlText(opts.configDir)}</string>
        <key>HYDRA_AUTO_RECOVER</key>
        <string>1</string>
    </dict>
    <key>StartInterval</key>
    <integer>${WATCHDOG_INTERVAL_S}</integer>
    <key>RunAtLoad</key>
    <true/>
    <key>StandardOutPath</key>
    <string>${escapeXmlText(logFile)}</string>
    <key>StandardErrorPath</key>
    <string>${escapeXmlText(logFile)}</string>
</dict>
</plist>
`
}

export type InstallOpts = { cwd?: string; configDir?: string }

function launchctl(action: 'load' | 'unload', plist: string): void {
  if (process.env.HYDRA_NO_LAUNCHD === '1') throw new Error('watchdog disabled during tests')
  execFileSync('launchctl', [action, plist], { stdio: action === 'load' ? 'inherit' : 'pipe' })
}

export async function lifecycleInstall(platform: string, opts?: InstallOpts, io = { os: process.platform, launchctl }): Promise<void> {
  if (opts?.cwd) process.env.SPAWN_CWD = opts.cwd
  if (opts?.configDir) process.env.CLAUDE_CONFIG_DIR = opts.configDir
  const cfg = launchConfig(platform)

  requireSpawnCwd(cfg)
  if (!existsSync(cfg.stateDir)) mkdirSync(cfg.stateDir, { recursive: true })
  ensureBridgePlugin(cfg.configDir, line => console.log(line))
  // Linked here, not left to the daemon's first start: preflight checks the link before any watchdog tick can create it.
  const bridge = bridgePluginVersions(cfg.configDir).length
    ? syncHydraBridge({ claudeConfig: cfg.configDir, hydraDir: cfg.hydraDir, platform, sockPath: cfg.sockPath, log: console.log })
    : undefined
  await bridge?.ready

  // On a fresh Mac preflight can exit before Claude is signed in. Keep the
  // LaunchAgent loaded so it can bring Hydra up once login is complete.
  if (io.os === 'darwin') {
    installLaunchAgent(cfg, io.launchctl)
    installCLILink(cfg.hydraDir, io.os)
    console.log()
    await lifecyclePreflight(platform)
    console.log()
    console.log(`${platform} watchdog installed. It starts Hydra now and checks it every ${WATCHDOG_INTERVAL_S}s.`)
    return
  }

  installCLILink(cfg.hydraDir, io.os)
  if (io.os === 'linux' && bridge?.failed.length) throw new Error('Could not prepare the bridge plugin. Fix the errors above and retry installation.')

  console.log()
  await preflight(cfg)
  console.log()

  if (io.os !== 'linux' || !Bun.which('systemd-run') || !installTimer(cfg, pinnedBun(cfg.hydraDir).path)) {
    console.log(`User systemd is unavailable. Automatic restarts are off. Start manually: hydra up ${platform}`)
    return
  }
  console.log(`${platform} watchdog installed. It starts Hydra automatically and checks it every ${WATCHDOG_INTERVAL_S}s.`)
  const warning = lingerWarning()
  if (warning) console.warn(`Warning: ${warning}`)
  console.log(`Check the daemon after it starts: hydra --daemon ${platform} health`)
}

function installLaunchAgent(cfg: HydraConfig, run: typeof launchctl): void {
  const { platform } = cfg
  const dest = plistPath(platform)
  const label = plistLabel(platform)

  // Ensure LaunchAgents dir exists
  const laDir = dirname(dest)
  if (!existsSync(laDir)) mkdirSync(laDir, { recursive: true })

  // Unload existing if present
  if (existsSync(dest)) {
    try { run('unload', dest) } catch {}
    console.log(`unloaded existing ${label}`)
  }

  // Supersede the legacy unlabeled watchdog (com.hydra.watchdog → deprecated
  // watchdog.sh). Left loaded, it runs a SECOND watchdog alongside this one,
  // double-starting the daemon/byte on reboot. Remove it so this job is the
  // single source of truth.
  const legacyPlist = join(homedir(), 'Library', 'LaunchAgents', 'com.hydra.watchdog.plist')
  if (existsSync(legacyPlist) && legacyPlist !== dest) {
    try { run('unload', legacyPlist) } catch {}
    try {
      unlinkSync(legacyPlist)
      console.log(`removed legacy watchdog (com.hydra.watchdog) — superseded by ${label}`)
    } catch (err) {
      // Don't claim "removed" if the unlink failed (e.g. permissions) — the file remains
      // and would keep double-starting the daemon; tell the operator to remove it by hand.
      console.log(`⚠ could not remove legacy watchdog ${legacyPlist}: ${err instanceof Error ? err.message : err} — remove it manually so two watchdogs don't run`)
    }
  }

  const envFile = join(cfg.stateDir, '.env')
  const tokenVars = gatewaySetupOf(platform).tokens.map(t => t.env)
  if (tokenVars.length && !existsSync(envFile)) {
    console.log()
    console.log(`  ⚠ No .env found at ${envFile}`)
    console.log(`  Create it with ${tokenVars.join(' and ')}`)
    console.log()
  }

  // Generate and write plist
  const content = buildPlist(platform, {
    stateDir: cfg.stateDir,
    spawnCwd: cfg.spawnCwd,
    configDir: cfg.configDir,
  })
  writeFileSync(dest, content)
  console.log(`wrote ${dest}`)

  // Load
  run('load', dest)
  console.log(`loaded ${label}`)
}

export function lifecycleUninstall(platform: string): void {
  if (process.platform === 'linux') {
    controlTimer(userUnits(platform), 'uninstall')
    console.log(`${platform} watchdog uninstalled`)
    return
  }
  if (process.platform !== 'darwin') return
  const dest = plistPath(platform)
  const label = plistLabel(platform)

  if (!existsSync(dest)) {
    console.log(`${label} not installed`)
    return
  }

  try { launchctl('unload', dest) } catch {}
  unlinkSync(dest)
  console.log(`unloaded and removed ${dest}`)
}
