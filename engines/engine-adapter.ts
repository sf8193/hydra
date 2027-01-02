// engines/engine-adapter.ts
//
// Provider-neutral interface for engine adapters. Each engine (Claude, Codex)
// implements this interface. The adapter instance lives on SessionInfo so
// callers go through deliverToAdapter (sessions/bridge-transport.ts) — no dispatch logic needed.

import type { Limit } from '../shared/web-fleet.js'
import type { SessionInfo, SpawnOpts } from '../sessions/registry.js'
import type { ResolvedEngineProgram } from './engine-program.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import type { ClosingTurn } from '../shared/closing-turn.js'
import type { Activity, ChatResponse, StopError } from '../shared/web-api.js'
import type { LaunchPolicy, RestrictedPolicy } from '../shared/launch-policy.js'
import type { HostName, LaunchSignInVia, SessionLiveness } from '../shared/host-protocol.js'
import type { EngineName } from '../shared/engines/index.js'
import { metered } from '../shared/loop-watch.js'
/**
 * Thrown when a failed launch/resume/fork/respawn could not confirm its pane stopped; halts recovery immediately so no further tier spawns a duplicate.
 * `pane` is the one left running: the revive keeps it on the thread's record (`unstoppedPane`), and the next revive stops it first.
 */
export class UnconfirmedStopError extends Error {
  constructor(message: string, readonly pane: Pick<SessionInfo, 'tmuxName' | 'host'>) { super(message); this.name = 'UnconfirmedStopError' }
}

/**
 * The last turn ended on the engine's auth failure (its login expired). `didWork`: a tool ran in that turn before it
 * failed, so running its prompt again could repeat work. `messageId`: the channel message the turn answered, when it
 * was one; null for a typed or scheduled prompt. `id` names this failure (its transcript entry), so a later one is told
 * apart; `at` is when it happened (ISO), null when the record does not say.
 */
export type LoginFailedTurn = { id: string; at: string | null; didWork: boolean; messageId: string | null }

/**
 * How hydra renews an engine's login from inside one of its sessions. Every session of the engine shares the one
 * credential, so one renewal covers them all: a lapsed login is one outage per engine. The screen readers are given the
 * pane's tail and read only its bottom, the current screen, never scrollback.
 */
export type LoginRenewal = {
  /** The engine's name in alerts and notices: its profile's label. */
  readonly name: string
  /** Typed at an idle prompt to start a renewal. */
  readonly keys: readonly string[]
  /** A live input prompt with no dialog open: keys typed now land in the input box. */
  readyForKeys(tail: string): boolean
  /** Any screen of the renewal flow (method menu, sign-in URL, code box, success). */
  onLoginScreen(tail: string): boolean
  /** A menu of sign-in methods; Enter takes its highlighted one. */
  methodMenu(tail: string): boolean
  /** The flow finished and waits for Enter. */
  succeeded(tail: string): boolean
  /** The sign-in URL shown for when the browser did not open. */
  signInUrl(tail: string): string | null
}

/**
 * A second way an engine's sessions sign in, which a launch takes on its own when the login is gone (Claude: the fallback token,
 * docs/claude-token.md). A session stopped on a lapsed login is relaunched onto it instead of waiting for a renewal, and back onto
 * the login once that is renewed (login-outage.ts).
 */
export type LoginFallback = {
  /** What a session on it goes without, for the notices (Claude: "claude.ai connectors and Remote Control"). */
  readonly goesWithout: string
  /** A session was seen stopped on the login: launches take the fallback while the login is the one that stopped it. */
  loginLapsed(): Promise<void>
  /** Whether a launch now takes the login again (renewed). */
  loginBack(): Promise<boolean>
}

/** The sign-in a launch took, where its engine chose one (Claude: login, fallback token, or far API key). */
export type SignInVia = LaunchSignInVia

export type BlockingKind = 'plan_mode' | 'login_required' | 'resume_prompt' | 'usage_limit' | 'unknown_dialog'

export type LoginStage = 'expiring' | 'login-blocked' | 'oauth_url' | 'success'

export type BlockingState = {
  kind: BlockingKind
  planPath: string | null
  loginStage: LoginStage | null
  oauthUrl: string | null
  escEndsSession?: boolean
}

// ---------------------------------------------------------------------------
// Provider identity
// ---------------------------------------------------------------------------

export type ProviderId = EngineName

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

export type DeliveryMode = 'next-turn'

/** The envelope every delivery carries. Claude writes it to the bridge minus the
 *  intents below (bridge.ts forwards meta to the model); Codex reads
 *  content/meta/defer and the intents. */
export type Notification = Record<string, unknown> & {
  type: 'notification'; content?: unknown; meta?: Record<string, string>
  allowPiggyback?: boolean; deferUntilTurnComplete?: boolean
  // Intents: what the caller wants, for the adapter to map onto its mechanics.
  handoff?: boolean      // a protocol handoff: Codex pastes it immediately like agy (steers mid-turn)
  lowPriority?: boolean  // may wait for a carrier: Codex buffers it for piggyback unless deadAt
  optional?: boolean     // droppable: Codex rejects it
  neverQueue?: boolean   // its sender keeps it and sends it again: an engine that cannot hand it over now refuses it (retryable) and keeps no copy in a queue
  // For the message tally (sessions/message-tally.ts), never sent on: the session that sent the message, and a second handing-over of one already counted.
  sender?: string        // that session's id
  again?: boolean
  heardFrom?: string     // a turn handed on in hydra's envelope: that session's words, whose send was counted where it posted
}

/** The message minus the adapter-only intents — what goes on a bridge. Never mutates msg. */
export function withoutIntents<T extends Record<string, unknown>>(msg: T): T {
  if (!('handoff' in msg || 'lowPriority' in msg || 'optional' in msg || 'neverQueue' in msg || 'sender' in msg || 'again' in msg || 'heardFrom' in msg)) return msg
  const { handoff: _h, lowPriority: _l, optional: _o, neverQueue: _n, sender: _s, again: _a, heardFrom: _f, ...wire } = msg
  return wire as T
}

export type DeliveryResult =
  | { readonly status: 'accepted'; readonly via?: string }
  /** `mayHaveLanded`: part of the send went through, so sending it again could deliver it twice.
   *  `standing`: the refusal holds until something changes (an orphaned session stays one), so a thread is told once per window, not once per message. */
  | { readonly status: 'rejected'; readonly retryable: boolean; readonly reason: string; readonly standing?: true; readonly mayHaveLanded?: true }
  | { readonly status: 'unknown'; readonly reason: string }

// ---------------------------------------------------------------------------
// Retirement and stop
// ---------------------------------------------------------------------------

export type ExecutionRetirementResult =
  | { readonly status: 'terminal' }
  | { readonly status: 'unknown'; readonly reason: string }

export type StopResult =
  | { readonly status: 'stopped' }
  | { readonly status: 'uncertain'; readonly reason: string }

// ---------------------------------------------------------------------------
// Observation
// ---------------------------------------------------------------------------

export type ContextUsage = {
  readonly usedTokens: number
  readonly contextWindow: number
  readonly percent: number
}

// confirmedComplete: the turn is definitely over (skip the reply guard's grace).
// answer(): the session's last clean answer given after sinceMs, or null.
// Either may be lazy (Claude reads the status file and transcript on first use, and both
// describe one snapshot): read them off the outcome, never destructure it.
export type TurnOutcome = { readonly confirmedComplete: boolean; answer(): string | null }
// activityAt: epoch seconds of the last observable activity, or null when it
// can't be read (the reply-guard poller then skips the session this tick). Read
// on access, so a caller that only wants the outcome pays for no activity read.
// live: what the session is doing right now from the provider's own signal, or null when
// unknown (callers then fall back to tmux pane activity). Read on access, like activityAt.
// 'idle' and 'blocked' are authoritative: isSessionWorking does not consult tmux for them, so
// an engine that is unsure whether work continues must return null, not 'idle'.
// 'working' is unbounded unless the engine sets Turn.workingSilenceLimitS or the claim itself lapses (Codex's flag); a hung provider that
// keeps claiming it is only bounded by the protocol runner's 3x backstop.
export type LiveState = 'working' | 'idle' | 'blocked'
// workingSilenceLimitS: set by an engine whose 'working' claim can outlive a hung process (Claude's status
// file stays busy): isSessionWorking then also requires pane activity within this many seconds.
// backgroundWork: the session is between turns but something it started is still running (Claude's
// `shell` status: a background shell). Not 'working' (it is at its prompt, so input lands as a new turn),
// but not idle either. Absent when the engine can't tell.
export type Turn = TurnOutcome & { readonly activityAt: number | null; readonly live: LiveState | null; readonly workingSilenceLimitS?: number; readonly backgroundWork?: boolean; readonly liveSince?: number }

/** A tmux keystroke action: raw key names, or literal text plus an optional trailing key. */
export type TmuxKeyAction =
  | { target: string; mode: 'raw'; keys: string[] }
  | { target: string; mode: 'literal'; text: string; trailingKey?: string }

// ---------------------------------------------------------------------------
// Launch
// ---------------------------------------------------------------------------

/**
 * How a launch continues an existing conversation — at most one per launch.
 * Replaces four flat optional fields so mutually exclusive modes are
 * unrepresentable at compile time and every engine adapter can fail closed
 * on a continuation meant for another engine.
 */
export type LaunchContinuation =
  | { readonly kind: 'fork-claude'; readonly claudeSessionId: string }
  | { readonly kind: 'fork-codex'; readonly codexThreadId: string }
  | { readonly kind: 'resume-claude'; readonly claudeSessionId: string }
  | { readonly kind: 'resume-codex'; readonly threadId: string; readonly homeName: string }
  | { readonly kind: 'resume-session'; readonly fromSessionId: string }

/** A continuation that is the same conversation going on (not a fork of it), on any engine. */
export type ResumeContinuation = Extract<LaunchContinuation, { kind: 'resume-claude' | 'resume-codex' | 'resume-session' }>
export const isResumeContinuation = (c: LaunchContinuation | undefined): c is ResumeContinuation =>
  c?.kind === 'resume-claude' || c?.kind === 'resume-codex' || c?.kind === 'resume-session'

/** Build a single LaunchContinuation from SpawnOpts continuation fields; throws on conflicting or malformed options. */
export function launchContinuationFrom(
  opts?: Pick<SpawnOpts, 'forkFrom' | 'resumeFrom' | 'resumeCodex' | 'resumeSession'>,
): LaunchContinuation | undefined {
  if (!opts) return undefined
  const found: LaunchContinuation[] = []
  if (opts.resumeFrom) found.push({ kind: 'resume-claude', claudeSessionId: opts.resumeFrom })
  if (opts.resumeCodex) found.push({ kind: 'resume-codex', threadId: opts.resumeCodex.threadId, homeName: opts.resumeCodex.homeName })
  if (opts.resumeSession) found.push({ kind: 'resume-session', fromSessionId: opts.resumeSession.fromSessionId })
  if (opts.forkFrom) {
    if (opts.forkFrom.claudeSessionId && opts.forkFrom.codexThreadId) {
      throw new Error('cannot combine claudeSessionId and codexThreadId in forkFrom')
    }
    if (opts.forkFrom.claudeSessionId) found.push({ kind: 'fork-claude', claudeSessionId: opts.forkFrom.claudeSessionId })
    else if (opts.forkFrom.codexThreadId) found.push({ kind: 'fork-codex', codexThreadId: opts.forkFrom.codexThreadId })
    else throw new Error('forkFrom must name either claudeSessionId or codexThreadId')
  }
  if (found.length > 1) {
    throw new Error(`conflicting launch continuations: ${found.map(c => c.kind).join(', ')}`)
  }
  return found[0]
}

export type LaunchInput = {
  readonly sessionId: string
  readonly tmuxName: string
  /** The machine it starts on: the value the session's record carries. */
  readonly host: HostName
  readonly cwd: string
  readonly originalCwd: string
  /** Nobody chose the folder: it is only this daemon's SPAWN_CWD, which means nothing on another machine, so a remote host starts the session in its own. */
  readonly hostDefaultCwd?: true
  /** Absent: the engine picks its own default. Claude and omp are always given one. */
  readonly model?: string
  readonly prompt: string
  readonly worktreePath?: string
  readonly forkFromOriginalCwd?: boolean
  readonly tools?: string[]
  readonly disallowedTools?: string[]
  readonly continuation?: LaunchContinuation
  readonly replacingSessionId?: string                           // the dead session record being replaced by this launch, when any (so home-ownership checks exclude it)
  readonly threadId?: string                                     // the chat thread this session serves; exported to its env
  readonly sessionType?: SessionInfo['sessionType']              // and its role there; exported to its env
  readonly itemsApi?: true                                       // its `reply` and `set_progress` take `now` and `items` (sessions/tool-surface.ts launchesOnItemsApi): told to a tool server that lists its tools without asking the daemon
  readonly ownTimers?: true                                      // it has no waits (shared/waits.ts), so an engine that blocks its own timers (`ownTimersBlocked`) leaves them on
  readonly sessionToken?: string                                 // the token this launch's session presents to the CLI (cli-caller.ts): handed over by file or process env, never on a command line
  readonly policy?: LaunchPolicy                                 // what a specialist's session may reach, decided at its birth (restricted.ts). In launch() alone, restricted = true decides the folder, argv, env and files (it runs in policy.workdir); absent or operator: as ever
}

export type LaunchResult = {
  readonly provider: ProviderId
  readonly model: string
  /** The folder a remote host started it in, as that host says. */
  readonly launchCwd?: string
  readonly spawnLogPath?: string
  readonly exitFilePath?: string
  readonly stderrLogPath?: string
  readonly debugLogPath?: string
  // A launch-time fact that may explain a channel that never connects (Claude: it cleared the
  // bridge's needs-auth entry). Shown verbatim if the session ends up unreachable; absent otherwise.
  readonly channelNote?: string
  // The native ids the launch assigned, spread onto the record. Absent keys are
  // omitted, never undefined.
  readonly identity: { readonly claudeSessionId?: string; readonly codexThreadId?: string; readonly codexHomeName?: string }
  // The sign-in it took, recorded on the session (SessionInfo.signInVia); absent when the engine chose none.
  readonly signInVia?: SignInVia
}

// ---------------------------------------------------------------------------
// Recovery
// ---------------------------------------------------------------------------

export type RecoverySource = { tmuxName: string; host?: HostName; sessionId?: string; claudeSessionId?: string; codexThreadId?: string; codexHomeName?: string }
export type RecoveryPlan = {
  // May the neutral recoverOne cascade (manual recover, boot auto-recover) act
  // on this record? True for Claude, Codex, agy, and omp.
  generic: boolean
  // Set only when { discover } learned the source's missing native id (and
  // wrote it onto the source); absent otherwise, never undefined.
  learnedId?: string
  resume:
    | { kind: 'await-bridge'; resumeFrom: string }                                // relaunch takes no prompt; confirmed when its bridge registers
    | { kind: 'at-launch'; resumeCodex: { threadId: string; homeName: string } }  // launch resumes and takes the prompt
    | { kind: 'at-launch'; resumeSession: { fromSessionId: string } }              // omp, agy: launch continues the dead session's conversation
    | null
  fork: ForkPlan | null
}
export type ForkPlan = NonNullable<SpawnOpts['forkFrom']> & { host?: HostName }

// ---------------------------------------------------------------------------
// Engine adapter interface
// ---------------------------------------------------------------------------

/** Which of a session's logs to read, and how. */
export type LogRecord = Pick<SessionInfo, 'sessionId' | 'claudeSessionId' | 'codexThreadId' | 'codexHomeName' | 'tmuxName' | 'host'> & { main?: true }

/** What one session said and was told in its chat. `edits` and `deletes` may name an earlier session's messages. */
export type SessionChat = { messages: ChatMessage[]; edits: { id: string; text: string }[]; deletes: string[]; activity?: Activity[]; said?: SaidProgress[]; /** The log's own word that a turn ended with no answer, and why. */ stopped?: ChatResponse['stopped']; /** The closing words of the last turn that ended in this chat, if nothing was said to it since. */ closing?: ClosingTurn }
/** What a session said, at `at` (ms), it was on, in the progress a reply or set_progress carried and hydra took. */
export type SaidProgress = { at: number; doing: string }

/** `live`: a session runs under `tmuxName`. An ended one has none, since its tmux name may be reused. */
export type RunningModelRecord = Omit<Partial<LogRecord>, 'tmuxName'> & { sessionId: string; host?: HostName; model?: string } & ({ live: true; tmuxName: string } | { live: false; tmuxName?: never })

export interface EngineAdapter {
  readonly provider: ProviderId
  // How the session's tools and traffic reach it: 'bridge' = the daemon bridge
  // socket (Claude); 'engine' = the engine's own protocol, where any daemon-socket
  // registration is a control-plane MCP sidecar with its own tools (Codex).
  readonly channel: 'bridge' | 'engine'

  // Lifecycle
  // Boot, once, over this provider's persisted records; never rejects.
  start(records: readonly SessionInfo[]): Promise<void>
  launch(input: LaunchInput): Promise<LaunchResult>
  /** A restricted launch's check, from the engine's own record of what it loaded: refuse (with the cause) or pass. Absent: the engine cannot say, so it cannot run a restricted session. */
  verifyLaunch?(policy: RestrictedPolicy, launched: LaunchResult): Promise<{ ok: true } | { ok: false; why: string }>
  /** What a write-confined launch (`can_only_write_to`) applied, from the engine's own record, judged against its policy. Absent: the engine cannot run that layer. */
  verifyConfinement?(policy: LaunchPolicy, launched: LaunchResult): Promise<{ ok: true } | { ok: false; why: string }>
  // Deliver one notification. Claude: strip the intents, then write to the
  // owning transport's session bridge, else enqueue there; the write is
  // synchronous (no await before it). Codex: optional → rejected; lowPriority
  // (not deadAt) → piggyback buffer; else bracketed-paste immediately into the
  // pane (steers mid-turn), carrying buffered content when allowPiggyback.
  deliver(info: SessionInfo, msg: Notification): Promise<DeliveryResult>
  stop(info: SessionInfo): Promise<StopResult>

  // Observation
  // Is a delivery channel connected? Backs transport.has(). Codex: same answer as liveness.
  isConnected(info: SessionInfo): boolean
  // The session's turn as seen now: last activity, and whether the turn that
  // answers a message delivered at sinceMs ended and what it said.
  turn(info: SessionInfo, sinceMs: number): Turn
  // Is the execution alive? Its tmux session ('unreachable' when tmux does not answer).
  liveness(info: SessionInfo): SessionLiveness
  peek(info: SessionInfo, lines?: number): Promise<string>
  usage(info: SessionInfo): ContextUsage | null

  // Surface
  // Return the session's tmux target, or null when it's unavailable.
  surface(info: SessionInfo): string | null
  /** The tmux window the session's terminal is in; absent: the session's own. */
  readonly window?: string
  sendKeys(info: SessionInfo, keys: string, opts?: { raw?: boolean; trailingKey?: string }): Promise<{ queued: boolean }>
  interrupt(info: SessionInfo): Promise<void>

  // Probe — detect and resolve blocking TUI states
  detectBlockingState(info: SessionInfo, tailText: string): BlockingState | null
  /** The session's last turn ended on the engine's auth failure (its login expired), from the engine's own record. Absent: the engine cannot say. */
  loginFailedTurn?(info: SessionInfo): LoginFailedTurn | null
  /** How a lapsed login is renewed from inside a session. Absent: hydra does not renew this engine's login. */
  readonly login?: LoginRenewal
  /** Its sessions keep the tool definitions they loaded until they are relaunched (Claude: a deferred tool's schema stays as first loaded), so a change of hydra's tools reaches a running one only by a relaunch (app/relaunch.ts). Absent: its sessions read the tools afresh. */
  readonly toolsFixedAtLaunch?: true
  /** When the session's pending self-scheduled wakeup fires (epoch ms; Claude: a ScheduleWakeup, read from its transcript), 'none' when it has
   *  none, 'unknown' when that cannot be read. A relaunch loses such a wakeup (crons it keeps), so one is not relaunched while it waits (app/relaunch.ts). */
  pendingWakeup?(info: SessionInfo): number | 'none' | 'unknown'
  /** The closing words of the last turn that ended in the chat `chatId`, with what `[threads] latest_status` decides on
   *  (shared/closing-turn.ts), read from the engine's own log; null when there are none. A fact, never a decision. */
  closingTurn(record: LogRecord, chatId: string): ClosingTurn | null
  /** ms the log rounds `ClosingTurn.at` down to; unset: exact. */
  readonly closingTimePrecisionMs?: number
  /** What a session said and was told in the chat `chatId`, from wherever this engine keeps it; null when it is gone. Absent when hydra cannot read this engine's chats. */
  chat?(record: LogRecord, chatId: string, aliases?: readonly string[]): SessionChat | null
  /** The log a running session is writing now, on this computer: watched and sized so an open page hears that it grew. Undefined when there is none. */
  logPath?(record: Parameters<NonNullable<EngineAdapter['chat']>>[0]): string | undefined
  /** The record's field that names a conversation, for an engine whose is not `claudeSessionId`. */
  readonly conversationField?: 'codexThreadId'
  /** The error its last turn ended on, by the engine's own word. Absent when only the chat's log can say, or nothing can. */
  stopError?(info: Pick<SessionInfo, 'sessionId'>): StopError | undefined
  /** The quota of the subscription this engine's own login draws on, as last read; a call may start a new read. */
  limits?(): Limit[]
  /** Another model than `model` (the one hydra launched the session with), read from persisted engine state if present (running or ended). */
  otherModel?(record: { sessionId: string; model?: string }): ChatResponse['otherModel']
  /** The id of the model its latest turn runs on when a mid-session /model switch changed it from `model`, the launch one; undefined: show the launch model. */
  runningModel?(record: RunningModelRecord): string | undefined
  /** The id of the conversation a running session is in now, which a /clear changes. */
  conversationNow?(info: Pick<SessionInfo, 'tmuxName' | 'host'>): string | undefined
  /** The conversation id persisted in this engine's own per-session state (running or ended), keyed by `sessionId`. */
  conversationOfSession?(sessionId: string): string | undefined
  /** Engine-specific CLI compatibility check on the already-located program. Returns `{ refusal }` (with `transient: true` for probe crashes/timeouts) or undefined. */
  preflight?(program: ResolvedEngineProgram): { readonly refusal: string; readonly transient?: true } | undefined
  /** Shared home-directory ownership for a resume continuation (e.g., Codex's CODEX_HOME). */
  resumeHome?(resume: ResumeContinuation): {
    readonly key: string
    readonly label: string
    owner(records: Iterable<SessionInfo>, replacing: string | undefined): SessionInfo | undefined
  } | undefined
  /** Runs `fn` with one read of what this engine looks up for every session (Claude: its status folder), dropped when `fn` returns.
   *  For a pass that only reports; a check made before acting on a session reads afresh. Absent: every lookup reads afresh anyway. */
  withOneRead?<T>(fn: () => T): T
  /** When a running session's last turn ended, while it is not in another; a change means a turn ended. */
  turnEndedAt(info: Pick<SessionInfo, 'tmuxName' | 'sessionId' | 'host'>): number | undefined
  /** The second sign-in this session's launches take when its login is gone (Claude: the fallback token); null when it has none. */
  loginFallback?(info: SessionInfo): LoginFallback | null
  /** The engine's live conversation id (Claude: from its status file, which changes on `/clear`). Absent when the engine does not track one. Delivery watches this to repeat holds; an engine with only `conversationNow` is not watched. */
  currentConversationId?(info: SessionInfo): string | undefined

  // Native continuation of a gone session. Pure: spawns nothing; respawn is the
  // neutral last tier. resume.kind says how a resume is confirmed, so callers
  // pick the executor from the plan, not from the provider.
  // { discover }: first, if the source lacks its native id and the provider can
  // learn it from the running execution, learn it, set it on the source and
  // report it as learnedId. Claude: pane discovery. Codex: never (launch and
  // reconnect assign its id).
  recoveryPlan(src: RecoverySource, opts?: { discover?: boolean }): RecoveryPlan

  // Ask a gone session one question through a read-only fork of its conversation
  // (a plan's fork, run in cwd, on model if given) and resolve with the answer text.
  // The original conversation is untouched, and the fork cannot reach Hydra. Rejects
  // on timeout, failure or an empty answer. Absent when this provider has no read-only,
  // Hydra-free one-shot fork; then no successor is offered ask_predecessor.
  askFork?(plan: ForkPlan, cwd: string, question: string, timeoutMs: number, model?: string): Promise<string>
}

/** Format context usage as "N%" or "?" for display. Metered: every list, status and health pass reads it once per session. */
export function formatContextPercent(adapter: EngineAdapter, info: SessionInfo): string {
  const u = metered('context %', () => adapter.usage(info))
  return u ? `${u.percent}%` : '?'
}
