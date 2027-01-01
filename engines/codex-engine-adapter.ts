// engines/codex-engine-adapter.ts
//
// Codex engine adapter — a TUI in tmux, matching engines/agy-engine.ts and engines/omp-engine.ts, so the operator can
// attach and work in the session. Inbound messages are bracketed-pasted into the pane (codex steers mid-turn pastes into
// the active turn). Hydra tools reach the model through codex-mcp-server.ts configured in per-session CODEX_HOME.
// Hooks (codex-hook.ts) record session state; the rollout JSONL owns turn completion, answers, and token counts.

import { engineCommand } from './engine-program.js'
import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { codexSpawnEnv } from '../shared/spawn-env.js'
import type { SessionInfo, SessionRegistry } from '../sessions/registry.js'
import type {
  BlockingState, ContextUsage, DeliveryResult, EngineAdapter,
  LaunchInput, LaunchResult, LogRecord, Notification,
  RecoveryPlan, RecoverySource, ResumeContinuation, StopResult, Turn,
} from './engine-adapter.js'
import { hosts } from '../infra/host/pool.js'
import { LOCAL_HOST, type SessionLiveness } from '../shared/host-protocol.js'
import { CLAUDE_WORKING_SILENCE_S, type ClaudeEngine } from './claude-engine.js'
import { PLATFORM, SOCK_PATH, SPAWN_LOGS_DIR, drawsPlan } from '../infra/config.js'
import { removeSpawnPrompt, removeTokenFiles, shq, writeSessionToken, writeSpawnPrompt } from '../infra/launch-files.js'
import { tmuxSync, tmuxWindowActivity } from '../infra/tmux.js'
import { exactTarget } from '../infra/tmux-target.js'
import { decisionsEnabled } from '../infra/hydra-config.js'
import { codexRoot } from '../shared/constants.js'
import { SESSION_TOKEN_VAR } from '../shared/caller.js'
import { replyContextLine } from '../shared/reply-context.js'
import { withRaisedFdLimit } from '../shared/spawn-env.js'
import type { CodexPiggyback } from '../sessions/codex-piggyback.js'
import { readCodexChat } from './codex-chat.js'
import { CODEX_HOOK_EVENTS } from './codex-events.js'
import { escape, formatCodexPaste } from './codex-mark.js'
import { codexContextUsage, codexContextUsageAtPath, codexLastTurn, findRollout } from './codex-rollout.js'
import { codexHookState, codexState, codexStateDir, codexStateFile, codexTurn } from './codex-session.js'
import { PanePaster } from './tmux-paste.js'

/** Per-session CODEX_HOME directory under `codexRoot()`. */
export function codexHomeDir(homeName: string): string {
  return join(codexRoot(), `hydra-${homeName}`)
}

const codexPidPath = (homeName: string): string => join(codexHomeDir(homeName), 'hydra-app-server.pid')

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function listProcessLines(): string[] {
  try {
    return execFileSync('ps', ['eww', '-A', '-o', 'pid=,command='], { encoding: 'utf8', timeout: 5_000, killSignal: 'SIGKILL' }).split('\n')
  } catch { return [] }
}

/** Stop any legacy detached `codex app-server` left behind by a pre-switch build for this CODEX_HOME. */
export function stopOldCodexAppServer(homeName: string, psLines?: readonly string[]): boolean {
  const home = codexHomeDir(homeName)
  const homeRe = new RegExp(`(?:^|\\s)CODEX_HOME=${escapeRegExp(home)}(?:\\s|$)`)
  let killed = false
  const pidPath = codexPidPath(homeName)
  if (existsSync(pidPath)) {
    const pid = Number.parseInt(readFileSync(pidPath, 'utf8').trim(), 10)
    try { unlinkSync(pidPath) } catch {}
    if (Number.isSafeInteger(pid) && pid > 1) {
      try {
        const command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 2_000, killSignal: 'SIGKILL' })
        if (command.includes('codex') && command.includes('app-server')) {
          process.kill(pid, 'SIGTERM')
          killed = true
        }
      } catch {}
    }
  }
  const lines = psLines ?? listProcessLines()
  for (const line of lines) {
    if (!line.includes('codex') || !line.includes('app-server') || !homeRe.test(line)) continue
    const orphanPid = Number.parseInt(line.trim(), 10)
    if (!Number.isSafeInteger(orphanPid) || orphanPid <= 1) continue
    try {
      process.kill(orphanPid, 'SIGTERM')
      process.stderr.write(`daemon: killed legacy codex app-server PID=${orphanPid} for ${homeName}\n`)
      killed = true
    } catch {}
  }
  return killed
}

function hasHydraAnchorWindow(tmuxName: string): boolean {
  try {
    const out = tmuxSync(['list-windows', '-t', exactTarget(tmuxName), '-F', '#{window_name}'], { timeout: 2_000 })
    return String(out).split('\n').some(w => w.trim() === 'hydra-anchor')
  } catch { return false }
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

function registerCodexConfig(homeDir: string, sessionId: string, tmuxName: string, plan: boolean): void {
  if (process.env.NODE_ENV === 'test') throw new Error('refusing to run a real `codex mcp add` under bun test — give the adapter a fake config registrar')
  try {
    execFileSync('bash', ['-c', [
      `mkdir -p ${shq(homeDir)}`,
      `ln -sf ${shq(join(codexRoot(), 'auth.json'))} ${shq(homeDir)}/auth.json`,
      `{ CODEX_HOME=${shq(homeDir)} ${shq(engineCommand('codex')!)} mcp remove hydra 2>/dev/null; CODEX_HOME=${shq(homeDir)} ${shq(engineCommand('codex')!)} mcp add hydra --env DAEMON_SOCK=${shq(SOCK_PATH)} --env HYDRA_SESSION_ID=${shq(sessionId)}${decisionsEnabled() ? ' --env HYDRA_DECISIONS=1' : ''}${plan ? ' --env HYDRA_PLAN=1' : ''} -- bun ${shq(CODEX_MCP_SERVER)}; }`,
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
 * being replaced (or the resumed session itself) that already owns that home, if any. Pure.
 */
export function resumeHomeOwner(records: Iterable<SessionInfo>, resumeCodex: { homeName: string }, replacing: string | undefined, selfId?: string): SessionInfo | undefined {
  const home = resumeCodex.homeName
  return [...records].find(s => s.sessionId !== replacing && s.sessionId !== selfId && s.engine === 'codex' && (s.codexHomeName ?? s.tmuxName) === home)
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
  constructor(
    private readonly claude: ClaudeEngine,
    private readonly piggyback: CodexPiggyback,
    private readonly registry: Pick<SessionRegistry, 'get' | 'values'>,
    private readonly installer: typeof codexConfigInstaller = codexConfigInstaller,
    timing: { pollMs?: number } = {},
    private readonly onLegacyRetire?: (record: SessionInfo) => void,
  ) {
    this.paster = new PanePaster('codex', timing)
  }

  /** On boot, retire any pre-switch app-server session (stop detached process, kill sleeping hydra-anchor, mark dead via markDead). */
  async start(records: readonly SessionInfo[]): Promise<void> {
    const candidates = records.filter(r => !codexHookState(r.sessionId))
    if (!candidates.length) return
    const psLines = listProcessLines()
    for (const record of candidates) {
      const homeName = record.codexHomeName ?? record.tmuxName
      const stoppedProc = stopOldCodexAppServer(homeName, psLines)
      const hasAnchor = hosts.of(record) === hosts.local && hasHydraAnchorWindow(record.tmuxName)
      if (!stoppedProc && !hasAnchor) continue
      if (hasAnchor) await hosts.of(record).stop(record.tmuxName).catch(() => {})
      this.onLegacyRetire?.(record)
      process.stderr.write(`daemon: retired legacy app-server codex session ${record.tmuxName} (type resume to continue in tmux)\n`)
    }
  }

  // Prefer the hook's live state; fall back to registry codexThreadId/codexHomeName for pre-switch history.
  private rolloutPathOf(record: Pick<SessionInfo, 'sessionId' | 'codexThreadId' | 'codexHomeName' | 'tmuxName'>): string | undefined {
    const state = codexHookState(record.sessionId)
    if (state?.transcriptPath) return state.transcriptPath
    return record.codexThreadId ? findRollout(codexHomeDir(record.codexHomeName ?? record.tmuxName), record.codexThreadId) : undefined
  }

  chat(record: Parameters<NonNullable<EngineAdapter['chat']>>[0], chatId: string) {
    const path = this.rolloutPathOf(record)
    return path ? readCodexChat(path, chatId) : null
  }

  closingTurn(record: LogRecord, chatId: string) {
    return this.chat(record, chatId)?.closing ?? null
  }

  logPath(record: Pick<SessionInfo, 'sessionId' | 'codexThreadId' | 'codexHomeName' | 'tmuxName'>): string | undefined {
    return this.rolloutPathOf(record)
  }

  conversationNow(info: Pick<SessionInfo, 'tmuxName' | 'host'>): string | undefined {
    const host = info.host ?? LOCAL_HOST
    const rec = [...this.registry.values()].find(s => s.engine === 'codex' && (s.host ?? LOCAL_HOST) === host && s.tmuxName === info.tmuxName && this.liveness(s) === 'alive')
    return rec ? (codexHookState(rec.sessionId)?.threadId ?? rec.codexThreadId) : undefined
  }

  conversationOfSession(sessionId: string): string | undefined {
    return codexHookState(sessionId)?.threadId
  }

  resumeHome(resume: ResumeContinuation) {
    let home: string | undefined
    let selfId: string | undefined
    if (resume.kind === 'resume-codex') home = resume.homeName
    else if (resume.kind === 'resume-session') {
      selfId = resume.fromSessionId
      const prior = codexHookState(selfId)
      const prevRec = this.registry.get(selfId)
      home = prior?.homeName ?? prevRec?.codexHomeName ?? prevRec?.tmuxName
    }
    if (!home) return undefined
    return {
      key: home,
      label: `codex home ${home}`,
      owner: (records: Iterable<SessionInfo>, replacing: string | undefined) => resumeHomeOwner(records, { homeName: home }, replacing, selfId),
    }
  }

  turnEndedAt(info: Pick<SessionInfo, 'sessionId'>): number | undefined {
    const state = codexState(info.sessionId)
    if (state) return state.live === 'idle' ? state.endedAt : undefined
    const s = this.registry.get(info.sessionId)
    const last = s?.codexThreadId ? codexLastTurn(codexHomeDir(s.codexHomeName ?? s.tmuxName), s.codexThreadId) : null
    return last?.boundary === 'closed' ? last.at ?? undefined : undefined
  }

  // Post-switch sessions resume by sessionId (matching agy/omp: codexState owns threadId); pre-switch records with no
  // hook state file fall back to resume-codex using the stored codexThreadId / codexHomeName.
  recoveryPlan(src: RecoverySource): RecoveryPlan {
    if (src.sessionId && codexHookState(src.sessionId)?.threadId) {
      return { generic: true, resume: { kind: 'at-launch', resumeSession: { fromSessionId: src.sessionId } }, fork: null }
    }
    if (src.codexThreadId) {
      return {
        generic: true,
        resume: { kind: 'at-launch', resumeCodex: { threadId: src.codexThreadId, homeName: src.codexHomeName ?? src.tmuxName } },
        fork: null,
      }
    }
    return { generic: true, resume: null, fork: null }
  }

  async launch(input: LaunchInput): Promise<LaunchResult> {
    const { sessionId, tmuxName, model, prompt, continuation } = input
    if (continuation && continuation.kind !== 'resume-codex' && continuation.kind !== 'resume-session') {
      throw new Error(`codex engine: unsupported launch continuation "${continuation.kind}"`)
    }
    const resumeCodex = continuation?.kind === 'resume-codex' ? continuation : undefined
    const resumeSession = continuation?.kind === 'resume-session' ? continuation : undefined
    let threadId = resumeCodex?.threadId
    let codexHomeName = resumeCodex?.homeName ?? tmuxName
    if (resumeSession) {
      const prior = codexHookState(resumeSession.fromSessionId)
      if (!prior?.threadId) throw new Error(`codex session ${resumeSession.fromSessionId} has no conversation to resume`)
      const prevRec = this.registry.get(resumeSession.fromSessionId)
      threadId = prior.threadId
      codexHomeName = prior.homeName ?? prevRec?.codexHomeName ?? prevRec?.tmuxName ?? tmuxName
    }
    if (resumeCodex || resumeSession) {
      const home = this.resumeHome(resumeCodex ?? resumeSession!)
      const owner = home?.owner(this.registry.values(), input.replacingSessionId)
      if (owner) throw new Error(`${home!.label} is owned by ${owner.tmuxName} — cannot resume into it`)
      stopOldCodexAppServer(codexHomeName)
    }
    const homeDir = codexHomeDir(codexHomeName)

    this.installer.install(homeDir, sessionId, tmuxName, drawsPlan(input))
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
    } catch (err) {
      removeSpawnPrompt({ tmuxName, sessionId })
      removeTokenFiles({ tmuxName, sessionId })
      throw err
    }

    return {
      provider: 'codex',
      model: model ?? 'codex-default',
      identity: threadId
        ? { codexThreadId: threadId, codexHomeName }
        : (codexHomeName !== tmuxName ? { codexHomeName } : {}),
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
    const deliveryText = formatCodexPaste(prefixItems, text, meta, trailing)
    return this.paster.send(info, deliveryText, () => codexHookState(info.sessionId) !== null)
  }

  isConnected(info: SessionInfo): boolean { return this.claude.liveness(info) === 'alive' }
  async stop(info: SessionInfo): Promise<StopResult> {
    if (info.codexThreadId && !codexHookState(info.sessionId)) stopOldCodexAppServer(info.codexHomeName ?? info.tmuxName)
    const outcome = await hosts.of(info).stop(info.tmuxName)
    return outcome === 'stopped' ? { status: 'stopped' }
      : outcome === 'unreachable' ? { status: 'uncertain', reason: 'tmux not responding' }
      : { status: 'uncertain', reason: `tmux session ${info.tmuxName} is still running` }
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
    if (state?.transcriptPath) return codexContextUsageAtPath(state.transcriptPath)
    return info.codexThreadId ? codexContextUsage(codexHomeDir(info.codexHomeName ?? info.tmuxName), info.codexThreadId) : null
  }

  detectBlockingState(): BlockingState | null { return null }
}
