// engines/codex-engine-adapter.ts
//
// Codex engine adapter — a TUI in tmux, matching engines/agy-engine.ts and engines/omp-engine.ts, so the operator can
// attach and work in the session. Inbound messages are bracketed-pasted into the pane (codex steers mid-turn pastes into
// the active turn). Hydra tools reach the model through codex-mcp-server.ts configured in per-session CODEX_HOME.
// Hooks (codex-hook.ts) record session state; the rollout JSONL owns turn completion, answers, and token counts.

import { execFileSync, spawnSync } from 'child_process'
import { engineCommand, type ResolvedEngineProgram } from './engine-program.js'
import { mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { nowMs } from '../shared/clock.js'
import { codexSpawnEnv } from '../shared/spawn-env.js'
import type { SessionInfo, SessionRegistry } from '../sessions/registry.js'
import { UnconfirmedStopError, type BlockingState, type ContextUsage, type DeliveryResult, type EngineAdapter, type LaunchInput, type LaunchResult, type LogRecord, type Notification, type RecoveryPlan, type RecoverySource, type ResumeContinuation, type StopResult, type Turn } from './engine-adapter.js'
import { type SessionLiveness, type StopOutcome } from '../shared/host-protocol.js'
import { hosts } from '../infra/host/pool.js'
import { CLAUDE_WORKING_SILENCE_S, type ClaudeEngine } from './claude-engine.js'
import { PLATFORM, SOCK_PATH, SPAWN_LOGS_DIR, drawsPlan } from '../infra/config.js'
import { removeSpawnPrompt, removeTokenFiles, shq, writeSessionToken, writeSpawnPrompt } from '../infra/launch-files.js'
import { tmuxWindowActivity } from '../infra/tmux.js'
import { decisionsEnabled } from '../infra/hydra-config.js'
import { codexRoot } from '../shared/constants.js'
import { SESSION_TOKEN_VAR } from '../shared/caller.js'
import { replyContextLine } from '../shared/reply-context.js'
import { withRaisedFdLimit } from '../shared/spawn-env.js'
import type { CodexPiggyback } from '../sessions/codex-piggyback.js'
import { readCodexChat } from './codex-chat.js'
import { CODEX_HOOK_EVENTS } from './codex-events.js'
import { escape, formatCodexPaste } from './codex-mark.js'
import { codexContextUsageAtPath } from './codex-rollout.js'
import { codexHookState, codexState, codexStateDir, codexStateFile, codexTurn } from './codex-session.js'
import { PanePaster } from './tmux-paste.js'
import { LOCAL_HOST } from '../shared/host-protocol.js'

const uncertainStopReason = (tmuxName: string, outcome: Exclude<StopOutcome, 'stopped'>): string =>
  outcome === 'unreachable' ? 'tmux not responding' : `tmux session ${tmuxName} is still running`

/** Per-session CODEX_HOME directory under `codexRoot()`. */
export function codexHomeDir(homeName: string): string {
  return join(codexRoot(), `hydra-${homeName}`)
}

/** The stdio MCP server Codex runs for hydra tools; it sits beside this file. */
export const CODEX_MCP_SERVER = join(import.meta.dir, 'codex-mcp-server.ts')
/** The hook script Codex runs for session state; it sits beside this file. */
export const CODEX_HOOK = join(import.meta.dir, 'codex-hook.ts')

/** Write per-session CODEX_HOME/hooks.json registering codex-hook.ts (events owned by CODEX_HOOK_EVENTS). */
export function writeCodexHooks(homeDir: string): void {
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  const hooks: Record<string, { hooks: { type: 'command'; command: string }[] }[]> = {}
  for (const event of CODEX_HOOK_EVENTS) {
    hooks[event] = [{ hooks: [{ type: 'command', command: `bun ${shq(CODEX_HOOK)} ${event}` }] }]
  }
  const path = join(homeDir, 'hooks.json')
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ hooks }, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, path)
}

const NO_DAEMON_CACHE_TTL_MS = 60_000
const RESUME_HOOK_TIMEOUT_MS = 15_000
const NO_DAEMON_FLAG_RE = /^\s*(?:-\w,\s*)?--no-daemon(?:\s|,|$)/m
const noDaemonCache = new Map<string, { versionKey: string; at: number; result: { readonly refusal: string; readonly transient?: true } | undefined }>()
/**
 * Check whether the resolved codex binary supports `--no-daemon`.
 * Caches passes, deterministic missing-flag refusals, and transient errors/timeouts for 60s (and by realpath + inode/mtime/size + panePath)
 * so hanging binaries never stall every retry and shim-based upgrades/downgrades recover without restart.
 */
export function codexNoDaemonRefusal(program: ResolvedEngineProgram): { readonly refusal: string; readonly transient?: true } | undefined {
  let versionKey: string
  let real: string
  try {
    real = realpathSync(program.resolved)
    const s = statSync(real)
    versionKey = `${s.ino}:${s.mtimeMs}:${s.size}:${program.panePath ?? ''}`
  } catch { return undefined }
  const now = nowMs()
  const cached = noDaemonCache.get(real)
  if (cached && cached.versionKey === versionKey && now - cached.at < NO_DAEMON_CACHE_TTL_MS) return cached.result
  const r = spawnSync(program.resolved, ['--help'], {
    encoding: 'utf8',
    env: program.panePath ? { ...codexSpawnEnv(), PATH: program.panePath } : codexSpawnEnv(),
    timeout: 2_000,
    killSignal: 'SIGKILL',
  })
  if ((r.error as { code?: string } | undefined)?.code === 'ENOENT') return undefined
  let result: { readonly refusal: string; readonly transient?: true } | undefined
  if (r.error) {
    result = { refusal: `codex CLI check (${real} --help) failed: ${r.error}`, transient: true }
  } else {
    const help = `${r.stdout ?? ''}\n${r.stderr ?? ''}`
    if (NO_DAEMON_FLAG_RE.test(help)) {
      result = undefined
    } else if (r.status !== 0) {
      result = { refusal: `codex CLI check (${real} --help) exited ${r.status}`, transient: true }
    } else {
      result = { refusal: `codex binary "${real}" does not support --no-daemon; upgrade codex CLI` }
    }
  }
  noDaemonCache.set(real, { versionKey, at: now, result })
  return result
}

function registerCodexConfig(homeDir: string, sessionId: string, tmuxName: string, plan: boolean, itemsApi = false): void {
  if (process.env.NODE_ENV === 'test') throw new Error('refusing to run a real `codex mcp add` under bun test — give the adapter a fake config registrar')
  try {
    execFileSync('bash', ['-c', [
      `mkdir -p ${shq(homeDir)}`,
      `ln -sf ${shq(join(codexRoot(), 'auth.json'))} ${shq(homeDir)}/auth.json`,
      `{ CODEX_HOME=${shq(homeDir)} ${shq(engineCommand('codex')!)} mcp remove hydra 2>/dev/null; CODEX_HOME=${shq(homeDir)} ${shq(engineCommand('codex')!)} mcp add hydra --env DAEMON_SOCK=${shq(SOCK_PATH)} --env HYDRA_SESSION_ID=${shq(sessionId)}${decisionsEnabled() ? ' --env HYDRA_DECISIONS=1' : ''}${plan ? ' --env HYDRA_PLAN=1' : ''}${itemsApi ? ' --env HYDRA_V5_API=1' : ''} -- bun ${shq(CODEX_MCP_SERVER)}; }`,
    ].join(' && ')], { stdio: 'pipe', env: codexSpawnEnv(), timeout: 15_000, killSignal: 'SIGKILL' })
  } catch (err) {
    process.stderr.write((err as { code?: string }).code === 'ETIMEDOUT'
      ? `daemon: codex MCP registration for ${tmuxName} timed out; codex may still be finishing it\n`
      : `daemon: codex MCP registration failed for ${tmuxName}: ${err}\n`)
  }
  writeCodexHooks(homeDir)
}

/** Injectable side effect of launch so tests never touch ~/.codex or spawn real `codex mcp add`. */
export const codexConfigInstaller = { install: registerCodexConfig }

/**
 * A Codex resume adopts the original CODEX_HOME: the record other than the one
 * being replaced (or the dead session being resumed) that already owns that home, if any. Pure.
 */
export function resumeHomeOwner(records: Iterable<SessionInfo>, resumeCodex: { homeName: string }, replacing: string | undefined, selfId?: string): SessionInfo | undefined {
  const home = resumeCodex.homeName
  return [...records].find(s => s.sessionId !== replacing && !(s.sessionId === selfId && s.deadAt) && s.engine === 'codex' && (s.codexHomeName ?? s.tmuxName) === home)
}

/** Command-line arguments for launching interactive Codex in tmux. `resume <id>` must precede flags (codex-cli 0.162.0). */
export function codexLaunchArgs(opts: { model?: string; promptRef?: string; threadId?: string }): string[] {
  const codex = engineCommand('codex')!
  return [
    codex,
    ...(opts.threadId ? ['resume', shq(opts.threadId)] : []),
    ...(opts.model ? ['-m', shq(opts.model)] : []),
    '--dangerously-bypass-approvals-and-sandbox',
    '--dangerously-bypass-hook-trust',
    '--no-daemon',
    '-c', shq(`mcp_servers.hydra.env_vars=[${JSON.stringify(SESSION_TOKEN_VAR)}]`),
    ...(opts.promptRef ? [opts.promptRef] : []),
  ]
}

export class CodexEngineAdapter implements EngineAdapter {
  readonly provider = 'codex' as const
  readonly channel = 'engine' as const
  readonly conversationField = 'codexThreadId' as const
  private readonly paster: PanePaster
  private readonly pollMs: number
  private readonly resumeStartMs: number
  constructor(
    private readonly claude: ClaudeEngine,
    private readonly piggyback: CodexPiggyback,
    private readonly registry: Pick<SessionRegistry, 'get' | 'values'>,
    private readonly installer: typeof codexConfigInstaller = codexConfigInstaller,
    timing: { pollMs?: number; resumeStartMs?: number } = {},
  ) {
    this.paster = new PanePaster('codex', timing)
    this.pollMs = timing.pollMs ?? 100
    this.resumeStartMs = timing.resumeStartMs ?? RESUME_HOOK_TIMEOUT_MS
  }

  async start(): Promise<void> {}

  private rolloutPathOf(record: Pick<SessionInfo, 'sessionId'>): string | undefined {
    return codexHookState(record.sessionId)?.transcriptPath
  }

  chat(record: Parameters<NonNullable<EngineAdapter['chat']>>[0], chatId: string) {
    const path = this.rolloutPathOf(record)
    return path ? readCodexChat(path, chatId) : null
  }

  closingTurn(record: LogRecord, chatId: string) {
    return this.chat(record, chatId)?.closing ?? null
  }

  logPath(record: Pick<SessionInfo, 'sessionId'>): string | undefined {
    return this.rolloutPathOf(record)
  }

  conversationNow(info: Pick<SessionInfo, 'tmuxName' | 'host'>): string | undefined {
    const host = info.host ?? LOCAL_HOST
    const rec = [...this.registry.values()].find(s => s.engine === 'codex' && (s.host ?? LOCAL_HOST) === host && s.tmuxName === info.tmuxName && this.liveness(s) === 'alive')
    return rec ? codexHookState(rec.sessionId)?.threadId : undefined
  }

  conversationOfSession(sessionId: string): string | undefined {
    return codexHookState(sessionId)?.threadId
  }

  preflight(program: ResolvedEngineProgram): { readonly refusal: string; readonly transient?: true } | undefined {
    return codexNoDaemonRefusal(program)
  }

  resumeHome(resume: ResumeContinuation) {
    if (resume.kind !== 'resume-session') return undefined
    const selfId = resume.fromSessionId
    const prior = codexHookState(selfId)
    const prevRec = this.registry.get(selfId)
    const home = prior?.homeName ?? prevRec?.codexHomeName ?? prevRec?.tmuxName
    if (!home) return undefined
    return {
      key: home,
      label: `codex home ${home}`,
      owner: (records: Iterable<SessionInfo>, replacing: string | undefined) => resumeHomeOwner(records, { homeName: home }, replacing, selfId),
    }
  }

  turnEndedAt(info: Pick<SessionInfo, 'sessionId'>): number | undefined {
    const state = codexState(info.sessionId)
    return state?.live === 'idle' ? state.endedAt : undefined
  }

  // Hook state is the single owner of threadId and homeName (launch() waits for the first hook event on resume before returning).
  recoveryPlan(src: RecoverySource): RecoveryPlan {
    return {
      generic: true,
      resume: src.sessionId && codexHookState(src.sessionId)?.threadId ? { kind: 'at-launch', resumeSession: { fromSessionId: src.sessionId } } : null,
      fork: null,
    }
  }

  private async stopAndThrow(input: LaunchInput, message: string): Promise<never> {
    let reason: string | undefined
    try {
      const outcome = await hosts.of(input).stop(input.tmuxName)
      if (outcome !== 'stopped') reason = uncertainStopReason(input.tmuxName, outcome)
    } catch (err) {
      reason = String(err)
    }
    if (reason !== undefined) {
      process.stderr.write(`daemon: codex resume stop for ${input.tmuxName} unconfirmed (${message}): ${reason}\n`)
      throw new UnconfirmedStopError(`${message} (stop unconfirmed: ${reason})`, { tmuxName: input.tmuxName, host: input.host })
    }
    throw new Error(message)
  }

  /** Wait until a resumed Codex writes its first hook event for `expectedThreadId`, or fail if the pane exits, switches thread, or times out. */
  private async waitForResumeHook(input: LaunchInput, expectedThreadId: string): Promise<void> {
    const deadline = nowMs() + this.resumeStartMs
    for (;;) {
      const hook = codexHookState(input.sessionId)
      if (hook) {
        if (hook.threadId !== expectedThreadId) {
          await this.stopAndThrow(input, `codex resume for ${input.tmuxName} opened thread ${hook.threadId} instead of ${expectedThreadId}`)
        }
        return
      }
      if (this.claude.liveness({ tmuxName: input.tmuxName, host: input.host }) === 'dead') {
        throw new Error(`codex resume for ${input.tmuxName} exited before reporting a session`)
      }
      if (nowMs() >= deadline) {
        await this.stopAndThrow(input, `codex resume for ${input.tmuxName} did not report a session within ${Math.round(this.resumeStartMs / 1000)}s`)
      }
      await Bun.sleep(this.pollMs)
    }
  }

  async launch(input: LaunchInput): Promise<LaunchResult> {
    const { sessionId, tmuxName, model, prompt, continuation } = input
    if (continuation && continuation.kind !== 'resume-session') {
      throw new Error(`codex engine: unsupported launch continuation "${continuation.kind}"`)
    }
    let threadId: string | undefined
    let codexHomeName = tmuxName
    if (continuation) {
      const prior = codexHookState(continuation.fromSessionId)
      if (!prior?.threadId) throw new Error(`codex session ${continuation.fromSessionId} has no conversation to resume`)
      threadId = prior.threadId
      codexHomeName = prior.homeName ?? tmuxName
      const home = this.resumeHome(continuation)
      const owner = home?.owner(this.registry.values(), input.replacingSessionId)
      if (owner) throw new Error(`${home!.label} is owned by ${owner.tmuxName} — cannot resume into it`)
    }
    const homeDir = codexHomeDir(codexHomeName)

    this.installer.install(homeDir, sessionId, tmuxName, drawsPlan(input), input.itemsApi)
    mkdirSync(codexStateDir(), { recursive: true, mode: 0o700 })
    rmSync(codexStateFile(sessionId), { force: true })   // a relaunch of this session id starts with no word from codex
    mkdirSync(SPAWN_LOGS_DIR, { recursive: true, mode: 0o700 })
    const stderrLog = join(SPAWN_LOGS_DIR, `stderr-${tmuxName}-${sessionId}.log`)

    let promptFile: ReturnType<typeof writeSpawnPrompt> | null = null
    let tokenFile: ReturnType<typeof writeSessionToken> | null = null
    try {
      if (prompt) promptFile = writeSpawnPrompt(tmuxName, sessionId, prompt)
      if (input.sessionToken) tokenFile = writeSessionToken(tmuxName, sessionId, input.sessionToken)
    } catch (err) {
      removeSpawnPrompt({ tmuxName, sessionId })
      removeTokenFiles({ tmuxName, sessionId })
      throw err
    }

    const args = codexLaunchArgs({ model, promptRef: promptFile?.ref, threadId })
    const inner = [
      `cd ${shq(input.cwd)}`,
      `export CODEX_HOME=${shq(homeDir)}`,
      `export HYDRA_CODEX_HOME_NAME=${shq(codexHomeName)}`,
      `export HYDRA_SESSION_ID=${shq(sessionId)}`,
      `export HYDRA_SESSION_NAME=${shq(tmuxName)}`,
      ...(decisionsEnabled() ? ['export HYDRA_DECISIONS=1'] : []),
      ...(drawsPlan(input) ? ['export HYDRA_PLAN=1'] : []),
      ...(input.itemsApi ? ['export HYDRA_V5_API=1'] : []),
      `export HYDRA_THREAD_ID=${shq(input.threadId ?? '')}`,
      `export HYDRA_SESSION_TYPE=${shq(input.sessionType ?? '')}`,
      `export DAEMON_SOCK=${shq(SOCK_PATH)}`,
      `export CHAT_PLATFORM=${shq(PLATFORM)}`,
      `export HYDRA_CODEX_STATE=${shq(codexStateFile(sessionId))}`,
      ...(tokenFile ? [tokenFile.load] : []),
      ...(promptFile ? [promptFile.load] : []),
      `unset HYDRA_ROLE CLAUDE_CONFIG_DIR`,
      `${args.join(' ')} 2>>${shq(stderrLog)}`,
    ].join(' && ')

    try {
      await hosts.of(input).start({ tmuxName, command: withRaisedFdLimit(inner) })
      if (continuation) await this.waitForResumeHook(input, threadId!)
    } catch (err) {
      removeSpawnPrompt({ tmuxName, sessionId })
      removeTokenFiles({ tmuxName, sessionId })
      throw err
    }

    return {
      provider: 'codex',
      model: model ?? 'codex-default',
      identity: codexHomeName !== tmuxName ? { codexHomeName } : {},
      stderrLogPath: stderrLog,
    }
  }

  // Every delivery is a priced turn, so the intents decide whether it gets one.
  deliver(info: SessionInfo, msg: Notification): Promise<DeliveryResult> {
    if (msg.optional === true) return Promise.resolve({ status: 'rejected', retryable: false, reason: 'optional delivery dropped for codex' })
    // Low-priority notices ride the next user-created turn (Sam, 2026-09-15).
    if (msg.lowPriority === true) {
      this.piggyback.buffer(info.sessionId, msg.content as string)
      return Promise.resolve({ status: 'accepted', via: 'piggyback-buffer' })
    }
    const text = typeof msg.content === 'string' && msg.content ? msg.content : undefined
    const prefix = text && msg.allowPiggyback === true ? this.piggyback.begin(info.sessionId) : undefined
    if (!prefix) return this.deliverTurn(info, msg)
    const sid = info.sessionId
    const finish = (result: DeliveryResult) => this.piggyback.finish(sid, prefix, result)
    try {
      return this.deliverTurn(info, msg, prefix.items)
        .then(finish, err => finish({ status: 'unknown', reason: String(err) }))
    } catch (err) {
      return Promise.resolve(finish({ status: 'unknown', reason: String(err) }))
    }
  }

  /** One turn's worth of delivery: bracketed paste + Enter via PanePaster (steers mid-turn). */
  deliverTurn(info: SessionInfo, msg: Notification, prefixItems: readonly string[] = []): Promise<DeliveryResult> {
    const text = msg.content
    if (typeof text !== 'string' || !text) return Promise.resolve({ status: 'rejected', retryable: false, reason: 'non-text content' })
    if (text === '[system] keepalive') return Promise.resolve({ status: 'rejected', retryable: false, reason: 'keepalive blocked for codex' })

    const meta = msg.meta
    const trailing: string[] = []
    const reply = meta ? replyContextLine(meta) : ''
    if (reply) trailing.push(`[${escape(reply)}]`)
    if (meta?.downloaded_files) trailing.push(`[attachments: ${escape(meta.downloaded_files)}]`)
    if (meta?.active_holds) trailing.push(`[system — active holds on this thread: ${escape(meta.active_holds)}]`)
    if (meta?.pending_waits) trailing.push(`[system — waits pending on this thread: ${escape(meta.pending_waits)}]`)
    if (meta?.open_items) trailing.push(`[system — open items on this thread: ${escape(meta.open_items)}]`)
    const deliveryText = formatCodexPaste(prefixItems, text, meta, trailing)
    return this.paster.send(info, deliveryText, () => codexHookState(info.sessionId) !== null)
  }

  isConnected(info: SessionInfo): boolean { return this.claude.liveness(info) === 'alive' }
  async stop(info: SessionInfo): Promise<StopResult> {
    const outcome = await hosts.of(info).stop(info.tmuxName)
    return outcome === 'stopped' ? { status: 'stopped' } : { status: 'uncertain', reason: uncertainStopReason(info.tmuxName, outcome) }
  }
  liveness(info: SessionInfo): SessionLiveness { return this.claude.liveness(info) }
  peek(info: SessionInfo, lines?: number): Promise<string> { return this.claude.peek(info, lines) }
  surface(info: SessionInfo): string | null { return this.claude.surface(info) }
  sendKeys(info: SessionInfo, keys: string, opts?: { raw?: boolean; trailingKey?: string }) { return this.claude.sendKeys(info, keys, opts) }
  interrupt(info: SessionInfo): Promise<void> { return this.claude.interrupt(info) }

  turn(info: SessionInfo, sinceMs: number): Turn {
    const { state, complete, text } = codexTurn(info.sessionId, sinceMs)
    return {
      confirmedComplete: complete,
      answer: () => (complete && text?.trim() ? text : null),
      live: state ? state.live : null,
      workingSilenceLimitS: CLAUDE_WORKING_SILENCE_S,
      get activityAt() { try { return tmuxWindowActivity(info.tmuxName) } catch { return null } },
    }
  }

  usage(info: SessionInfo): ContextUsage | null {
    const state = codexHookState(info.sessionId)
    return state?.transcriptPath ? codexContextUsageAtPath(state.transcriptPath) : null
  }

  detectBlockingState(): BlockingState | null { return null }
}
