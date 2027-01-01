// engines/codex-engine-adapter.ts
//
// Codex engine adapter — a TUI in tmux, matching engines/agy-engine.ts and engines/omp-engine.ts, so the operator can
// attach and work in the session. Inbound messages are bracketed-pasted into the pane (codex steers mid-turn pastes into
// the active turn). Hydra tools reach the model through codex-mcp-server.ts configured in per-session CODEX_HOME.
// Hooks (codex-hook.ts) record session state; the rollout JSONL owns turn completion, answers, and token counts.

import { engineCommand } from './engine-program.js'
import { execFileSync } from 'child_process'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { codexSpawnEnv } from '../shared/spawn-env.js'
import type { SessionInfo, SessionRegistry } from '../sessions/registry.js'
import type {
  BlockingState, ContextUsage, DeliveryResult, EngineAdapter,
  LaunchInput, LaunchResult, LogRecord, Notification,
  RecoveryPlan, RecoverySource, StopResult, Turn,
} from './engine-adapter.js'
import { type SessionLiveness } from '../shared/host-protocol.js'
import { hosts } from '../infra/host/pool.js'
import { CLAUDE_WORKING_SILENCE_S, type ClaudeEngine } from './claude-engine.js'
import { FRESH_START_MS, PLATFORM, SOCK_PATH, SPAWN_LOGS_DIR, drawsPlan } from '../infra/config.js'
import { removeSpawnPrompt, removeTokenFiles, shq, writeSessionToken, writeSpawnPrompt } from '../infra/launch-files.js'
import { tmuxWindowActivity } from '../infra/tmux.js'
import { decisionsEnabled } from '../infra/hydra-config.js'
import { codexRoot } from '../shared/constants.js'
import { SESSION_TOKEN_VAR } from '../shared/caller.js'
import { replyContextLine } from '../shared/reply-context.js'
import { withRaisedFdLimit } from '../shared/spawn-env.js'
import { nowMs } from '../shared/clock.js'
import type { CodexPiggyback } from '../sessions/codex-piggyback.js'
import { readCodexChat } from './codex-chat.js'
import { escape, markForCodex } from './codex-mark.js'
import { codexContextUsage, codexContextUsageAtPath, codexLastTurn, findRollout } from './codex-rollout.js'
import { codexSnapshot, codexState, codexStateDir, codexStateFile } from './codex-session.js'

/** Per-session CODEX_HOME directory under `codexRoot()`. */
export function codexHomeDir(homeName: string): string {
  return join(codexRoot(), `hydra-${homeName}`)
}

/** The stdio MCP server Codex runs for hydra tools; it sits beside this file. */
export const CODEX_MCP_SERVER = join(import.meta.dir, 'codex-mcp-server.ts')
/** The hook script Codex runs for session state; it sits beside this file. */
export const CODEX_HOOK = join(import.meta.dir, 'codex-hook.ts')

const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'Stop'] as const
// A session still in FRESH_START_MS may be starting up: wait for its first hook event before pasting.
const READY_WAIT_MS = 60_000

/** Write per-session CODEX_HOME/hooks.json registering codex-hook.ts (PostToolUse is intentionally omitted). */
export function writeCodexHooks(homeDir: string): void {
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  const hooks: Record<string, { hooks: { type: 'command'; command: string }[] }[]> = {}
  for (const event of HOOK_EVENTS) {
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
 * being replaced that already owns that home, if any. Pure.
 */
export function resumeHomeOwner(records: Iterable<SessionInfo>, resumeCodex: { homeName: string }, replacing: string | undefined): SessionInfo | undefined {
  const home = resumeCodex.homeName
  return [...records].find(s => s.sessionId !== replacing && s.engine === 'codex' && (s.codexHomeName ?? s.tmuxName) === home)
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
  readonly conversationField = 'codexThreadId'
  constructor(
    private readonly claude: ClaudeEngine,
    private readonly piggyback: CodexPiggyback,
    private readonly registry: Pick<SessionRegistry, 'get' | 'values'>,
    private readonly installer: typeof codexConfigInstaller = codexConfigInstaller,
    private readonly timing: { pollMs?: number } = {},
  ) {}

  async start(): Promise<void> {}

  // Prefer the hook's live state; fall back to registry codexThreadId/codexHomeName for pre-switch history.
  private rolloutPathOf(record: Pick<SessionInfo, 'sessionId' | 'codexThreadId' | 'codexHomeName' | 'tmuxName'>): string | undefined {
    const state = codexState(record.sessionId)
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

  conversationNow(info: Pick<SessionInfo, 'tmuxName'>): string | undefined {
    const matches = [...this.registry.values()].filter(s => s.engine === 'codex' && s.tmuxName === info.tmuxName)
    const rec = matches.find(s => this.liveness(s) === 'alive') ?? matches[0]
    if (!rec) return undefined
    return codexState(rec.sessionId)?.threadId ?? rec.codexThreadId
  }

  turnEndedAt(info: Pick<SessionInfo, 'sessionId'>): number | undefined {
    const state = codexState(info.sessionId)
    if (state?.live === 'idle') return state.endedAt
    const s = this.registry.get(info.sessionId)
    const last = s?.codexThreadId ? codexLastTurn(codexHomeDir(s.codexHomeName ?? s.tmuxName), s.codexThreadId) : null
    return last?.boundary === 'closed' ? last.at ?? undefined : undefined
  }

  recoveryPlan(src: RecoverySource): RecoveryPlan {
    const threadId = (src.sessionId ? codexState(src.sessionId)?.threadId : undefined) ?? src.codexThreadId
    if (!threadId) return { generic: true, resume: null, fork: null }
    return {
      generic: true,
      resume: { kind: 'at-launch', resumeCodex: { threadId, homeName: src.codexHomeName ?? src.tmuxName } },
      fork: null,
    }
  }

  async launch(input: LaunchInput): Promise<LaunchResult> {
    const { sessionId, tmuxName, model, prompt, continuation } = input
    if (continuation && continuation.kind !== 'resume-codex') {
      throw new Error(`codex engine: unsupported launch continuation "${continuation.kind}"`)
    }
    const resumeCodex = continuation?.kind === 'resume-codex' ? continuation : undefined
    const codexHomeName = resumeCodex?.homeName ?? tmuxName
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

    const args = codexLaunchArgs({ model, promptRef: promptFile?.ref, threadId: resumeCodex?.threadId })
    const inner = [
      `cd ${shq(input.cwd)}`,
      `export CODEX_HOME=${shq(homeDir)}`,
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
      identity: resumeCodex ? { codexThreadId: resumeCodex.threadId, codexHomeName } : {},
      stderrLogPath: stderrLog,
    }
  }

  // Every delivery is a priced turn, so the intents decide whether it gets one.
  deliver(info: SessionInfo, raw: Notification): Promise<DeliveryResult> {
    const msg = typeof raw.content === 'string' && raw.content ? { ...raw, content: markForCodex(raw.content, raw.meta) } : raw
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
      return this.deliverTurn(info, { ...msg, content: `${prefix.items.join('\n\n')}\n\n---\n\n${text}` })
        .then(finish, err => finish({ status: 'unknown', reason: String(err) }))
    } catch (err) {
      return Promise.resolve(finish({ status: 'unknown', reason: String(err) }))
    }
  }

  // One message at a time per session: two pastes before the first Enter would land as one turn.
  private readonly sending = new Map<string, Promise<unknown>>()
  /** One turn's worth of delivery: bracketed paste + Enter, matching agy-engine.ts (steers mid-turn). */
  deliverTurn(info: SessionInfo, msg: Notification): Promise<DeliveryResult> {
    const run = (this.sending.get(info.sessionId) ?? Promise.resolve()).then(() => this.paste(info, msg))
    const tail = run.catch(() => {}).then(() => { if (this.sending.get(info.sessionId) === tail) this.sending.delete(info.sessionId) })
    this.sending.set(info.sessionId, tail)
    return run
  }

  private async paste(info: SessionInfo, msg: Notification): Promise<DeliveryResult> {
    const text = msg.content
    if (typeof text !== 'string' || !text) return { status: 'rejected', retryable: false, reason: 'non-text content' }
    if (text === '[system] keepalive') return { status: 'rejected', retryable: false, reason: 'keepalive blocked for codex' }

    let deliveryText = text
    const meta = msg.meta
    const reply = meta ? replyContextLine(meta) : ''
    if (reply) deliveryText += `\n\n[${escape(reply)}]`
    if (meta?.downloaded_files) deliveryText += `\n\n[attachments: ${escape(meta.downloaded_files)}]`
    if (meta?.active_holds) deliveryText += `\n\n[system — active holds on this thread: ${escape(meta.active_holds)}]`
    if (meta?.pending_waits) deliveryText += `\n\n[system — waits pending on this thread: ${escape(meta.pending_waits)}]`

    const pollMs = this.timing.pollMs ?? 250
    if (nowMs() - info.createdAt < FRESH_START_MS) {
      for (const start = nowMs(); codexState(info.sessionId) === null; await Bun.sleep(pollMs)) {
        if (nowMs() - start > READY_WAIT_MS) {
          return { status: 'rejected', retryable: true, reason: `${info.tmuxName} has not finished starting: codex has sent no first event` }
        }
      }
    }

    const host = hosts.of(info), target = { tmuxName: info.tmuxName }
    try {
      await host.interact(target, { kind: 'paste', text: deliveryText })
    } catch (err) {
      return { status: 'rejected', retryable: true, reason: `tmux paste into ${info.tmuxName} failed: ${err instanceof Error ? err.message : err}` }
    }
    // The text is in codex's input now: a failed Enter must not be retried as a whole message, or it would paste twice.
    try {
      await Bun.sleep(150)
      await host.interact(target, { kind: 'keys', keys: ['Enter'] })
    } catch (err) {
      return { status: 'rejected', retryable: false, mayHaveLanded: true, reason: `the message was pasted into ${info.tmuxName} but Enter failed: ${err instanceof Error ? err.message : err}` }
    }
    return { status: 'accepted', via: 'tmux-paste' }
  }

  isConnected(info: SessionInfo): boolean { return this.claude.liveness(info) === 'alive' }
  async stop(info: SessionInfo): Promise<StopResult> {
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
    const snap = codexSnapshot(info.sessionId)
    const state = snap?.state ?? null
    const last = snap?.last ?? null
    const complete = state?.live === 'idle' && last?.boundary === 'closed' && last.at != null && last.at >= sinceMs
    const text = complete ? last.answer : null
    return {
      confirmedComplete: complete,
      answer: () => (complete && text?.trim() ? text : null),
      live: state ? state.live : null,
      workingSilenceLimitS: CLAUDE_WORKING_SILENCE_S,
      get activityAt() { try { return tmuxWindowActivity(info.tmuxName) } catch { return null } },
    }
  }

  usage(info: SessionInfo): ContextUsage | null {
    const state = codexState(info.sessionId)
    if (state?.transcriptPath) return codexContextUsageAtPath(state.transcriptPath)
    return info.codexThreadId ? codexContextUsage(codexHomeDir(info.codexHomeName ?? info.tmuxName), info.codexThreadId) : null
  }

  detectBlockingState(): BlockingState | null { return null }
}
