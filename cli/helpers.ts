import { describeRunInProgress, type RunInProgress } from '../shared/run-in-progress.js'
import { connect } from 'net'
import { existsSync, readdirSync, statSync, unlinkSync, readFileSync, writeFileSync } from 'fs'
import { join, dirname, basename } from 'path'
import { homedir } from 'os'
import { execSync, execFileSync } from 'child_process'
import { engineOfModel, mainDefaultModel, resolveLaunchModel, TRANSCRIBE_TMUX, byteTmuxName, claudeConfigDir, platformStateDir, UNSURE_COUNT } from '../shared/constants.js'
import { captureSpawnVars, withRaisedFdLimit } from '../shared/spawn-env.js'
import { tmuxNewSession } from '../infra/tmux-session.js'
import { callerClaim } from '../shared/caller.js'
import { parseCLIResponse, type HeldEntry, type CLIRequest, type CLIRequestFor, type CLIResponse, type CLIResponseView } from '../shared/cli-protocol.js'
import { scrubTokenVarsInFile } from '../infra/token-vars-file.js'
import { parseEnvLine } from '../shared/env-parse.js'
import { sourceEnvFiles, sourceFallbackToken } from '../infra/env-files.js'
import { formatIssues, loadHydraConfig } from '../config/load.js'
import { systemEnv } from '../infra/load-env.js'
import { RESERVED_SESSION_NAMES } from '../shared/session-catalog.js'
import { permissionGapLine, type PermissionGap } from '../shared/permission-gaps.js'
import { macosGateIssue } from '../config/server-sandbox.js'
import { nowDate, nowMs } from '../shared/clock.js'
import { processUse } from '../shared/loop-watch.js'
import { GATEWAY_PLATFORMS, gatewayProfile, isChatPlatform, type ChatPlatform } from '../shared/gateways/index.js'

// ---------------------------------------------------------------------------
// Config resolution (replaces env-setup.sh)
// ---------------------------------------------------------------------------

export type HydraConfig = {
  platform: string
  stateDir: string
  configDir: string
  spawnCwd: string
  hydraDir: string
  daemonTmux: string
  byteTmux: string
  transcribeTmux: string
  daemonLog: string
  byteLog: string
  watchdogLog: string
  sockPath: string
  byteAuth: 'auto' | 'keychain'
  byteCwd: string
  spawnCwdBlank: boolean
  byteChannel: string
  socketTimeout: number
}

export function readEnvFileValue(path: string, key: string): string | undefined {
  try {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const parsed = parseEnvLine(line)
      if (parsed && parsed[0] === key) return parsed[1]
    }
  } catch {}
  return undefined
}

export function sourceStateDirEnv(stateDir: string, hydraDir: string): { configDir: string; spawnCwd: string; spawnCwdBlank: boolean } {
  sourceFallbackToken(hydraDir, stateDir)
  // State-dir .env wins over stale ambient/session/tmux values for daemon knobs (HYDRA_MODEL, AUTO_*, SPAWN_CWD, ...),
  // while caller-wins vars (HYDRA_STATE_DIR, CHAT_PLATFORM, CLAUDE_CONFIG_DIR, PATH, ...) stay.
  sourceEnvFiles([join(stateDir, '.env')], { override: true })
  // The CLI must not forward these to the daemon it launches.
  scrubTokenVarsInFile(join(stateDir, 'hydra.toml'))
  captureSpawnVars()
  return {
    configDir: claudeConfigDir(),
    spawnCwd: process.env.SPAWN_CWD?.trim() || homedir(),
    spawnCwdBlank: process.env.SPAWN_CWD !== undefined && process.env.SPAWN_CWD.trim() === '',
  }
}

/** CHAT_PLATFORM's value: undefined when unset or blank; throws on anything but a chat platform. */
export function chatPlatformOf(value: string | undefined): ChatPlatform | undefined {
  const named = value?.trim()
  if (!named) return undefined
  if (!isChatPlatform(named)) throw new Error(`CHAT_PLATFORM must be one of ${GATEWAY_PLATFORMS.join(', ')}, not "${named}"`)
  return named
}

/**
 * The platform for a command that was given none: CHAT_PLATFORM; else the one platform state dir there is; else discord.
 * Throws, with the words to print, on a CHAT_PLATFORM that names none, and on several state dirs with no CHAT_PLATFORM to choose. Not "explicit" to the caller: HYDRA_STATE_DIR keeps beating the platform's default dir.
 */
export function defaultPlatform(chatPlatform: string | undefined, channelsDir: string): string {
  const named = chatPlatformOf(chatPlatform)
  if (named) return named
  let dirs: string[] = []
  try {
    dirs = readdirSync(channelsDir).filter(d => {
      if (!isChatPlatform(d)) return false
      try { return statSync(join(channelsDir, d)).isDirectory() } catch { return false }
    })
  } catch {}
  if (dirs.length === 1) return dirs[0]
  if (dirs.length > 1) throw new Error(`CHAT_PLATFORM not set and ${dirs.length} platform state dirs exist\nset CHAT_PLATFORM (${GATEWAY_PLATFORMS.join(', ')}), or pass --state-dir <dir>`)
  return 'discord'
}

/**
 * The config a command runs with. The state dir is, strongest first: an explicit `stateDirOpt` (the `--state-dir` flag: the caller named
 * the directory); the explicit platform's own dir; HYDRA_STATE_DIR / DISCORD_STATE_DIR; the platform's default dir. The platform, when
 * not given, comes from `defaultPlatform`.
 */
export function resolveConfig(platform?: string, stateDirOpt?: string): HydraConfig {
  // Ensure PATH includes common tool locations (mirrors env-setup.sh).
  // Critical for launchd context where PATH is minimal.
  const extraPaths = [
    join(homedir(), '.npm-global', 'bin'),
    join(homedir(), '.asdf', 'shims'),
    join(homedir(), '.local', 'bin'),
    join(homedir(), '.bun', 'bin'),
    ...(process.platform === 'linux' ? [] : ['/opt/homebrew/bin']),
    '/usr/local/bin',
  ]
  const currentPath = process.env.PATH ?? ''
  const entries = process.platform === 'linux' ? currentPath.split(':') : currentPath
  const missing = extraPaths.filter(p => !entries.includes(p))
  if (missing.length > 0) {
    process.env.PATH = (process.platform === 'linux' ? [currentPath, ...missing] : [...missing, currentPath]).join(':')
  }

  const hydraDir = join(import.meta.dir, '..')

  const platformExplicit = !!platform
  if (!platform) {
    try { platform = defaultPlatform(process.env.CHAT_PLATFORM, join(homedir(), '.claude', 'channels')) } catch (err) {
      console.error(`error: ${(err as Error).message}`)
      process.exit(1)
    }
  }

  // An explicit --state-dir names the directory, so it wins. Failing that, when the platform is explicit, derive stateDir from it: env
  // vars may belong to a different platform (e.g. a session spawned by the slack daemon running `hydra up discord` inherits
  // HYDRA_STATE_DIR pointing at slack).
  const stateDir = stateDirOpt
    ? stateDirOpt
    : platformExplicit
      ? platformStateDir(platform)
      : process.env.HYDRA_STATE_DIR ?? process.env.DISCORD_STATE_DIR ?? platformStateDir(platform)

  const { configDir, spawnCwd, spawnCwdBlank } = sourceStateDirEnv(stateDir, hydraDir)

  return {
    platform,
    stateDir,
    configDir,
    spawnCwd,
    spawnCwdBlank,
    hydraDir,
    daemonTmux: `${platform}-daemon`,
    byteTmux: byteTmuxName(platform),
    transcribeTmux: TRANSCRIBE_TMUX,
    daemonLog: process.env.HYDRA_LOG ?? join(homedir(), `hydra-${platform}-daemon.log`),
    byteLog: process.env.HYDRA_BYTE_LOG ?? join(homedir(), `hydra-${platform}-byte.log`),
    watchdogLog: process.env.HYDRA_WATCHDOG_LOG ?? join(homedir(), 'hydra-watchdog.log'),
    sockPath: join(stateDir, 'daemon.sock'),
    byteAuth: (process.env.HYDRA_AUTH?.trim() ?? 'auto') === 'keychain' ? 'keychain' : 'auto',
    byteCwd: process.env.BYTE_CWD || spawnCwd,
    byteChannel: process.env.BYTE_CHANNEL ?? '',
    socketTimeout: Math.max(Number(process.env.HYDRA_SOCKET_TIMEOUT) || 15_000, 1_000),
  }
}

/** The model main (the byte) starts with, where it came from, and why hydra.toml was not read when it was not. */
export type ByteModel = { model: string; from: '[main] model in hydra.toml' | 'HYDRA_MODEL' | 'the default'; problem?: string }

/**
 * The model main starts with: hydra.toml's `[main] model`, resolved as a specialist's `model` is; without one, the spawn default
 * when it is Claude's (`mainDefaultModel`: HYDRA_MODEL, else DEFAULT_MODEL, saying why a default of another engine was passed over). Read at each start, so an edit applies at main's next start. A hydra.toml that does
 * not load (a typo in an unrelated table, as the daemon keeps its last good config through) still gives its `[main] model`, read
 * on its own, if it is a Claude model; an unreadable `[main]`, or a model that is not Claude's, falls back to the spawn default and says why.
 * A byte that will not start is worse.
 */
export function byteModel(cfg: Pick<HydraConfig, 'stateDir' | 'platform' | 'configDir'>): ByteModel {
  const fallback = (problem?: string): ByteModel => {
    const { model, from, passedOver } = mainDefaultModel(), why = [problem, passedOver].filter(Boolean).join('\n')
    return { model, from, ...(why && { problem: why }) }
  }
  let text: string
  try { text = readFileSync(join(cfg.stateDir, 'hydra.toml'), 'utf8') } catch { return fallback() }
  const r = loadHydraConfig(text, systemEnv(RESERVED_SESSION_NAMES, cfg.stateDir, statePlatform(cfg.stateDir, undefined, cfg.platform), cfg.configDir))
  if (!r.ok) {
    let doc: Record<string, unknown> | undefined
    try { doc = Bun.TOML.parse(text) as Record<string, unknown> } catch { /* not TOML at all */ }
    const own = (doc?.main as Record<string, unknown> | undefined)?.model
    if (typeof own === 'string' && own.trim() && engineOfModel(own) === 'claude') return { model: resolveLaunchModel(own), from: '[main] model in hydra.toml' }
    const saysMain = doc ? Object.hasOwn(doc, 'main') : /^\s*\[main\]/m.test(text)
    return saysMain ? fallback(`hydra.toml does not load and its [main] model can't be used, so main starts on the spawn default:\n${formatIssues(r.errors)}`) : fallback()
  }
  return r.config.main ? { model: resolveLaunchModel(r.config.main.model), from: '[main] model in hydra.toml' } : fallback()
}

// ---------------------------------------------------------------------------
// tmux helpers
// ---------------------------------------------------------------------------

function execEnv(): Record<string, string | undefined> {
  return process.env as Record<string, string | undefined>
}

export function tmuxExists(name: string): boolean {
  try {
    execFileSync('tmux', ['has-session', '-t', name], { stdio: 'pipe', env: execEnv() })
    return true
  } catch { return false }
}

export function tmuxKill(name: string): void {
  try { execFileSync('tmux', ['kill-session', '-t', name], { stdio: 'pipe', env: execEnv() }) } catch {}
}

export function tmuxSpawn(name: string, command: string, env?: NodeJS.ProcessEnv): void {
  // Its own, longer bound: the CLI has no event loop to protect, only an operator waiting on `hydra start`.
  tmuxNewSession(['-d', '-s', name, withRaisedFdLimit(command)], { timeout: 30_000, killSignal: 'SIGKILL', ...(env ? { env } : {}) })
}

/** The pid of the process tmux started in session `name`'s first pane; undefined when there is no such session. */
export function tmuxPanePid(name: string): number | undefined {
  try {
    const out = execFileSync('tmux', ['list-panes', '-t', name, '-F', '#{pane_pid}'], { stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf-8', env: execEnv(), timeout: 5_000, killSignal: 'SIGKILL' })
    return parseInt(out.split('\n')[0]!, 10) || undefined
  } catch { return undefined }
}

export function tmuxSessionAge(name: string): number | null {
  try {
    const created = execFileSync('tmux', ['display-message', '-t', name, '-p', '#{session_created}'], { stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf-8', env: execEnv() }).trim()
    return Math.floor(nowMs() / 1000) - parseInt(created)
  } catch { return null }
}

// ---------------------------------------------------------------------------
// Compile check (replaces compile-check.sh)
// ---------------------------------------------------------------------------

export async function compileCheck(hydraDir: string): Promise<{ ok: boolean; errors: string }> {
  const errors: string[] = []
  for (const entry of ['daemon.ts', 'bridge.ts']) {
    const result = await Bun.build({
      entrypoints: [join(hydraDir, entry)],
      target: 'bun',
    })
    if (!result.success) {
      const msgs = result.logs.map(l => l.message ?? String(l)).join('\n')
      errors.push(`[${entry}] ${msgs}`)
    }
  }
  return { ok: errors.length === 0, errors: errors.join('\n') }
}

// ---------------------------------------------------------------------------
// Orphan byte killer (replaces kill-orphan-bytes.sh)
// Catches: old byte processes (HYDRA_ROLE=main) and unconfigured bridges with
// DAEMON_SOCK in env. Does NOT catch terminal sessions that resolved the socket
// via fallback (no DAEMON_SOCK env) — those are inert by design (stray id,
// no main tools).
// ---------------------------------------------------------------------------

export function killOrphanBytes(sockPath: string, logPath: string, signal?: string): void {
  try {
    const pids = execFileSync('pgrep', ['-f', 'claude.*--channels'], { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], env: execEnv() }).trim()
    if (!pids) return
    for (const pidStr of pids.split('\n')) {
      const pid = parseInt(pidStr.trim())
      if (isNaN(pid)) continue
      try {
        const pinfo = execFileSync('ps', ['eww', '-p', String(pid)], { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], env: execEnv() })
        if (pinfo.includes(`DAEMON_SOCK=${sockPath}`) && !pinfo.includes('HYDRA_SESSION_ID=')) {
          appendLog(logPath, `killing orphaned byte process ${pid}`)
          if (signal === '-9') {
            process.kill(pid, 'SIGKILL')
          } else {
            process.kill(pid, 'SIGTERM')
          }
        }
      } catch {}
    }
  } catch {}
}

export function hasOrphanBytes(sockPath: string): boolean {
  try {
    const pids = execFileSync('pgrep', ['-f', 'claude.*--channels'], { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], env: execEnv() }).trim()
    if (!pids) return false
    for (const pidStr of pids.split('\n')) {
      const pid = parseInt(pidStr.trim())
      if (isNaN(pid)) continue
      try {
        const pinfo = execFileSync('ps', ['eww', '-p', String(pid)], { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], env: execEnv() })
        if (pinfo.includes(`DAEMON_SOCK=${sockPath}`) && !pinfo.includes('HYDRA_SESSION_ID=')) {
          return true
        }
      } catch {}
    }
  } catch {}
  return false
}

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

export function appendLog(logPath: string, msg: string): void {
  try {
    const line = `${nowDate().toLocaleString()}: ${msg}\n`
    writeFileSync(logPath, line, { flag: 'a' })
  } catch {}
}

// ---------------------------------------------------------------------------
// Shell quoting
// ---------------------------------------------------------------------------

export function shq(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'"
}

// ---------------------------------------------------------------------------
// Wait for socket
// ---------------------------------------------------------------------------

export async function waitForSocket(sockPath: string, timeoutMs: number, quiet = false): Promise<boolean> {
  const start = nowMs()
  if (!quiet) process.stdout.write('waiting for socket')
  while (nowMs() - start < timeoutMs) {
    if (existsSync(sockPath)) {
      try {
        if (statSync(sockPath).isSocket()) {
          if (!quiet) process.stdout.write(' ready\n')
          return true
        }
      } catch {}
    }
    if (!quiet) process.stdout.write('.')
    await Bun.sleep(500)
  }
  if (!quiet) process.stdout.write(' timeout\n')
  return false
}

// ---------------------------------------------------------------------------
// Health probe — connect to daemon socket and confirm it answers
// ---------------------------------------------------------------------------

export function probeDaemonHealth(sockPath: string, timeoutMs = 5000): Promise<{ ok: boolean; error?: string }> {
  return new Promise(resolve => {
    const socket = connect(sockPath)
    let buf = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve({ ok: false, error: 'health probe timeout' })
    }, timeoutMs)

    socket.on('connect', () => {
      const probe: CLIRequestFor<'health'> = { type: 'cli', command: 'health', id: 'probe', params: {} }
      socket.write(JSON.stringify(probe) + '\n')
    })

    function settle(result: { ok: boolean; error?: string }): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(result)
    }

    socket.on('data', (data: Buffer) => {
      buf += data.toString()
      const nl = buf.indexOf('\n')
      if (nl !== -1 && !settled) {
        try {
          const parsed = parseCLIResponse(JSON.parse(buf.slice(0, nl)))
          if (!parsed.ok) {
            settle({ ok: false, error: 'invalid response' })
          } else {
            settle({ ok: parsed.response.ok, ...(parsed.response.error ? { error: parsed.response.error } : {}) })
          }
        } catch {
          settle({ ok: false, error: 'invalid response' })
        }
      }
    })

    socket.on('error', (err) => {
      settle({ ok: false, error: err.message })
    })

    socket.on('end', () => {
      settle({ ok: false, error: buf ? 'incomplete response' : 'closed without response' })
    })
  })
}

// ---------------------------------------------------------------------------
// Socket discovery & communication
// ---------------------------------------------------------------------------

export function discoverSockets(): Record<string, string> {
  const channelsDir = join(homedir(), '.claude', 'channels')
  let names: string[] = []
  try { names = readdirSync(channelsDir) } catch {}
  const dirs = new Map([...names.map(n => [n, join(channelsDir, n)] as const), ...GATEWAY_PLATFORMS.map(p => [p, platformStateDir(p)] as const)])
  const found: Record<string, string> = {}
  for (const [name, dir] of dirs) {
    const sockPath = join(dir, 'daemon.sock')
    try { if (statSync(sockPath).isSocket()) found[name] = sockPath } catch {}
  }
  return found
}

/**
 * The daemon socket a command talks to: the one `--daemon` names; else the only one; else the one CHAT_PLATFORM names; else the only one not
 * `besideAnother`. A lone `besideAnother` one is refused while another that has run here (`hadDaemon`) is down, unless it is named. Throws with
 * the words to print. A daemon is found by its state dir's name, so CHAT_PLATFORM names only one called after its platform.
 */
export function pickSocket(discovered: Record<string, string>, daemonName: string | undefined, chatPlatform: string | undefined, hadDaemon: readonly string[] = []): string {
  const keys = Object.keys(discovered)
  const missing = (name: string) => new Error(`daemon "${name}" not found\ndiscovered: ${keys.join(', ') || '(none)'}`)

  if (daemonName) {
    if (discovered[daemonName]) return discovered[daemonName]
    throw missing(daemonName)
  }
  const besideAnother = (k: string) => isChatPlatform(k) && !!gatewayProfile(k).besideAnother
  if (keys.length === 1) {
    const [only] = keys, down = hadDaemon.filter(p => !besideAnother(p))
    if (besideAnother(only) && chatPlatform?.trim() !== only && down.length) throw new Error(`no ${down.join(' or ')} daemon is running, only ${only}\nto use it: --daemon ${only}, or CHAT_PLATFORM=${only}`)
    return discovered[only]
  }
  if (keys.length === 0) throw new Error('no running daemons found')

  const platform = chatPlatformOf(chatPlatform)
  if (platform) {
    if (discovered[platform]) return discovered[platform]
    throw missing(platform)
  }
  const meant = keys.filter(k => !besideAnother(k))
  if (meant.length === 1) return discovered[meant[0]]
  throw new Error(`multiple daemons found: ${keys.join(', ')}\nset CHAT_PLATFORM, or use --daemon <name> to select one`)
}

export function resolveSocket(daemonName?: string): string {
  try { return pickSocket(discoverSockets(), daemonName, process.env.CHAT_PLATFORM, GATEWAY_PLATFORMS.filter(p => existsSync(join(platformStateDir(p), 'daemon.alive')))) } catch (err) {
    console.error(`error: ${(err as Error).message}`)
    process.exit(1)
  }
}

/** A request that may spawn a session (creating a thread and a tmux session) outlasts the 10 s default. */
export const SPAWNING_REQUEST_TIMEOUT_MS = 60_000

/**
 * `timeoutMs`: how long to wait for the reply; a request that spawns a session needs more than the default.
 * Every request says who is calling (shared/caller.ts): the session's token, a session's environment without one, or nothing (the operator's shell).
 */
export function sendRequest(socketPath: string, request: CLIRequest, timeoutMs = 10_000): Promise<CLIResponse> {
  const caller = callerClaim(process.env)
  const payload: CLIRequest = caller ? { ...request, caller } : request
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath)
    let buf = ''
    const timeout = setTimeout(() => {
      socket.destroy()
      reject(new Error('connection timed out'))
    }, timeoutMs)

    socket.on('connect', () => {
      socket.write(JSON.stringify(payload) + '\n')
    })

    socket.on('data', (data: Buffer) => {
      buf += data.toString()
      const nl = buf.indexOf('\n')
      if (nl !== -1) {
        clearTimeout(timeout)
        const line = buf.slice(0, nl)
        socket.end()
        try {
          const parsed = parseCLIResponse(JSON.parse(line))
          if (!parsed.ok) {
            reject(new Error(`invalid response: ${line.slice(0, 200)}`))
          } else {
            resolve(parsed.response)
          }
        } catch {
          reject(new Error(`invalid response: ${line.slice(0, 200)}`))
        }
      }
    })

    socket.on('error', (err) => {
      clearTimeout(timeout)
      reject(new Error(`socket error: ${err.message}`))
    })

    socket.on('end', () => {
      clearTimeout(timeout)
      if (!buf.trim()) reject(new Error('daemon closed connection without response'))
    })
  })
}

// ---------------------------------------------------------------------------
// Output formatting
// ---------------------------------------------------------------------------

/** A held post, one line. */
const heldLine = (h: HeldEntry): string =>
  `${h.state}${h.late_by ? ` (late by ${h.late_by} min)` : ''}: ${h.key} → ${h.channel}:${h.thread_ts} at ${h.post_at}${h.ts ? `, ts ${h.ts}` : ''}${h.reason ? ` (${h.reason})` : ''}`

export function printResponse(response: CLIResponseView, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(response, null, 2))
    return
  }

  if (!response.ok) {
    console.error(`error: ${response.error}${response.result === 'deferred' ? ' [deferred]' : ''}`)
    process.exit(typeof response.exitCode === 'number' ? response.exitCode : 1)
  }

  const rawData = response.data
  const command = response.command

  if (!rawData) {
    console.log('ok')
    return
  }

  switch (command) {
    case 'list': {
      const items = rawData as Array<{
        status?: string
        name?: string
        description?: string
        ended_ago?: string
        thread_id?: string
        context?: string
        cpu?: string
        running_for?: string
      }>
      if (items.length === 0) { console.log('(none)'); return }
      for (const item of items) {
        if (item.status === 'ended') { console.log(`✕ ${item.name}  ${item.description ?? ''}  (ended ${item.ended_ago} ago · thread ${item.thread_id})`); continue }
        const status = item.status === 'disconnected' ? '○' : '●'
        const ctx = item.context ? ` [${item.context}]` : ''
        const cpu = item.cpu ? ` · ${item.cpu}` : ''
        console.log(`${status} ${item.name}  ${item.description ?? ''}  (${item.running_for}${ctx}${cpu})`)
      }
      return
    }
    case 'spawn': {
      const data = rawData as { name?: string; sessionId?: string; url?: string; idempotencyKey?: string }
      console.log(`spawned: ${data.name} (${data.sessionId})`)
      if (data.url) console.log(`thread:  ${data.url}`)
      if (data.idempotencyKey) console.log(`key:     ${data.idempotencyKey}`)
      return
    }
    case 'kill': {
      const data = rawData as { killed?: string; destroyed?: string; withdrew?: string; active_holds?: string }
      console.log(data.destroyed ? `destroyed: ${data.destroyed}` : `killed: ${data.killed}`)
      if (data.withdrew) console.log(data.withdrew); if (data.active_holds) console.log(data.active_holds)
      return
    }
    case 'relaunch': {
      const data = rawData as { relaunched?: string; as?: string; method?: string; waiting?: string }
      console.log(data.waiting ? `${data.waiting} is in a turn or owes a reply: it will be relaunched at its next quiet moment` : `relaunched: ${data.relaunched} as ${data.as} (${data.method})`)
      return
    }
    case 'disown': {
      const data = rawData as { disowned?: string; from?: string }
      console.log(`disowned: ${data.disowned}${data.from ? ` (was ${data.from}'s)` : ''}; it answers to the operator alone now`)
      return
    }
    case 'health': {
      const data = rawData as {
        sessions: { total: number; connected: number; disconnected: number }
        tmux: unknown
        idempotency: { active: number }
        loopLagMaxMs?: number
        loopLastStall?: { ms: number; at: string; cpuMs?: number; pageIns?: number; cause?: string }
        refusedLaunches?: Array<{ specialist: string; ageMin: number; why: string }>
        macosGate?: { allowed: boolean; specialists: string[]; version: string }
        slack?: SlackHealthView
        permissionGaps?: PermissionGap[]
        runs?: RunInProgress[]
        defaultModelProblems?: string[]
      }
      console.log(`sessions: ${data.sessions.total} (${data.sessions.connected} connected, ${data.sessions.disconnected} disconnected)`)
      console.log(`tmux: ${data.tmux}`)
      console.log(`idempotency: ${data.idempotency.active} active keys`)
      const s = data.loopLastStall
      if (data.loopLagMaxMs !== undefined) console.log(`event loop: worst lag ${data.loopLagMaxMs}ms since start${s ? `; last stall ${s.ms}ms${s.cpuMs === undefined ? '' : ` (${processUse(s.cpuMs, s.pageIns)})`} at ${s.at}${s.cause ? `: ${s.cause}` : ''}` : ''}`)
      for (const r of data.refusedLaunches ?? []) console.log(`restricted specialist ${r.specialist}: launch REFUSED ${r.ageMin} min ago (${r.why}) · fix: send it another message to start a fresh session; if it repeats, the cause is in the engine's launch record (Claude Code: its debug file), not hydra.toml`)
      if (data.macosGate) console.log(`${data.macosGate.allowed ? 'WARNING' : 'REFUSED'}: restricted specialist${data.macosGate.specialists.length > 1 ? 's' : ''} ${data.macosGate.specialists.join(', ')}: ${macosGateIssue(data.macosGate.version, data.macosGate.allowed)}`)
      if (data.slack) for (const line of slackHealthLines(data.slack)) console.log(line)
      for (const gap of data.permissionGaps ?? []) console.log(permissionGapLine(gap))
      for (const r of data.runs ?? []) console.log(`run in progress: ${describeRunInProgress(r)}`)
      for (const p of data.defaultModelProblems ?? []) console.log(`WARNING: ${p}`)
      return
    }
    case 'status': {
      const data = rawData as {
        name?: string; sessionId?: string; topic?: string; description?: string
        bridge?: string; tmux?: string; running_for?: string
        context?: string; cpu?: string; url?: string; origin?: string
      }
      console.log(`${data.name} (${data.sessionId})`)
      console.log(`  topic:   ${data.topic}`)
      if (data.description) console.log(`  desc:    ${data.description}`)
      console.log(`  bridge:  ${data.bridge}`)
      console.log(`  tmux:    ${data.tmux}`)
      console.log(`  uptime:  ${data.running_for}`)
      if (data.context) console.log(`  context: ${data.context}`)
      if (data.cpu) console.log(`  cpu:     ${data.cpu}`)
      if (data.url) console.log(`  url:     ${data.url}`)
      if (data.origin) console.log(`  origin:  ${data.origin}`)
      return
    }
    case 'clear-key': {
      const data = rawData as { cleared?: unknown }
      console.log(`cleared: ${data.cleared}`)
      return
    }
    case 'deliver': {
      const data = rawData as { status?: string; sessionName?: string; proof?: string; target?: string; permalink?: string; broadcast?: true; bound?: string }
      // Into a Slack conversation: the post's link (posted now; a post found by its key is exit 2), whether it is in the channel too, and what --bind did.
      if (data.permalink) {
        console.log(`posted: ${data.permalink}`)
        if (data.broadcast) console.log('also sent to the channel')
        if (data.bound) console.log(`bound: ${data.bound}`)
        return
      }
      console.log(`${data.status}: ${data.sessionName} (${data.proof})`)
      if (data.target) console.log(`delivers to ${data.target}`)
      return
    }
    case 'held': {
      // A held post (`--at`), the caller's held posts (`--held`), or one cancelled (`--cancel`): a line each.
      const data = rawData as { held?: HeldEntry; heldPosts?: HeldEntry[]; cancelled?: HeldEntry }
      if (data.cancelled) console.log(`cancelled: ${heldLine(data.cancelled)}`)
      else if (data.heldPosts) { for (const h of data.heldPosts) console.log(heldLine(h)); if (!data.heldPosts.length) console.log('no held posts') }
      else if (data.held) console.log(heldLine(data.held))
      return
    }
    case 'conversations': {
      // `entries` are the lines as fields, for --json: the text view stays the lines and health.
      const { entries: _, ...view } = rawData as Record<string, unknown>
      console.log(JSON.stringify(view, null, 2))
      return
    }
    default:
      console.log(JSON.stringify(rawData, null, 2))
  }
}

// ---------------------------------------------------------------------------
// Daemon env string builder
// ---------------------------------------------------------------------------

export function requireSpawnCwd(cfg: HydraConfig): void {
  if (!cfg.spawnCwdBlank) return
  console.error('error: SPAWN_CWD is set but empty — every spawn and worktree would resolve against the wrong root')
  console.error(`give it a value in ${join(cfg.stateDir, '.env')}, or unset it to fall back to ${homedir()}`)
  process.exit(1)
}

/**
 * The env a daemon's tmux session starts with. PATH leads with the pinned bun's directory, so `bun run daemon.ts`
 * and every bare `bun` the daemon starts in turn (bridges, job attempts) run the pin, whatever bun the caller ran.
 */
export function buildDaemonEnvs(cfg: HydraConfig, bun: { path: string; fallback?: string } = pinnedBun(cfg.hydraDir)): string {
  if (bun.fallback) {
    appendLog(cfg.daemonLog, bun.fallback)
    console.error(`warning: ${bun.fallback}`)
  }
  const envs = [
    `PATH=${shq(pathWithBun(bun.path))}`,
    `HYDRA_STATE_DIR=${shq(cfg.stateDir)}`,
    `SPAWN_CWD=${shq(cfg.spawnCwdBlank ? '' : cfg.spawnCwd)}`,
    `CHAT_PLATFORM=${shq(cfg.platform)}`,
    `CLAUDE_CONFIG_DIR=${shq(cfg.configDir)}`,
    // The daemon caps this file itself (observability.trimDaemonLog). Passing the
    // resolved path rather than letting the daemon re-derive it keeps one source of
    // truth with the `tee -a` target above — and the daemon truncates only a path it
    // was handed, never one it guessed.
    `HYDRA_LOG=${shq(cfg.daemonLog)}`,
    'HYDRA_AUTO_RECOVER=1',
  ]
  const model = process.env.HYDRA_MODEL?.trim()
  if (model) envs.push(`HYDRA_MODEL=${shq(model)}`)
  return envs.join(' ')
}

// ---------------------------------------------------------------------------
// The pinned bun
// ---------------------------------------------------------------------------

/** PATH with `bun`'s directory first. Each directory once: a restart asked for in chat passes the daemon's own PATH on, and `bun run` adds to it at every start. */
export function pathWithBun(bun: string): string {
  const path = process.env.PATH ?? ''
  if (!bun.includes('/')) return path
  return [...new Set([dirname(bun), ...path.split(':')])].join(':')
}

/** The bun version .tool-versions pins: the one file asdf, CI (setup-bun) and scripts/test.sh all read. */
export function pinnedBunVersion(hydraDir: string): string | null {
  try {
    return /^bun\s+(\S+)/m.exec(readFileSync(join(hydraDir, '.tool-versions'), 'utf8'))?.[1] ?? null
  } catch { return null }
}

export type BunIO = {
  version: string
  execPath: string
  asdfDir: string
  exists: (p: string) => boolean
  which: () => string | null
}

const bunIO = (): BunIO => ({
  version: Bun.version,
  execPath: process.execPath,
  asdfDir: process.env.ASDF_DATA_DIR || join(homedir(), '.asdf'),
  exists: existsSync,
  // Bun.which searches the PATH bun started with unless handed one, and resolveConfig edits process.env.PATH.
  which: () => Bun.which('bun', { PATH: process.env.PATH ?? '' }),
})

/**
 * The pinned bun's absolute path, for the daemon. Before, the daemon ran whichever bun led the caller's PATH, where
 * asdf had put the bun it chose by the caller's working directory: a restart typed outside the repo started the
 * daemon on the home directory's bun. When the pinned bun is not installed, the bun on PATH, with the reason in
 * `fallback`: a daemon on another bun beats no daemon.
 */
export function pinnedBun(hydraDir: string, io: BunIO = bunIO()): { path: string; fallback?: string } {
  const pin = pinnedBunVersion(hydraDir)
  if (pin && io.version === pin) return { path: io.execPath }
  const installed = pin ? join(io.asdfDir, 'installs', 'bun', pin, 'bin', 'bun') : null
  if (installed && io.exists(installed)) return { path: installed }
  const onPath = io.which() ?? 'bun'
  return {
    path: onPath,
    fallback: pin
      ? `bun ${pin} (.tool-versions) is not installed, so the daemon runs ${onPath}; install it: asdf install bun ${pin}`
      : `.tool-versions pins no bun, so the daemon runs ${onPath}`,
  }
}

type AppHealthView = { name?: string; state: string; downMin: number | null; lastActivityAgeMin: number | null; catchUp: { ok: boolean; ageMin: number; reason?: string } | null; missingScopes?: { option: string; any: string[] }[] | null; tokens?: { ok: boolean; why?: string }; probeError?: string; eventsOff?: boolean; connectionCount?: { count: number; ageMin: number; sure: boolean } | null }
type SlackHealthView = { listener?: AppHealthView; apps?: Record<string, AppHealthView>; conversations: number; readAsOperator: number; owed: number; oldestOwedAgeMin: number | null; owedLate?: { conversation: string; to?: string; count: number; oldestAgeMin: number; cause: string }[]; owedLateAfterMin?: number }

/**
 * `hydra health`'s Slack lines: one for the whole, as it always was, when the only app is `default`; with several (or one that
 * is not `default`), a header and a line for each app, with its name: connection, last event, catch-up and scope status.
 */
export function slackHealthLines(s: SlackHealthView): string[] {
  const catchUpOf = (l: AppHealthView | undefined) => l?.catchUp ? ` · catch-up ${l.catchUp.ok ? 'ok' : `failing (${l.catchUp.reason ?? 'see log'})`} ${l.catchUp.ageMin} min ago` : ''
  const stateOf = (l: AppHealthView | undefined) => !l ? 'off' : l.state === 'up' ? 'up' : `${l.state}${l.downMin !== null ? ` ${l.downMin} min` : ''}`
  // Said beside the catch-up it explains: messages still arrive, only through catch-up.
  const eventsOffOf = (l: AppHealthView | undefined) => l?.eventsOff ? ' · live events probably off: turn Enable Events back on' : ''
  const countOf = (l: AppHealthView | undefined) => l?.connectionCount ? ` · Slack counts ${l.connectionCount.count} connection${l.connectionCount.count === 1 ? '' : 's'}, ${l.connectionCount.ageMin} min ago${l.connectionCount.sure ? '' : ` ${UNSURE_COUNT}`}` : ''
  const asOperator = s.readAsOperator ? ` (${s.readAsOperator} read as the operator)` : ''
  const owed = s.owed ? `${s.owed} owed, oldest ${s.oldestOwedAgeMin} min` : '0 owed'
  const conversations = `${s.conversations} conversation${s.conversations === 1 ? '' : 's'}${asOperator} · ${owed}`
  // What to do, said with the fact: Slack's reason names the scope; the fix is the manifest and a reinstall.
  const unreadable = (a: AppHealthView, id: string) => a.probeError ? [`membership unreadable (${a.probeError}) · fix: add the scope Slack names (hydra slack manifest ${id}), reinstall`] : []
  const late = (s.owedLate ?? []).map(o => `  owed ${o.count} to ${o.to ?? 'no target'} in ${o.conversation}, oldest ${o.oldestAgeMin} min (past ${s.owedLateAfterMin ?? '?'} min): ${o.cause}`)
  const ids = Object.keys(s.apps ?? {})
  if (ids.length <= 1 && (ids.length === 0 || ids[0] === 'default')) {
    const l = s.listener
    const lacks = l?.missingScopes?.length ? ` · missing ${l.missingScopes.map(m => `${m.any.join(' or ')} (${m.option})`).join('; ')}` : ''
    return [`slack connector: ${stateOf(l)}${catchUpOf(l)}${eventsOffOf(l)}${countOf(l)} · ${conversations}${lacks}`, ...(l ? unreadable(l, 'default').map(x => `  ${l.name ?? 'default'}: ${x}`) : []), ...late]
  }
  const lines = [`slack connector: ${ids.length} app${ids.length === 1 ? '' : 's'} · ${conversations}`]
  for (const id of ids) {
    const a = s.apps![id]
    const parts = a.tokens && !a.tokens.ok ? [`off · ${a.tokens.why}`] : [
      stateOf(a),
      ...(a.lastActivityAgeMin !== null ? [`last event ${a.lastActivityAgeMin} min ago`] : []),
      catchUpOf(a).replace(/^ · /, '') || 'catch-up not yet run',
      ...[eventsOffOf(a), countOf(a)].filter(Boolean).map(x => x.replace(/^ · /, '')),
      a.missingScopes === null || a.missingScopes === undefined ? 'scopes unchecked' : a.missingScopes.length ? `missing ${a.missingScopes.map(m => `${m.any.join(' or ')} (${m.option})`).join('; ')}` : 'scopes ok',
      ...unreadable(a, id),
    ]
    lines.push(`  ${a.name ?? id}: ${parts.join(' · ')}`)
  }
  return [...lines, ...late]
}

/** The chat platform a state dir belongs to: the one named, else the one the dir is called, else what the caller resolved (`cfg.platform`), else CHAT_PLATFORM. */
export function statePlatform(stateDir: string, explicit?: string, resolved?: string): ChatPlatform {
  const platform = explicit ?? (isChatPlatform(basename(stateDir)) ? basename(stateDir) : resolved ?? process.env.CHAT_PLATFORM ?? '')
  return isChatPlatform(platform) ? platform : 'discord'
}
