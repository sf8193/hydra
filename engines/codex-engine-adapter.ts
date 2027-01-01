// engines/codex-engine-adapter.ts
//
// Codex engine adapter — wraps the CodexEngine (app-server + unix socket)
// and the disposable tmux TUI.

import { engineCommand } from './engine-program.js'
import { execFile, execFileSync } from 'child_process'
import { promisify } from 'util'
import { mkdirSync } from 'fs'
import { join } from 'path'
import { codexSpawnEnv } from '../shared/spawn-env.js'
import type { SessionInfo, SessionRegistry } from '../sessions/registry.js'
import type { BlockingState } from './engine-adapter.js'
import { type SessionLiveness } from '../shared/host-protocol.js'
import { hosts } from '../infra/host/pool.js'
import { hasSession } from '../infra/host/session-presence.js'
import type {
  EngineAdapter, LogRecord, LaunchInput, LaunchResult,
  DeliveryMode, DeliveryResult, Notification,
  StopResult,
  ContextUsage, RecoverySource, RecoveryPlan, Turn,
} from './engine-adapter.js'
import { codexSocketPath, type CodexEngine } from './codex-engine.js'
import { codexHomeDir as codexHomeDirFn, startCodexAppServer, stopCodexAppServer } from './codex-process.js'
import { codexRoot } from '../shared/constants.js'
import { parseContextPercent, safeSend } from '../infra/util.js'
import { tmuxCreateSession, tmuxSync, tmuxWindowActivity } from '../infra/tmux.js'
import { exactTarget } from '../infra/tmux-target.js'
import { SOCK_PATH, SPAWN_LOGS_DIR, drawsPlan } from '../infra/config.js'
import { decisionsEnabled } from '../infra/hydra-config.js'
import { codexTurnOutcome, defaultTurnSources, isCodexWorking } from './codex-observation.js'
import type { CodexPiggyback } from '../sessions/codex-piggyback.js'
import { codexReconnecting } from './codex-reconnecting.js'
import { readCodexChat } from './codex-chat.js'
import { escape, markForCodex } from './codex-mark.js'
import { codexLastTurn, findRollout } from './codex-rollout.js'
import { replyContextLine } from '../shared/reply-context.js'
import { shq } from '../infra/launch-files.js'
import { nowMs } from '../shared/clock.js'

const execFileAsync = promisify(execFile)

/** The stdio MCP server Codex runs for the hydra tools; it sits beside this file. */
export const CODEX_MCP_SERVER = join(import.meta.dir, 'codex-mcp-server.ts')

function registerCodexMcp(homeDir: string, sessionId: string, tmuxName: string, plan: boolean): void {
  if (process.env.NODE_ENV === 'test') throw new Error('refusing to run a real `codex mcp add` under bun test — give the adapter a fake process')
  try {
    execFileSync('bash', ['-c', [
      `mkdir -p ${shq(homeDir)}`,
      `ln -sf ${shq(join(codexRoot(), 'auth.json'))} ${shq(homeDir)}/auth.json`,
      `CODEX_HOME=${shq(homeDir)} ${shq(engineCommand('codex')!)} mcp remove hydra 2>/dev/null; CODEX_HOME=${shq(homeDir)} ${shq(engineCommand('codex')!)} mcp add hydra --env DAEMON_SOCK=${shq(SOCK_PATH)} --env HYDRA_SESSION_ID=${shq(sessionId)}${decisionsEnabled() ? ' --env HYDRA_DECISIONS=1' : ''}${plan ? ' --env HYDRA_PLAN=1' : ''} -- bun ${shq(CODEX_MCP_SERVER)}`,
    ].join(' && ')], { stdio: 'pipe', env: codexSpawnEnv(), timeout: 15_000, killSignal: 'SIGKILL' })   // two codex CLI starts
  } catch (err) {
    process.stderr.write((err as { code?: string }).code === 'ETIMEDOUT'
      ? `daemon: codex MCP registration for ${tmuxName} timed out; codex may still be finishing it\n`
      : `daemon: codex MCP registration failed for ${tmuxName}: ${err}\n`)
  }
}

// A Codex resume adopts the original CODEX_HOME: the record other than the one
// being replaced that already owns that home, if any. Pure.
export function resumeHomeOwner(records: Iterable<SessionInfo>, resumeCodex: { homeName: string }, replacing: string | undefined): SessionInfo | undefined {
  const home = resumeCodex.homeName
  return [...records].find(s => s.sessionId !== replacing && s.engine === 'codex' && (s.codexHomeName ?? s.tmuxName) === home)
}

/** Process side effects of launch — injectable so tests never touch ~/.codex or spawn codex. */
export const codexLaunchProcess = { registerMcp: registerCodexMcp, start: startCodexAppServer, stop: stopCodexAppServer }

export class CodexEngineAdapter implements EngineAdapter {
  // Tests shorten these; production uses the defaults.
  static COMPOSER_DEADLINE_MS = 5000
  static COMPOSER_POLL_MS = 100
  readonly provider = 'codex' as const
  readonly channel = 'engine' as const
  readonly window = 'hydra-chat'
  readonly conversationField = 'codexThreadId'
  constructor(
    private readonly engine: CodexEngine,
    private readonly proc: typeof codexLaunchProcess,
    private readonly piggyback: CodexPiggyback,
    private readonly registry: Pick<SessionRegistry, 'get' | 'values'>,
  ) {}

  // Launch resumes the thread in its original CODEX_HOME and takes the prompt.
  // A stray claudeSessionId is ignored (PINNED R9; PR-IDENT). Nothing to
  // discover: launch and reconnect assign the Codex thread id.
  recoveryPlan(s: RecoverySource): RecoveryPlan {
    const t = s.codexThreadId
    if (!t) return { generic: false, resume: null, fork: null }
    const home = s.codexHomeName ?? s.tmuxName
    return {
      generic: false,
      resume: { kind: 'at-launch', resumeCodex: { threadId: t, homeName: home } },
      fork: { codexThreadId: t, codexHomeName: home, parentName: s.tmuxName },
    }
  }

  // No askFork, so a Codex predecessor is never offered to ask_predecessor. A Codex fork is
  // thread/fork on an app-server in the predecessor's CODEX_HOME, which (1) the kill stopped,
  // (2) Hydra starts with approval_policy=never and sandbox_mode=danger-full-access, so the fork
  // could write, and (3) registers the hydra MCP sidecar under the dead session's
  // HYDRA_SESSION_ID, so the fork would get Hydra tools as that session. A read-only, MCP-free
  // one-shot needs app-server overrides this code has never run against a real codex binary.

  // The live app-server socket, or the runtime reconnecting it (the grace), is the
  // truth. A queued turn waits out a reconnect, so deliverable == alive.
  isConnected(info: SessionInfo): boolean {
    return this.liveness(info) === 'alive'
  }

  chat(record: Parameters<NonNullable<EngineAdapter['chat']>>[0], chatId: string) {
    const path = this.logPath(record)
    return path ? readCodexChat(path, chatId) : null
  }

  closingTurn(record: LogRecord, chatId: string) {
    return this.chat(record, chatId)?.closing ?? null
  }

  logPath(record: Pick<SessionInfo, 'codexThreadId' | 'codexHomeName' | 'tmuxName'>): string | undefined {
    return record.codexThreadId ? findRollout(codexHomeDirFn(record.codexHomeName ?? record.tmuxName), record.codexThreadId) : undefined
  }

  conversationNow(info: Pick<SessionInfo, 'tmuxName'>): string | undefined {
    return [...this.registry.values()].find(s => s.engine === 'codex' && s.tmuxName === info.tmuxName)?.codexThreadId
  }

  turnEndedAt(info: Pick<SessionInfo, 'sessionId'>): number | undefined {
    const s = this.registry.get(info.sessionId)
    const last = s?.codexThreadId ? codexLastTurn(codexHomeDirFn(s.codexHomeName ?? s.tmuxName), s.codexThreadId) : null
    return last?.boundary === 'closed' ? last.at ?? undefined : undefined
  }

  // ⚠ F4s (pinned, fixed in S10): tmux window_activity of the session's current
  // window, which after surface repair is the static anchor, not the TUI pane.
  turn(info: SessionInfo, sinceMs: number): Turn {
    const outcome = codexTurnOutcome(info, sinceMs, defaultTurnSources)
    return {
      get confirmedComplete() { return outcome.confirmedComplete }, // lazy: it reads the rollout
      answer: outcome.answer,
      get activityAt() { try { return tmuxWindowActivity(info.tmuxName) } catch { return null } },
      // A closed rollout boundary wins over even a fresh working flag, by design (task_started is logged before
      // the first message, so the window is tiny). It is idle even if a turnCompleted event was lost; otherwise only the
      // runtime's own recent turn events claim working; anything else is unknown and falls back to tmux.
      get live() {
        return outcome.boundary === 'closed' ? 'idle' : isCodexWorking(info.sessionId) ? 'working' : null
      },
    }
  }

  // Nothing to do here: daemon.ts runs the reconnect sweep (app/codex-runtime.ts).
  start(): Promise<void> {
    return Promise.resolve()
  }

  // Registers the MCP sidecar and starts the durable app-server; returns the spawn log path.
  private startAppServer(input: LaunchInput, codexHomeName: string): string {
    const { sessionId, tmuxName, cwd: effectiveCwd, model } = input
    this.proc.registerMcp(codexHomeDirFn(codexHomeName), sessionId, tmuxName, drawsPlan(input))

    mkdirSync(SPAWN_LOGS_DIR, { recursive: true, mode: 0o700 })
    const spawnLogPath = join(SPAWN_LOGS_DIR, `${tmuxName}-${sessionId}.log`)

    // Always (re)start, even when resuming onto a live app-server: a thread
    // already loaded there keeps the MCP sidecar spawned with the OLD
    // HYDRA_SESSION_ID (verified against codex-cli 0.157.1), so its hydra tools
    // would act as the dead session. A restart reloads the thread from its rollout
    // with the sidecar just registered above.
    process.stderr.write(`daemon: codex spawning durable app-server for ${tmuxName} (home ${codexHomeName})\n`)
    // The token goes in the app-server's environment, which every command the session runs inherits: no file, no command line.
    this.proc.start({ homeName: codexHomeName, cwd: effectiveCwd, logPath: spawnLogPath, model, ...(input.sessionToken && { sessionToken: input.sessionToken }) })
    return spawnLogPath
  }

  async launch(input: LaunchInput): Promise<LaunchResult> {
    const { sessionId, tmuxName, model, prompt, continuation } = input
    if (continuation && continuation.kind !== 'resume-codex' && continuation.kind !== 'fork-codex') {
      throw new Error(`codex engine: unsupported launch continuation "${continuation.kind}"`)
    }
    const resumeCodex = continuation?.kind === 'resume-codex' ? continuation : undefined
    const forkCodexThreadId = continuation?.kind === 'fork-codex' ? continuation.codexThreadId : undefined
    // Resume reuses the ORIGINAL home: the rollout lives there, and a fresh home cannot see it.
    const codexHomeName = resumeCodex?.homeName ?? tmuxName
    const sockPath = codexSocketPath(codexHomeName)
    const spawnLogPath = this.startAppServer(input, codexHomeName)

    // The launch prompt is FIFO item zero. Queue it before establishing the
    // thread so every later user message uses the same turn scheduler.
    this.engine.queueTurn(sessionId, prompt)

    // Connect to the app-server socket with retry
    const start = nowMs()
    let codexThreadId: string | null = null
    let resolvedModel = model
    let lastErr = ''
    while (nowMs() - start < 15_000) {
      try {
        if (resumeCodex) {
          const r = await this.engine.connectAndResume(sessionId, sockPath, resumeCodex.threadId)
          codexThreadId = resumeCodex.threadId
          resolvedModel = r.model ?? resolvedModel
        } else if (forkCodexThreadId) {
          const r = await this.engine.connectAndFork(sessionId, sockPath, forkCodexThreadId, model)
          codexThreadId = r.threadId
          resolvedModel = r.model ?? resolvedModel
        } else {
          const r = await this.engine.connect(sessionId, sockPath, model)
          codexThreadId = r.threadId
          resolvedModel = r.model ?? resolvedModel
        }
        break
      } catch (err: unknown) {
        lastErr = err instanceof Error && err.message ? err.message : String(err)
        try { this.engine.disconnect(sessionId) } catch {}
        await new Promise(r => setTimeout(r, 500))
      }
    }
    if (!codexThreadId) {
      process.stderr.write(`daemon: stopping codex app-server ${tmuxName} (startup timeout: ${lastErr})\n`)
      this.proc.stop(codexHomeName)
      throw new Error(`codex socket not ready after 15s (last: ${lastErr})`)
    }
    process.stderr.write(`daemon: codex connected for ${tmuxName}, thread=${codexThreadId}\n`)
    // Create the tmux surface now so neutral tmux-based liveness sees the session
    // before its first turn completes. Best effort: surface logs and returns null.
    this.surface({ sessionId, tmuxName, codexThreadId, codexHomeName } as SessionInfo)

    return {
      provider: 'codex', model: resolvedModel ?? 'codex-default',
      identity: { codexThreadId, ...(resumeCodex ? { codexHomeName } : {}) }, spawnLogPath,
    }
  }

  // Every delivery is a priced turn, so the intents decide whether it gets one.
  deliver(info: SessionInfo, raw: Notification): Promise<DeliveryResult> {
    // Marked here, before anything rides ahead of the words.
    const msg = typeof raw.content === 'string' && raw.content ? { ...raw, content: markForCodex(raw.content, raw.meta) } : raw
    if (msg.optional === true) return Promise.resolve({ status: 'rejected', retryable: false, reason: 'optional delivery dropped for codex' })
    // Ride the next turn the user creates instead of paying for a standalone
    // one, CI failures and changes-requested included — Sam's call
    // (2026-09-15): the 1h backstop bounds the delay, no urgency carve-out.
    if (msg.lowPriority === true) {
      this.piggyback.buffer(info.sessionId, msg.content as string)
      return Promise.resolve({ status: 'accepted', via: 'piggyback-buffer' })
    }
    // Opt-IN, not opt-out: only a caller that knows it's delivering a turn the
    // user actually created (a real message, not a liveness/procedural nudge
    // the model may no-op on) carries buffered content along. begin() takes
    // ownership of exactly what rides — a new item can land before delivery
    // resolves — and finish() settles only that receipt.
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

  /** One turn's worth of delivery: steer, or queue for the next turn. */
  async deliverTurn(info: SessionInfo, msg: Notification): Promise<DeliveryResult> {
    const text = msg.content
    // Silent, as when sendOrQueue dropped it before reaching the adapter (PINNED E1b).
    if (typeof text !== 'string' || !text) return { status: 'rejected', retryable: false, reason: 'non-text content' }
    if (text === '[system] keepalive') {
      return { status: 'rejected', retryable: false, reason: 'keepalive blocked for codex' }
    }
    const mode: DeliveryMode | undefined = msg.deferUntilTurnComplete === true || msg.handoff === true ? 'next-turn' : undefined
    const meta = msg.meta
    // Enrich before transferring ownership to the queue, including while the
    // app-server connection is absent.
    let deliveryText = text
    const reply = meta ? replyContextLine(meta) : ''
    if (reply) deliveryText += `\n\n[${escape(reply)}]`
    const downloadedFiles = meta?.downloaded_files
    if (downloadedFiles) deliveryText += `\n\n[attachments: ${escape(downloadedFiles)}]`
    if (meta?.active_holds) deliveryText += `\n\n[system — active holds on this thread: ${escape(meta.active_holds)}]`
    if (meta?.pending_waits) deliveryText += `\n\n[system — waits pending on this thread: ${escape(meta.pending_waits)}]`

    if (mode === 'next-turn') {
      const accepted = this.engine.queueTurn(info.sessionId, deliveryText)
      return accepted
        ? { status: 'accepted', via: 'queued-turn' }
        : { status: 'rejected', retryable: false, reason: 'session is retiring' }
    }

    return this.engine.steer(info.sessionId, deliveryText, msg.neverQueue)
  }

  async stop(info: SessionInfo): Promise<StopResult> {
    this.engine.disconnect(info.sessionId)
    // A home another LIVE record claims (e.g. adopted by a resume) is not ours to stop.
    // Dead records don't count, or a lingering one would leak the live owner's server.
    const home = info.codexHomeName ?? info.tmuxName
    const claimed = [...this.registry.values()].some(s => s !== info && !s.deadAt && s.engine === 'codex' && (s.codexHomeName ?? s.tmuxName) === home)
    if (!claimed) this.proc.stop(home)
    // A kill that failed and left the session listed is not reported: only a timeout says nothing.
    return await hosts.of(info).stop(info.tmuxName) === 'unreachable' ? { status: 'uncertain', reason: 'tmux not responding' } : { status: 'stopped' }
  }

  // Not tmux: the hydra-anchor window outlives a dead app-server. Not deadAt: the
  // runtime writes that as the verdict when reconnecting gives up.
  liveness(info: SessionInfo): SessionLiveness {
    return this.engine.isConnected(info.sessionId) || codexReconnecting.has(info.sessionId) ? 'alive' : 'dead'
  }

  async peek(info: SessionInfo, lines: number = 50): Promise<string> {
    const host = hosts.of(info)
    try {
      return (await host.screen({ tmuxName: info.tmuxName, window: this.window }, { lines })).trimEnd()
    } catch {
      // Fall back to main pane if hydra-chat window doesn't exist
      try {
        return (await host.screen({ tmuxName: info.tmuxName }, { lines })).trimEnd()
      } catch { return '' }
    }
  }

  usage(info: SessionInfo): ContextUsage | null {
    // Prefer structured usage from codex-runtime's contextUsage event
    if (info.contextUsage) {
      return { usedTokens: info.contextUsage.usedTokens, contextWindow: info.contextUsage.contextWindow, percent: info.contextUsage.percent }
    }
    // Fall back to pane-capture approach
    try {
      const pane = tmuxSync(['capture-pane', '-t', exactTarget(`${info.tmuxName}:${this.window}`), '-p'])
      const percent = parseContextPercent(pane)
      if (percent === null) return null
      return { usedTokens: 0, contextWindow: 0, percent }
    } catch { return null }
  }

  surface(info: SessionInfo): string | null {
    const target = `${info.tmuxName}:${this.window}`
    if (!info.codexThreadId) return null
    try {
      // A remote Codex TUI can take its tmux session down when the attached turn
      // finishes even though the daemon-owned app-server and socket remain live.
      // Recreate a durable container around that live engine.
      if (!hasSession(info)) {
        if (!this.engine.isConnected(info.sessionId)) return null
        // Raw on purpose: surface() is the engine interface's synchronous answer (callers test its string at once), so it cannot await host.start.
        tmuxCreateSession(info.tmuxName, ['-n', 'hydra-anchor', 'while :; do sleep 3600; done'], { encoding: 'utf8', timeout: 2000 })
        process.stderr.write(`daemon: codex adapter recreated tmux container for ${info.tmuxName}\n`)
      }
      const windows = tmuxSync(['list-windows', '-t', exactTarget(info.tmuxName), '-F', '#{window_name}'])
      if (windows.split('\n').includes(this.window)) return target
      // Never start a TUI against a dead server; the anchor alone would let this through.
      if (!this.engine.isConnected(info.sessionId)) return null
      const homeName = info.codexHomeName ?? info.tmuxName
      const codexHome = codexHomeDirFn(homeName)
      const socket = codexSocketPath(homeName)
      const command = `export CODEX_HOME=${shq(codexHome)} && codex resume ${shq(info.codexThreadId)} --remote ${shq(`unix://${socket}`)}`
      tmuxSync(['new-window', '-n', this.window, '-t', exactTarget(info.tmuxName), command])
      process.stderr.write(`daemon: codex adapter recreated TUI for ${info.tmuxName}\n`)
      return target
    } catch (err) {
      process.stderr.write(`daemon: codex adapter could not ensure TUI for ${info.tmuxName}: ${err}\n`)
      return null
    }
  }

  async sendKeys(info: SessionInfo, keys: string, opts?: { raw?: boolean; trailingKey?: string }): Promise<{ queued: boolean }> {
    const pane = { tmuxName: info.tmuxName, window: this.window }
    // Codex is pinned to the local host: `pinned.ready` is a function and cannot cross to another machine.
    await hosts.local.interact(pane, opts?.raw
      ? { kind: 'keys', keys: keys.split(/\s+/) }
      : { kind: 'literal', text: keys, trailingKey: opts?.trailingKey, pinned: { ready: paneId => this.waitForComposer(paneId) } })
    return { queued: false }
  }

  private async waitForComposer(paneId: string): Promise<void> {
    const deadline = nowMs() + CodexEngineAdapter.COMPOSER_DEADLINE_MS
    do {
      // A newly created window is not necessarily a ready TUI. Inspect the live
      // viewport at the visible cursor for Codex's composer before typing text.
      // Menus also use ›, but hide the cursor; a prompt elsewhere is not enough.
      // Raw keys deliberately bypass this check so dialogs remain controllable.
      const remaining = deadline - nowMs()
      if (remaining <= 0) break
      try {
        const { stdout } = await execFileAsync('tmux', ['display-message', '-p', '-t', paneId,
          '#{cursor_flag} #{cursor_x} #{cursor_y}', ';', 'capture-pane', '-p', '-t', paneId],
          { timeout: Math.min(1000, remaining) })
        const [cursor, ...lines] = stdout.split('\n')
        const match = cursor.match(/^1 (\d+) (\d+)$/)
        if (match && Number(match[1]) >= 2 && /^›(?: |$)/.test(lines[Number(match[2])] ?? '')) return
      } catch { /* Missing/cold panes may become ready within the deadline. */ }
      await new Promise(resolve => setTimeout(resolve, Math.min(CodexEngineAdapter.COMPOSER_POLL_MS, Math.max(0, deadline - nowMs()))))
    } while (nowMs() < deadline)
    throw new Error(`Codex composer is not ready for ${paneId} after 5s; no text was sent`)
  }

  async interrupt(info: SessionInfo): Promise<void> {
    // Connected: acknowledged app-server interrupt; the next queued turn still
    // waits for the interrupted turn's completion. Otherwise fall back to the TUI.
    if (this.engine.isConnected(info.sessionId)) {
      await this.engine.interruptActiveTurn(info.sessionId)
      return
    }
    await hosts.of(info).interact({ tmuxName: info.tmuxName, window: this.window }, { kind: 'interrupt' })
  }

  detectBlockingState(_info: SessionInfo, _tailText: string): BlockingState | null {
    return null
  }

  // Boot and disconnect recovery (app/codex-runtime decides when, how often and in what order); these are single attempts,
  // not part of EngineAdapter. Each gives up if the record was replaced or removed while it awaited (generation bound,
  // invariant 10): the home may belong to a successor, so it touches nothing.
  private abandoned(info: SessionInfo): boolean {
    if (this.registry.get(info.sessionId) === info) return false
    try { this.engine.disconnect(info.sessionId) } catch {}
    process.stderr.write(`codex-adapter: abandoning stale reconnect for ${info.tmuxName}\n`)
    return true
  }

  /** Is there an app-server to reconnect to: its socket (it survives tmux death) or, failing that, the tmux session? */
  async reachable(info: SessionInfo): Promise<boolean> {
    const sockPath = codexSocketPath(info.codexHomeName ?? info.tmuxName)
    let socketLive = false
    try { socketLive = await this.engine.isSocketLive(sockPath) } catch {}
    if (this.abandoned(info)) return false
    return socketLive || hasSession(info)
  }

  /** One attempt to resume the record's own thread. 'connected': done. 'failed': the resume threw (the connection is dropped; try a new thread). 'lost': replaced meanwhile, or dropped right after connecting: stop. */
  async resumeThread(info: SessionInfo): Promise<'connected' | 'failed' | 'lost'> {
    const sockPath = codexSocketPath(info.codexHomeName ?? info.tmuxName)
    try {
      const result = await this.engine.connectAndResume(info.sessionId, sockPath, info.codexThreadId!)
      if (this.abandoned(info)) return 'lost'
      if (result.model && info.sessionMetadata) info.sessionMetadata.model = result.model
      process.stderr.write(`codex-adapter: reconnected ${info.tmuxName} (resumed)\n`)
      // A close during the resume's queue drain can already have dropped the
      // socket (and its event is swallowed while we're reconnecting).
      return this.engine.isConnected(info.sessionId) ? 'connected' : 'lost'
    } catch (err: unknown) {
      process.stderr.write(`codex-adapter: resume failed for ${info.tmuxName}: ${err instanceof Error && err.message ? err.message : err}\n`)
      try { this.engine.disconnect(info.sessionId) } catch {}
      return 'failed'
    }
  }

  /** One attempt on a new thread (the record's history stays behind; info.codexThreadId becomes the new one). 'failed': it threw, or the record was replaced. 'dropped': connected, then the socket went away. */
  async connectNewThread(info: SessionInfo): Promise<'connected' | 'dropped' | 'failed'> {
    const sockPath = codexSocketPath(info.codexHomeName ?? info.tmuxName)
    if (this.abandoned(info)) return 'failed'
    try {
      const result = await this.engine.connect(info.sessionId, sockPath)
      if (this.abandoned(info)) return 'failed'
      info.codexThreadId = result.threadId
      if (result.model && info.sessionMetadata) info.sessionMetadata.model = result.model
      process.stderr.write(`codex-adapter: reconnected ${info.tmuxName} (new thread)\n`)
      return this.engine.isConnected(info.sessionId) ? 'connected' : 'dropped'
    } catch (err: unknown) {
      process.stderr.write(`codex-adapter: fresh connect failed for ${info.tmuxName}: ${err instanceof Error && err.message ? err.message : err}\n`)
      try { this.engine.disconnect(info.sessionId) } catch {}
      return 'failed'
    }
  }
}
