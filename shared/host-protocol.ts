import type { ChatPlatform } from '../config/types.js'
import type { InboxLimits } from '../config/write-confinement.js'
import type { BridgeLifeEvent } from './bridge-life.js'
import type { SessionType } from './constants.js'
import type { EngineName } from './engines/index.js'
import type { LaunchPolicy } from './launch-policy.js'
import type { VitalsSnapshot } from './vitals-types.js'

/**
 * A session's own git worktree: the repository it was cut from, the folder, and the branch checked out there. The three are
 * known together or not at all: the branch is the one the worktree was created on, never derived from a session's name
 * (a revived session keeps its predecessor's branch under a new name).
 */
export type SessionWorktree = { repo: string; path: string; branch: string }
export type AdoptedWorktree = SessionWorktree & { birthtimeMs: number /* the folder's own, to tell it from one created again at the same path; `branch` is for display */ }

export type LinkedWorktree = { ok: true; worktree: AdoptedWorktree } | { ok: false; reason: string }
export type ReattachResult = 'present' | 'attached' | 'branch-gone' | 'failed'

export type DetectResult =
  | { ok: true; url: string }
  | { ok: false; reason: string }

/**
 * The pre-handoff check as the host runs it: the letter must exist and be non-empty (a relative path means the session's dir), then
 * the hook judges it. `letter` absent is a missing letter. `path` is the letter's absolute path.
 */
export type PreHandoffAnswer =
  | { ok: true; path: string }
  | { ok: false; kind: 'letter'; path: string | undefined }
  | { ok: false; kind: 'hook'; output: string }

/** What the hooks read about a session. Main has no SessionInfo, so hooks take only this (it has no thread and no worktree). */
export type HookSubject = {
  tmuxName: string
  sessionId: string
  threadId?: string
  engine?: EngineName
  claudeSessionId?: string
  codexHomeName?: string
  sessionType?: SessionType
  policy?: LaunchPolicy
  worktree?: SessionWorktree
  sessionMetadata?: { cwd: string }
}

/**
 * What a session's host says about the session's execution. 'unreachable' means the host could not answer (a hung
 * tmux): it concludes nothing, and is never read as 'dead'.
 */
export type SessionLiveness = 'alive' | 'dead' | 'unreachable'

/** A session is gone only when its host says dead. 'unreachable' is not dead: callers act on dead for good (mark dead, recover over), while this at worst waits for the next look. */
export const notKnownDead = (l: SessionLiveness): boolean => l !== 'dead'

/** What a host says about its sessions. Liveness comes from the host's own tmux, never from a guess. */
export interface HostView {
  liveness(tmuxName: string): SessionLiveness
}

/** A pane: a session's tmux name, and an optional window name within it. */
/** `exact`: an old name, kept for the wire. Every target is exact now (infra/tmux-target.ts); this one also has a queued write, so not an `interrupt`, leave tmux's scrollback view first. A host on older code needs it to match this session only. */
export type PaneTarget = { tmuxName: string; window?: string; exact?: boolean }

/** `lines`: that many lines of scrollback above the visible screen. `ansi`: keep colors. `joinWrapped`: rejoin wrapped lines. */
export type ScreenOpts = { lines?: number; ansi?: boolean; joinWrapped?: boolean }

/**
 * A write into a pane. `keys`: arguments to `send-keys`: key names, or `-l -- <text>`. `literal`: typed text, then `trailingKey` (default Enter) in the same
 * serialized action. `paste`: bracketed paste of `text` (any length) through a
 * tmux buffer the host names uniquely per call; the host strips `\x1b` so text
 * cannot break out of bracketed paste, and the caller sends its own Enter. `interrupt`: Escape, not queued behind other actions on the pane, but it waits for an unpinned `literal` already typing so it never lands between the text and its key.
 */
export type InteractAction =
  | { kind: 'keys'; keys: string[] }
  | { kind: 'literal'; text: string; trailingKey?: string }
  | { kind: 'paste'; text: string }
  | { kind: 'interrupt' }

/**
 * What only the local host takes: a `literal` that pins the pane. `pinned`: the pane is pinned (id and process) before the text, `ready` runs once pinned
 * with the pane's id and may wait on the pane (a throw sends nothing), and no key goes to a pane that was replaced or respawned in between.
 * `ready` is a function, so this action cannot cross a host boundary: it is Codex's, and Codex is pinned to the local host.
 */
export type LocalInteractAction = Exclude<InteractAction, { kind: 'literal' }> | { kind: 'literal'; text: string; trailingKey?: string; pinned?: { ready: (paneId: string) => Promise<void> } }

declare const hostNameBrand: unique symbol
/**
 * The name of a machine that runs sessions: `local`, or a `[hosts.<name>]` of hydra.toml. Branded: the only makers are `LOCAL_HOST` and the config
 * parser (config/load-hosts.ts), so no other code can write a name the config does not declare. A record read from disk is cast to it, which is why
 * `hosts.of` answers for a name the config no longer has.
 */
export type HostName = string & { readonly [hostNameBrand]: true }
/** What ssh may be given as a destination: a host name or `user@host`, no leading `-` (an option), no whitespace or control characters. The one check, for the config loader and `hydra attach`. */
export const isValidSshTarget = (t: string): boolean => /^[^\s\x00-\x1f\x7f-][^\s\x00-\x1f\x7f]*$/.test(t)

export const LOCAL_HOST = 'local' as HostName
/** What a `[hosts.<name>]` name may be: lowercase letters, digits and "-", at most 24 characters. It is part of a socket path, so no more. */
export const HOST_NAME_RE = /^[a-z0-9][a-z0-9-]{0,23}$/

/** A session to create: its tmux name and the shell command its first process runs. */
export type StartSpec = { tmuxName: string; command: string }

/** A live session's worktree claims, sent to the host that owns the disk so `real()` and `staleReason()` run there. */
export type WorktreeClaim = {
  sessionName: string
  ownPath?: string
  cwd?: string
  adopted?: AdoptedWorktree[]
}

/** How a host-launched Claude session signed in. */
export type LaunchSignInVia = 'login' | 'fallback' | 'api-key'

/** Mutually exclusive Claude launch modes (impossible fork+resume or missing prompt/id states are unrepresentable). */
export type ClaudeLaunchMode =
  | { kind: 'fresh'; assignedClaudeSessionId?: string; prompt: string }
  | { kind: 'fork'; forkFromClaudeSessionId: string; prompt: string }
  | { kind: 'resume'; resumeClaudeSessionId: string }

/** Structured, shell-free specification for launching an unconfined Claude session on a host. */
export type ClaudeLaunchSpec = {
  tmuxName: string
  sessionId: string
  model: string
  platform: ChatPlatform
  mode: ClaudeLaunchMode
  threadId?: string
  sessionType?: SessionType
  cwd?: string
  worktreePath?: string
  sessionToken?: string
  fallbackOAuthToken?: string
  /** The daemon keeps its fallback token back, because the host said its login holds: launch on that login. */
  loginHolds?: boolean
  decisionsEnabled?: boolean
  continued?: boolean
  ownTimers?: boolean
  disallowedTools?: string[]
  tools?: string[]
}

/** Result of `Host.launch`: host-local log paths and sign-in mode, or a refusal reason. */
export type ClaudeLaunchAnswer =
  | {
      ok: true
      liveness: SessionLiveness
      launchCwd: string
      spawnLogPath?: string
      exitFilePath: string
      stderrLogPath: string
      debugLogPath: string
      claudeSessionId?: string
      signInVia?: LaunchSignInVia
      channelNote?: string
    }
  | Refused

/** Result of `clean_scratch` on a host's own disk. */
export type CleanScratchResult = { removed: string[]; kept: Array<{ path: string; reason: string }> }

/** `stop`'s answer: gone, or why the host cannot say it is: tmux did not answer in time, or the session is still there after the kill failed. */
export type StopOutcome = 'stopped' | 'unreachable' | 'still running'

/**
 * One row of an `audit`: a worktree to judge, with what the daemon's own records already decided. `own`: a session's own worktree;
 * `keptBy` is its succession verdict (other live sessions work in it), and only when null does the host check for work at risk.
 * `made`: one the session made itself; `usedBy` names the other live sessions whose records claim the folder, and the host adds
 * what only it can see (a lock, a process inside it, work at risk).
 */
export type AuditItem =
  | { kind: 'own'; repo: string; path: string; branch: string; keptBy: string | null }
  | { kind: 'made'; worktree: AdoptedWorktree; usedBy: readonly string[] }

/**
 * A question about a git worktree on the host's disk. One kind per question; `WorktreeAnswer` types each answer.
 * `reattach`: put a pruned folder back on its existing branch. `adopt`: what git says the folder is. `unpushed`: commits on the
 * branch no remote has; its own kind because boot recovery asks it alone, for one branch.
 * `audit`: why each item would be kept at kill, or null; the host reads its process list once for the whole call.
 */
export type WorktreeOp =
  | { kind: 'reattach'; repo: string; path: string; branch: string }
  | { kind: 'adopt'; path: string }
  | { kind: 'unpushed'; repo: string; branch: string }
  | { kind: 'audit'; items: readonly AuditItem[] }
  | { kind: 'create'; repoName: string; spawnCwd?: string; branchName: string; dirSuffix: string; claims?: readonly WorktreeClaim[] }
  | { kind: 'destroy'; repo: string; path: string; branch: string; force?: boolean; keepBranch?: boolean }
  | { kind: 'remove_adopted'; worktree: AdoptedWorktree; usedBy: string[]; force?: boolean }
  | { kind: 'clean_scratch'; claudeSessionIds: string[]; force?: boolean; skipAdopted?: AdoptedWorktree[] }

/**
 * `reattach`: 'failed' is also the answer when the repo cannot be read (a volume not mounted, git timing out), so a caller
 * refuses the revive as unavailable, never 'branch-gone'. 'present': the folder is already there, so the host owns the question
 * and a caller never reads the folder from its own disk. A host that cannot answer in time must answer 'failed' too (no host does yet, local git calls aside). `unpushed`: -1 is "could not tell" (a git error with the branch
 * present), never a count. `audit`: one entry per item, in order.
 */
export type WorktreeAnswer = {
  reattach: ReattachResult
  adopt: LinkedWorktree
  unpushed: number
  audit: (string | null)[]
  create: { ok: true; worktree: SessionWorktree } | Refused
  destroy: string | null
  remove_adopted: string | null
  clean_scratch: CleanScratchResult
}

/** A refusal of outside input (a full inbox, a link where a folder should be, a file over the limit, a path the session may not send): data, so no host call throws for it (an unexpected bug still throws). `reason` is the text a person is shown. */
export type Refused = { ok: false; reason: string }

/** A file transferred to or from a host's disk (`put` `inbox_batch`, `pull` `confined` / `file`). */
export type InboxFile = { name: string; data: Uint8Array }

/** Where an inbox batch lands: the shared inbox of the host's state folder, or a write-confined session's own `<workdir>/.inbox`, with the limits the host enforces on it. */
export type InboxTarget = { mode: 'shared' } | { mode: 'confined'; workdir: string; limits: InboxLimits }

/** The folders of a chat's sessions on one host: the worktrees they made, and where they were launched. */
export type CitedFolders = { worktrees: string[]; launches: string[] }

/** Maximum number of paths sent in one `cited_resolve` batch RPC. */
export const MAX_CITED_RESOLVE_PATHS = 200
/** The largest cited file shown, in bytes. */
export const MAX_CITED_BYTES = 400 * 1024
/** What a person is shown when a cited name leads to no one file. Code tells it from other refusals by `kind`, never by these words. */
export const CITED_NOT_FOUND = 'it was not found, more than one file has that name, or hydra does not show it'

/**
 * A write on the host's disk. One kind per thing written; `PutAnswer` types each answer. Bytes are `Uint8Array` here; they cross a wire as base64 (shared/host-wire.ts).
 * `inbox_batch`: one RPC's files, saved all or none (a refused file leaves no file of that RPC behind). `putFilesToHost` sends one RPC per file for remote `shared` uploads, so earlier files stay saved if a later RPC fails. `text_file`: a long message saved for the recipient to read; the host owns where.
 */
export type PutRequest =
  | { kind: 'inbox_batch'; target: InboxTarget; files: readonly InboxFile[] }
  | { kind: 'text_file'; text: string; from: string; to: string }

/**
 * `inbox_batch`: the paths saved, one per file in order. `text_file`: what the recipient is shown (`text`: the message itself when it is short, else its head and the path) and
 * the path it was saved under (absent when it was short and nothing was written).
 */
export type PutAnswer = {
  inbox_batch: { ok: true; paths: string[] } | Refused
  text_file: { ok: true; text: string; path?: string } | Refused
}

/**
 * A read of files on the host's disk. `confined`: the `files` a write-confined session named to attach, checked as `snapshotConfinedFiles` checks them (the decision on the path, the
 * open without following a link, one name only, the size limit) on the host; the answer is the bytes of each, in order. One refusal refuses all.
 */
/** A file as the session's tool call named it: not trusted here, checked by the host that reads it (`snapshotConfinedFiles`). */
export type RequestedFile = unknown
export type DiagnosticsRequest = {
  kind: 'diagnostics'
  sessionId: string
  pid?: number
  /** Explicit opt-in for `reportBridgeExit`: deletes the bridge-life file when the pid is dead. Default false keeps `pull` read-only and idempotent. */
  unlinkDeadBridgeLife?: boolean
  spawnLogPath?: string
  exitFilePath?: string
  stderrLogPath?: string
  debugLogPath?: string
}
export type DiagnosticsAnswer =
  | {
      ok: true
      tail: string[]
      exitFileExists?: boolean
      exitFileLines?: string[]
      stderrTail?: string[]
      debugTail?: string[]
      bridgeLife?: BridgeLifeEvent[]
      pidAlive?: boolean
      bridgeLifePath?: string
    }
  | Refused
export type PullRequest =
  | { kind: 'confined'; policy: NonNullable<LaunchPolicy['canOnlyWriteTo']>; files: readonly RequestedFile[]; maxFiles: number }
  | { kind: 'file'; path: string; maxBytes: number }
  | { kind: 'cited_resolve'; folders: CitedFolders; paths: string[] }
  | { kind: 'cited_read'; folders: CitedFolders; path: string }
  | { kind: 'transcript'; claudeSessionId: string; offset: number; expectedGen?: string; maxBytes?: number }
  | DiagnosticsRequest

/** Why `cited_read` shows nothing: the name leads to no one file, or to a file that is not shown. */
export type CitedRefusalKind = 'not_found' | 'refused'

/** `confined`: each file's bytes and the name to send it as, or the refusal's text. Names are unique within one answer: the host owns that (locally, the snapshot's `${i}-` prefix). */
export type PullAnswer = {
  confined: { ok: true; files: InboxFile[] } | Refused
  file: { ok: true; file: InboxFile } | Refused
  cited_resolve: { ok: true; resolved: (string | null)[] } | Refused
  cited_read: { ok: true; name: string; text: string; path: string } | (Refused & { kind: CitedRefusalKind })
  transcript: { ok: true; offset: number; nextOffset: number; bytes: Uint8Array; gen?: string; reset?: boolean; eof: boolean } | Refused
  diagnostics: DiagnosticsAnswer
}

/**
 * A bounded job the host runs on its own machine. One kind per job and never a shell string; `HostTaskAnswer` types each answer.
 * `ask_fork`: one question to a read-only fork of a finished Claude conversation, run in `cwd` (the fork has no Hydra identity).
 * `detect_pr`: the open PR of the branch checked out in `cwd`. `pre_handoff`: the handoff letter's checks and the user's pre-handoff hook on the
 * session's machine; `letter` is the path the session named (relative means the session's dir).
 * `claude_auth`: what a Claude launch there would sign in with now. `mark_lapsed` first records that its login stopped a session.
 */
export type HostTask =
  | { kind: 'ask_fork'; claudeSessionId: string; cwd: string; question: string; model?: string; timeoutMs: number }
  | { kind: 'detect_pr'; cwd: string }
  | { kind: 'pre_handoff'; subject: HookSubject; letter: string | undefined }
  | { kind: 'inspect_fork'; claudeSessionId: string; cwd?: string }
  | { kind: 'cut_fork'; from: string; at: string; cwd: string; model?: string }
  | { kind: 'drop_cut'; id: string }
  | { kind: 'stat'; path: string }
  | { kind: 'claude_auth'; action: 'status' | 'mark_lapsed' }

/** Why `inspect_fork` refused a conversation on the owning host's disk. */
export type InspectForkErrorKind = 'no_transcript' | 'no_cwd' | 'cwd_missing'

/**
 * `ask_fork`: the answer, or why there is none (a timeout, a failed or empty fork, a gone folder): data, not thrown (an unexpected bug still throws).
 * `detect_pr`: the PR's URL, or the text a person is shown. `pre_handoff`: the letter's absolute path; refused when the letter is missing or empty,
 * or the hook says no (a hook that gives no verdict is `ok`: it fails open).
 * `inspect_fork`: transcript + cwd + trust state on the host's disk, or typed failure kind. `cut_fork`: new cut conversation id & timestamp. `drop_cut`: best-effort removal.
 * `stat`: metadata-only existence/size check for an absolute path contained under `<stateDir>/handoffs/` (rejects symlinks; never returns file bytes).
 * `claude_auth`: 'needs-fallback' when its login does not hold (and it has no API key); never a secret.
 */
export type HostTaskAnswer = {
  ask_fork: { ok: true; text: string } | Refused
  detect_pr: DetectResult
  pre_handoff: PreHandoffAnswer
  inspect_fork: { ok: true; cwd: string; trusted: boolean; claudeConfigDir: string } | { ok: false; kind: InspectForkErrorKind; reason: string }
  cut_fork: { ok: true; id: string; at: string } | Refused
  drop_cut: { ok: true }
  stat: { ok: true; exists: boolean; size: number; isFile: boolean } | Refused
  claude_auth: { status: 'api-key' | 'login' | 'needs-fallback'; hasOwnFallback: boolean }
}

/** What a host can sign a Claude launch in with besides its login. `hasOwnAuth`: an API key or a fallback token of its own; `hasOwnFallback`: the token. */
export type AuthCapabilities = { hasOwnAuth: boolean; hasOwnFallback: boolean }

/**
 * A machine that runs sessions. `LocalHost` is the one the daemon runs on; `WsHost` drives another over a multiplexed WSS link. Every answer is one a caller can act on
 * whichever host gave it, and a host that cannot answer says so in the kind's own terms ('unreachable') or rejects (`HostUnreachableError`), never as 'dead' or empty.
 */
export interface Host {
  /** Where a session on this host reaches the daemon (its `DAEMON_SOCK`): a path on that host's own disk, or undefined when not yet known. */
  readonly bridgeEndpoint: string | undefined
  /** This host's Hydra state dir on its own disk, or undefined when not yet known. */
  stateDir(): string | undefined
  view(): HostView
  /** As the host last said it; both false for one that has not connected since the daemon started. */
  authCapabilities(): AuthCapabilities
  /** What the ssh destination is for attaching a terminal to a session on this host (`hydra attach`); undefined for `local`, undeclared hosts, and declared remote hosts without `ssh`. */
  sshTarget(): string | undefined
  /** What the host's last good snapshot said about its free RAM, while that snapshot is fresh; undefined when the host is not known to be answering (`local` always answers). */
  reading(): { freeRamMB?: number } | undefined
  /** Synchronous access to the host's latest fresh snapshot (`undefined` when disconnected or stale on remote hosts). */
  cachedSnapshot(): VitalsSnapshot | undefined
  snapshot(): Promise<VitalsSnapshot>
  start(spec: StartSpec): Promise<SessionLiveness>
  launch(spec: ClaudeLaunchSpec): Promise<ClaudeLaunchAnswer>
  stop(tmuxName: string): Promise<StopOutcome>
  /** Removes a session's launch files (prompt/token/OAuth, plus local restricted files) on this host without touching tmux. Never rejects on unreachable hosts. */
  cleanLaunchFiles(session: { tmuxName: string; sessionId: string }): Promise<'cleaned' | 'unreachable'>
  screen(target: PaneTarget, opts?: ScreenOpts): Promise<string>
  interact(target: PaneTarget, action: InteractAction): Promise<void>
  worktree<O extends WorktreeOp>(op: O): Promise<WorktreeAnswer[O['kind']]>
  put<R extends PutRequest>(req: R): Promise<PutAnswer[R['kind']]>
  pull<R extends PullRequest>(req: R): Promise<PullAnswer[R['kind']]>
  runTask<T extends HostTask>(task: T): Promise<HostTaskAnswer[T['kind']]>
}
