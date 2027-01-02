import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, type Stats } from 'fs'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { randomUUID } from 'crypto'
import { tmpdir } from 'os'
import { basename, dirname, isAbsolute, join } from 'path'
import { CITED_NOT_FOUND, MAX_CITED_RESOLVE_PATHS, type AuthCapabilities, type ClaudeLaunchAnswer, type ClaudeLaunchSpec, type Host, type HostTask, type HostTaskAnswer, type HostView, type LocalInteractAction, type PaneTarget, type PullAnswer, type PullRequest, type PutAnswer, type PutRequest, type ScreenOpts, type SessionLiveness, type StartSpec, type StopOutcome, type WorktreeAnswer, type WorktreeOp } from '../../shared/host-protocol.js'
import { DEFAULT_TRANSCRIPT_PULL_BYTES, isSafeClaudeSessionId, MAX_TRANSCRIPT_CHUNK_BYTES, transcriptGenOf } from '../../shared/host-wire.js'
import { readClaudeStatus, withOneStatusRead } from '../../engines/claude-status.js'
import { snapshotConfinedFiles } from '../../engines/write-confinement.js'
import { claudeConfigDir } from '../../shared/constants.js'
import { askForkArgv, claudeLaunchCwd, cutConversation, dropCut, runFork } from '../claude-fork.js'
import { hasOwnClaudeAuth, hasOwnClaudeFallback, noteLoginLapsed, probeClaudeSignIn } from '../claude-signin.js'
import { claudeTrusts, preApproveClaudeTrust } from '../claude-trust.js'
import { atomicWriteFileSync } from '../atomic-write.js'
import { isContainedNoParentSymlinks } from '../remote-transcript-path.js'
import { nowMs } from '../../shared/clock.js'
import { readRange, transcriptPathFor } from '../usage.js'
import { detectPrUrl } from '../detect-pr.js'
import { preHandoffTask } from '../hooks.js'
import { removeLaunchFiles } from '../launch-files.js'
import { INBOX_DIR, SOCK_PATH, STATE_DIR, STATE_WRITABLE } from '../state-dir.js'
import { discardInboxFiles, prepareConfinedInbox, writeInboxFile } from '../confined-inbox.js'
import { spillIfLong } from '../quiet-send.js'
import { tmuxAsync, tmuxCreateSession, tmuxLiveness, tmuxTimedOut } from '../tmux.js'
import { exactTarget } from '../tmux-target.js'
import {
  adoptedKeepReason, checkUnpushedCommits, claimUsesWorktree, cleanScratchWorktrees, createWorktree, destroyWorktree,
  linkedWorktreeAt, processCwds, reattachWorktree, removeAdoptedWorktree, sessionScratchpads, staleReason, workAtRisk,
} from '../worktree-manager.js'
import { vitalsSnapshot } from '../vitals-snapshot.js'
import { mergeClaudeStatus, type VitalsSnapshot } from '../../shared/vitals-types.js'
import { findCited, readCited, resolve as resolveCited } from '../cited-files.js'
import { pullDiagnostics } from './diagnostics.js'
import { launchClaudeOnHost } from './local-launch.js'
import { PaneQueue, paneName } from './pane-queue.js'
import { pullPlainFile } from './pull-file.js'
import { collectClaudeStatus } from './remote-claude-status.js'

/** A pane's text may be large (a long `-J` tail on a loaded machine): it keeps the 5 s the pane probe always gave it. */
export const SCREEN_TIMEOUT_MS = 5_000
/** Every write into a pane. Longer than a read's TMUX_TIMEOUT_MS: typing a long message into a busy pane can outlast a read. */
export const INTERACT_TIMEOUT_MS = 3_000
/** The kill gets a read's patience: tmux answers a kill at once unless the server is hung. */
export const KILL_TIMEOUT_MS = 3_000
/** Tests shorten this. In the installed Codex TUI an immediate Enter can leave text in the composer; a settling interval submitted reliably. */
export const keyTiming = { settleMs: 250 }
/** Tests shorten these to check the hang bound without waiting 3 s. */
export const localTimeouts = { interactMs: INTERACT_TIMEOUT_MS, killMs: KILL_TIMEOUT_MS }

const run = (args: string[]): Promise<string> => tmuxAsync(args, localTimeouts.interactMs)

export type LocalHostOptions = {
  stateDir?: string
  spawnCwd?: string
  bridgeEndpoint?: string | (() => string | undefined)
  /** Authoritative Claude config dir for this host (defaults to `claudeConfigDir()` from env). */
  claudeConfigDir?: () => string
  /** Whether this process may write host state / delete launch files under `stateDir` (defaults to `true` for an explicit `stateDir`, else `STATE_WRITABLE`). */
  writable?: boolean
}

const HYDRA_SESSIONS_FILE = 'hydra-sessions.json'
const PULL_GRACE_MS = 60_000
const MAX_PULL_GRACE_IDS = 128

function loadHydraSessions(filePath: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
    for (const [sessionName, ids] of Object.entries(raw)) {
      if (typeof sessionName !== 'string' || !sessionName || !Array.isArray(ids)) continue
      out.set(sessionName, new Set(ids.filter((id): id is string => isSafeClaudeSessionId(id))))
    }
  } catch {}
  return out
}

function saveHydraSessions(filePath: string, map: ReadonlyMap<string, ReadonlySet<string>>): void {
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
    const obj: Record<string, string[]> = {}
    for (const [tmux, ids] of map) obj[tmux] = [...ids]
    atomicWriteFileSync(filePath, JSON.stringify(obj), 0o600)
  } catch {}
}

/** This machine. Asks tmux directly on every call: local liveness must never be a cached answer. */
export class LocalHost implements Host {
  private readonly hostStateDir: string
  private readonly spawnCwd: string | undefined
  private readonly inboxDir: string
  private readonly writable: boolean
  private readonly bridgeEndpointSource: () => string | undefined
  private readonly configDirSource: () => string
  private readonly hydraSessionsFile: string
  private readonly hydraSessions: Map<string, Set<string>>
  private readonly absentOnce = new Set<string>()
  private readonly pullGrace = new Map<string, number>()
  private readonly panes = new PaneQueue()

  constructor(o: LocalHostOptions = {}) {
    this.hostStateDir = o.stateDir ?? STATE_DIR
    this.spawnCwd = o.spawnCwd
    this.inboxDir = o.stateDir ? join(o.stateDir, 'inbox') : INBOX_DIR
    this.writable = o.writable ?? (o.stateDir !== undefined ? true : STATE_WRITABLE)
    this.configDirSource = o.claudeConfigDir ?? claudeConfigDir
    this.hydraSessionsFile = join(this.hostStateDir, HYDRA_SESSIONS_FILE)
    this.hydraSessions = loadHydraSessions(this.hydraSessionsFile)
    const ep = o.bridgeEndpoint
    this.bridgeEndpointSource = typeof ep === 'function'
      ? ep
      : ep !== undefined
        ? () => ep
        : () => (o.stateDir ? join(o.stateDir, 'daemon.sock') : SOCK_PATH)
  }

  get bridgeEndpoint(): string | undefined { return this.bridgeEndpointSource() }
  stateDir(): string { return this.hostStateDir }

  /** Hydra-owned session names on this host (recorded on `start`/`launch`, cleared on `stop`). Excludes unrelated sessions. */
  hydraTmuxNames(): ReadonlySet<string> { return new Set(this.hydraSessions.keys()) }

  /** Records a Hydra-launched tmux session and optional initial conversation ID. */
  recordHydraSession(tmuxName: string, claudeSessionId?: string): void {
    this.absentOnce.delete(tmuxName)
    let ids = this.hydraSessions.get(tmuxName)
    let changed = false
    if (!ids) { ids = new Set(); this.hydraSessions.set(tmuxName, ids); changed = true }
    if (claudeSessionId && isSafeClaudeSessionId(claudeSessionId) && !ids.has(claudeSessionId)) {
      ids.add(claudeSessionId)
      changed = true
    }
    if (changed && this.writable) saveHydraSessions(this.hydraSessionsFile, this.hydraSessions)
  }

  private retireIds(ids: ReadonlySet<string>): void {
    const now = nowMs()
    for (const [id, exp] of this.pullGrace) {
      if (exp <= now) this.pullGrace.delete(id)
    }
    const exp = now + PULL_GRACE_MS
    for (const id of ids) {
      this.pullGrace.delete(id)
      if (this.pullGrace.size >= MAX_PULL_GRACE_IDS) {
        const oldest = this.pullGrace.keys().next().value
        if (oldest !== undefined) this.pullGrace.delete(oldest)
      }
      this.pullGrace.set(id, exp)
    }
  }

  private dropSession(tmuxName: string): boolean {
    this.absentOnce.delete(tmuxName)
    const ids = this.hydraSessions.get(tmuxName)
    if (!ids) return false
    this.retireIds(ids)
    this.hydraSessions.delete(tmuxName)
    return true
  }

  /** Removes a stopped Hydra tmux session from transcript ownership (keeping its IDs in brief in-memory pull grace for final catch-up). */
  forgetHydraSession(tmuxName: string): void {
    if (this.dropSession(tmuxName) && this.writable) saveHydraSessions(this.hydraSessionsFile, this.hydraSessions)
  }

  /** Prunes Hydra sessions absent from two consecutive `liveRoots` snapshots (avoids racing an in-flight launch). */
  pruneAbsentHydraSessions(liveRoots: ReadonlySet<string>): void {
    let changed = false
    for (const tmuxName of [...this.hydraSessions.keys()]) {
      if (liveRoots.has(tmuxName)) {
        this.absentOnce.delete(tmuxName)
      } else if (this.absentOnce.has(tmuxName)) {
        if (this.dropSession(tmuxName)) changed = true
      } else {
        this.absentOnce.add(tmuxName)
      }
    }
    if (changed && this.writable) saveHydraSessions(this.hydraSessionsFile, this.hydraSessions)
  }

  /** True when `claudeSessionId` belongs to an active (or recently retired, within pull-grace) Hydra session on this host. */
  ownsTranscriptId(claudeSessionId: string): boolean {
    for (const ids of this.hydraSessions.values()) {
      if (ids.has(claudeSessionId)) return true
    }
    const grace = this.pullGrace.get(claudeSessionId)
    if (grace !== undefined) {
      if (grace > nowMs()) return true
      this.pullGrace.delete(claudeSessionId)
    }
    const sessionsDir = join(this.configDirSource(), 'sessions')
    return withOneStatusRead(() => {
      for (const tmuxName of this.hydraSessions.keys()) {
        if (readClaudeStatus(tmuxName, sessionsDir)?.sessionId === claudeSessionId) return true
      }
      return false
    })
  }

  sshTarget(): undefined { return undefined }
  authCapabilities(): AuthCapabilities { return { hasOwnAuth: hasOwnClaudeAuth(), hasOwnFallback: hasOwnClaudeFallback() } }
  private lastSnapshot: VitalsSnapshot | undefined
  reading(): { freeRamMB?: number } {
    const free = this.lastSnapshot?.pressure.freeRamMB
    return free === undefined ? {} : { freeRamMB: free }
  }
  cachedSnapshot(): VitalsSnapshot | undefined { return this.lastSnapshot }

  view(): HostView {
    return { liveness: tmuxName => tmuxLiveness(tmuxName) }
  }

  // Reads overlap (an RPC's and the status push's) and may finish out of order: each is numbered when it starts, and only a newer one replaces the cache.
  private readsStarted = 0
  private committedRead = 0

  private commitSnapshot(read: number, snap: VitalsSnapshot, incoming: VitalsSnapshot['claudeStatus']): VitalsSnapshot {
    const claudeStatus = mergeClaudeStatus(snap.roots, incoming, this.lastSnapshot?.claudeStatus)
    const full = claudeStatus !== undefined ? { ...snap, claudeStatus } : snap
    if (read > this.committedRead) { this.committedRead = read; this.lastSnapshot = full }
    return full
  }

  /** One async read of this machine's processes, panes and pressure (no `capture-pane`). Returns the merged snapshot, which it caches unless a newer read already has. */
  async snapshot(): Promise<VitalsSnapshot> {
    const read = ++this.readsStarted
    return this.commitSnapshot(read, await vitalsSnapshot(), undefined)
  }

  /** Full vitals + per-tmux Claude status (for `push_status`). Omits `claudeStatus` when `roots` failed so cached status is preserved. */
  async statusSnapshot(prevActivities?: ReadonlyMap<string, number>): Promise<VitalsSnapshot> {
    const read = ++this.readsStarted
    const snap = await vitalsSnapshot()
    const collected = await collectClaudeStatus(
      snap.roots,
      this.configDirSource(),
      tmuxName => tmuxAsync(['capture-pane', '-t', exactTarget(tmuxName), '-p'], 2_000),
      this.lastSnapshot?.claudeStatus,
      prevActivities,
    )
    return this.commitSnapshot(read, snap, collected)
  }

  /**
   * Creates the session and runs `command` as its first process; answers the state tmux reports just after ('unreachable' when it
   * did not answer). Throws what tmuxCreateSession throws: a failed or timed-out create leaves no session behind.
   * The create itself is tmuxCreateSession's own bounded sync call (its created-since check needs that order), as at every launch before it.
   */
  async start(spec: StartSpec): Promise<SessionLiveness> {
    const liveness = await tmuxCreateSession(spec.tmuxName, [spec.command])
    this.recordHydraSession(spec.tmuxName)
    return liveness
  }

  /** Launches an unconfined Claude session on this host using its own stateDir, auth, bridge socket, and tmux server. */
  async launch(spec: ClaudeLaunchSpec): Promise<ClaudeLaunchAnswer> {
    const res = await launchClaudeOnHost(spec, {
      stateDir: this.hostStateDir,
      spawnCwd: this.spawnCwd,
      bridgeEndpoint: this.bridgeEndpoint,
      configDir: this.configDirSource(),
      start: s => this.start(s),
    })
    if (res.ok) this.recordHydraSession(spec.tmuxName, res.claudeSessionId)
    return res
  }

  /**
   * Kills the session. 'stopped': it is gone (a kill that found no session counts). Otherwise it says why it cannot: tmux did not
   * answer in 3 s, or the kill failed and tmux still lists the session. Never throws.
   */
  async stop(tmuxName: string): Promise<StopOutcome> {
    try {
      await tmuxAsync(['kill-session', '-t', exactTarget(tmuxName)], localTimeouts.killMs)
      this.forgetHydraSession(tmuxName)
      return 'stopped'
    } catch (err) {
      if (tmuxTimedOut(err)) return 'unreachable'
      const dead = tmuxLiveness(tmuxName) === 'dead'
      if (dead) this.forgetHydraSession(tmuxName)
      return dead ? 'stopped' : 'still running'
    }
  }

  /** Removes a session's launch files under this host's `stateDir` synchronously (respecting `writable`) without touching tmux. Never throws. */
  cleanLaunchFiles(session: { tmuxName: string; sessionId: string }): Promise<'cleaned' | 'unreachable'> {
    try {
      removeLaunchFiles(session, this.writable, this.hostStateDir)
    } catch (err) {
      process.stderr.write(`host: cleanLaunchFiles ${session.tmuxName}: failed: ${reasonOf(err)}\n`)
    }
    return Promise.resolve('cleaned')
  }

  /**
   * Answers a question about a worktree on this disk (the kinds and their answers: WorktreeOp, WorktreeAnswer). Git failures come back
   * as the answer each kind defines; a throw is a bug and is not wrapped.
   */
  async worktree<O extends WorktreeOp>(op: O): Promise<WorktreeAnswer[O['kind']]> {
    return (worktreeAnswers[op.kind] as unknown as (o: O, defaultSpawnCwd: string | undefined) => Promise<WorktreeAnswer[O['kind']]>)(op, this.spawnCwd)
  }

  /** Writes on this disk (the kinds and their answers: PutRequest, PutAnswer). Outside input that is refused comes back as `{ ok: false, reason }`, never thrown. */
  async put<R extends PutRequest>(req: R): Promise<PutAnswer[R['kind']]> {
    return (putAnswers[req.kind] as unknown as (r: R, stateDir: string, inboxDir: string) => Promise<PutAnswer[R['kind']]>)(req, this.hostStateDir, this.inboxDir)
  }

  /** Reads files or diagnostics on this disk (PullRequest, PullAnswer). Read-only unless `unlinkDeadBridgeLife: true` is set (`reportBridgeExit`). */
  async pull<R extends PullRequest>(req: R): Promise<PullAnswer[R['kind']]> {
    return (pullAnswers[req.kind] as unknown as (r: R, ctx: PullContext) => Promise<PullAnswer[R['kind']]>)(req, {
      stateDir: this.hostStateDir, inboxDir: this.inboxDir, bridgeEndpoint: this.bridgeEndpoint, writable: this.writable,
      configDir: this.configDirSource, ownsTranscript: id => this.ownsTranscriptId(id),
    })
  }

  /** Runs a bounded job on this machine (the kinds and their answers: HostTask, HostTaskAnswer). A failure of the job comes back as the answer its kind defines; a throw is a bug. */
  async runTask<T extends HostTask>(task: T): Promise<HostTaskAnswer[T['kind']]> {
    return (taskAnswers[task.kind] as unknown as (t: T, stateDir: string, configDir: () => string) => Promise<HostTaskAnswer[T['kind']]>)(task, this.hostStateDir, this.configDirSource)
  }

  /** A pane's text as tmux prints it (callers trim); `lines` unset or 0 is the visible screen. Rejects when tmux fails or does not answer in time. */
  screen(target: PaneTarget, opts: ScreenOpts = {}): Promise<string> {
    const exactPane = exactTarget(paneName(target))
    return tmuxAsync(
      ['capture-pane', '-t', exactPane, ...(opts.ansi ? ['-e'] : []), '-p', ...(opts.joinWrapped ? ['-J'] : []), ...(opts.lines ? ['-S', `-${opts.lines}`] : [])],
      SCREEN_TIMEOUT_MS,
    )
  }

  /**
   * Writes into a pane. Actions on one pane run one after another, each complete, and a failed one does not poison the next;
   * `interrupt` goes at once. Rejects when tmux fails or does not answer in 3 s, or when a pinned pane was replaced.
   */
  interact(target: PaneTarget, action: LocalInteractAction): Promise<void> {
    const queue = paneName(target), exactPane = exactTarget(paneName(target))
    if (action.kind === 'interrupt') return this.panes.submit(queue, 'interrupt', () => run(['send-keys', '-t', exactPane, 'Escape']).then(() => {}))
    return this.panes.submit(queue, action.kind === 'literal' && !action.pinned ? 'pair' : 'queued', async () => {
      // `exact` is the web page's write. A pane scrolled back (tmux copy mode) takes keys as tmux commands, so it is left first.
      if (target.exact) await run(['copy-mode', '-q', '-t', exactPane])
      await perform(exactPane, action)
    })
  }
}

/** One answer per kind, each typed to its `WorktreeAnswer`: a handler returning the wrong kind's answer does not compile. */
const worktreeAnswers: { [K in WorktreeOp['kind']]: (op: Extract<WorktreeOp, { kind: K }>, defaultSpawnCwd: string | undefined) => Promise<WorktreeAnswer[K]> } = {
  reattach: op => reattachWorktree(op.repo, op.path, op.branch),
  adopt: op => linkedWorktreeAt(op.path),
  unpushed: op => checkUnpushedCommits(op.repo, op.branch),
  audit: async op => {
    let cwds: Promise<string[] | undefined> | undefined
    const cwdsOnce = () => cwds ??= processCwds()
    const reasons: (string | null)[] = []
    for (const item of op.items) {
      reasons.push(item.kind === 'own'
        ? item.keptBy ?? await workAtRisk(item.repo, item.path, item.branch)
        : await adoptedKeepReason(item.worktree, item.usedBy, undefined, cwdsOnce))
    }
    return reasons
  },
  create: async (op, defaultSpawnCwd) => {
    try {
      const baseCwd = op.spawnCwd ?? defaultSpawnCwd ?? process.cwd()
      const inUse = (p: string): string | null => {
        const users = (op.claims ?? []).filter(c => claimUsesWorktree(c, p)).map(c => c.sessionName)
        return users.length ? `${users.join(', ')} ${users.length > 1 ? 'are' : 'is'} working in it` : null
      }
      const wt = await createWorktree({ repoName: op.repoName, spawnCwd: baseCwd, branchName: op.branchName, dirSuffix: op.dirSuffix, inUse })
      // Pre-approve both the worktree and its main repository on this host's Claude config dir (STEP3.md; claudeTrusts checks main repo).
      const trusted = preApproveClaudeTrust([wt.worktreePath, wt.repoDir], claudeConfigDir())
      if (trusted.written.length) process.stderr.write(`host: pre-approved trust for worktree paths (${trusted.written.join(', ')})\n`)
      if (trusted.error) process.stderr.write(`host: trust pre-approval failed (non-fatal): ${trusted.error}\n`)
      return { ok: true, worktree: { repo: wt.repoDir, path: wt.worktreePath, branch: wt.branch } }
    } catch (err) {
      return { ok: false, reason: reasonOf(err) }
    }
  },
  destroy: op => destroyWorktree(op.repo, op.path, op.branch, op.force, op.keepBranch),
  remove_adopted: op => removeAdoptedWorktree(op.worktree, op.usedBy, undefined, op.force),
  clean_scratch: op => {
    const dirs = op.claudeSessionIds.flatMap(id => sessionScratchpads(id))
    const skip = (op.skipAdopted ?? []).filter(w => !staleReason(w)).map(w => w.path)
    return cleanScratchWorktrees(dirs, op.force, skip)
  },
}

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** One answer per kind, each typed to its `PutAnswer`: a handler returning the wrong kind does not compile. */
const putAnswers: { [K in PutRequest['kind']]: (req: Extract<PutRequest, { kind: K }>, stateDir: string, inboxDir: string) => Promise<PutAnswer[K]> } = {
  inbox_batch: async (req, _stateDir, inboxDir) => {
    const saved: string[] = []
    try {
      const confined = req.target.mode === 'confined' ? req.target : undefined
      const dir = confined ? prepareConfinedInbox(confined.workdir) : inboxDir
      for (const f of req.files) saved.push(writeInboxFile(dir, f.name, f.data, confined?.limits))
      return { ok: true, paths: saved }
    } catch (err) {
      discardInboxFiles(saved)
      return { ok: false, reason: reasonOf(err) }
    }
  },
  text_file: async (req, stateDir) => {
    try {
      return { ok: true, ...spillIfLong(req.text, join(stateDir, 'messages'), req.from, req.to) }
    } catch (err) { return { ok: false, reason: reasonOf(err) } }
  },
}

/** What a pull reads from the host that answers it. */
type PullContext = {
  stateDir: string; inboxDir: string; bridgeEndpoint: string | undefined; writable: boolean
  configDir: () => string; ownsTranscript: (id: string) => boolean
}

const pullAnswers: { [K in PullRequest['kind']]: (req: Extract<PullRequest, { kind: K }>, ctx: PullContext) => Promise<PullAnswer[K]> } = {
  confined: async (req, { inboxDir }) => {
    if (req.files.length > req.maxFiles) return { ok: false, reason: `at most ${req.maxFiles} ${req.maxFiles === 1 ? "file" : "files"} can be attached to one message` }
    const snap = snapshotConfinedFiles(req.policy, req.files, inboxDir)
    if ('refusal' in snap) return { ok: false, reason: snap.refusal }
    try { return { ok: true, files: snap.files.map(path => ({ name: basename(path), data: readFileSync(path) })) } } finally { snap.cleanup() }
  },
  file: async (req, { stateDir }) => pullPlainFile(req.path, req.maxBytes, stateDir),
  cited_resolve: async (req, { stateDir }) => {
    if (req.paths.length > MAX_CITED_RESOLVE_PATHS) return { ok: false, reason: `at most ${MAX_CITED_RESOLVE_PATHS} cited paths per request` }
    const found = await resolveCited(req.paths.map(path => ({ path, span: path })), req.folders, stateDir)
    return { ok: true, resolved: found.map(f => f ?? null) }
  },
  cited_read: async (req, { stateDir }) => {
    const found = (await findCited([{ path: req.path, span: req.path }], req.folders, stateDir))[0]!
    if (found.kind === 'not_found') return { ok: false, kind: 'not_found', reason: CITED_NOT_FOUND }
    if (found.kind === 'refused') return { ok: false, ...found }
    const got = await readCited(found.path, [...req.folders.worktrees, ...req.folders.launches], stateDir)
    return 'refused' in got ? { ok: false, kind: 'refused', reason: got.refused } : { ok: true, name: got.name, text: got.text, path: got.path }
  },
  transcript: async (req, { configDir, ownsTranscript }) => {
    if (!isSafeClaudeSessionId(req.claudeSessionId)) return { ok: false, reason: `invalid claudeSessionId "${req.claudeSessionId}"` }
    if (!Number.isSafeInteger(req.offset) || req.offset < 0) return { ok: false, reason: 'offset must be a non-negative integer' }
    if (!ownsTranscript(req.claudeSessionId)) return { ok: false, reason: `conversation ${req.claudeSessionId} does not belong to an active Hydra session on this host` }
    const path = transcriptPathFor(req.claudeSessionId, join(configDir(), 'projects'))
    if (!path) return { ok: false, reason: `no transcript found for conversation ${req.claudeSessionId}` }
    let st: Stats
    try { st = statSync(path) } catch (err) { return { ok: false, reason: reasonOf(err) } }
    if (!st.isFile()) return { ok: false, reason: 'transcript is not a regular file' }
    const gen = transcriptGenOf(st)
    const replaced = req.expectedGen !== undefined && req.expectedGen !== gen
    const reset = replaced || st.size < req.offset
    const readFrom = reset ? 0 : req.offset
    const limit = Math.min(req.maxBytes ?? DEFAULT_TRANSCRIPT_PULL_BYTES, MAX_TRANSCRIPT_CHUNK_BYTES)
    const toRead = Math.min(Math.max(0, st.size - readFrom), limit)
    let bytes: Uint8Array
    try { bytes = toRead > 0 ? new Uint8Array(readRange(path, readFrom, toRead)) : new Uint8Array(0) } catch (err) { return { ok: false, reason: reasonOf(err) } }
    return {
      ok: true,
      offset: readFrom,
      nextOffset: readFrom + bytes.length,
      bytes,
      gen,
      ...(reset && { reset: true }),
      eof: readFrom + bytes.length >= st.size,
    }
  },
  diagnostics: async (req, { stateDir, bridgeEndpoint, writable }) => pullDiagnostics(req, stateDir, bridgeEndpoint, writable),
}

/** One handler per kind, each typed to its `HostTaskAnswer`. */
const taskAnswers: { [K in HostTask['kind']]: (task: Extract<HostTask, { kind: K }>, stateDir: string, configDir: () => string) => Promise<HostTaskAnswer[K]> } = {
  ask_fork: task => runFork(askForkArgv(task.claudeSessionId, task.question, task.model), task.cwd, task.timeoutMs),
  detect_pr: task => detectPrUrl(task.cwd),
  pre_handoff: (task, stateDir) => preHandoffTask(task.subject, task.letter, join(stateDir, 'hooks', 'pre-handoff')),
  inspect_fork: async (task, _stateDir, configDirFn) => {
    if (!transcriptPathFor(task.claudeSessionId)) return { ok: false, kind: 'no_transcript', reason: `no transcript found for conversation ${task.claudeSessionId}` }
    const cwd = task.cwd ?? claudeLaunchCwd(task.claudeSessionId)
    if (!cwd) return { ok: false, kind: 'no_cwd', reason: `no launch directory recorded for conversation ${task.claudeSessionId}` }
    if (!existsSync(cwd)) return { ok: false, kind: 'cwd_missing', reason: `the source's launch directory ${cwd} no longer exists` }
    const configDir = configDirFn()
    return { ok: true, cwd, trusted: claudeTrusts(cwd, configDir), claudeConfigDir: configDir }
  },
  cut_fork: async task => {
    const res = await cutConversation(task.from, task.at, task.cwd, task.model)
    return 'error' in res ? { ok: false, reason: res.error } : { ok: true, id: res.id, at: res.at }
  },
  drop_cut: async task => {
    dropCut(task.id)
    return { ok: true }
  },
  stat: async (task, stateDir) => {
    if (!isAbsolute(task.path)) return { ok: false, reason: 'path must be absolute' }
    if (!isContainedNoParentSymlinks(dirname(task.path), stateDir, ['handoffs'])) {
      return { ok: false, reason: 'path must be inside handoffs directory' }
    }
    try {
      const lst = lstatSync(task.path)
      if (lst.isSymbolicLink()) return { ok: false, reason: 'symlinks are not allowed' }
      return { ok: true, exists: true, size: lst.size, isFile: lst.isFile() }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: true, exists: false, size: 0, isFile: false }
      return { ok: false, reason: reasonOf(err) }
    }
  },
  claude_auth: async (task, _stateDir, configDirFn) => {
    const configDir = configDirFn()
    if (task.action === 'mark_lapsed') await noteLoginLapsed(configDir)
    const { via } = await probeClaudeSignIn(configDir)
    return { status: via === 'fallback' ? 'needs-fallback' : via, hasOwnFallback: hasOwnClaudeFallback() }
  },
}

async function perform(exactPane: string, action: Exclude<LocalInteractAction, { kind: 'interrupt' }>): Promise<void> {
  switch (action.kind) {
    case 'keys':
      await run(['send-keys', '-t', exactPane, ...action.keys])
      return
    case 'paste': {
      // tmux refuses a command line past about 16 KB, so the text reaches the buffer by file (private to this call).
      const buffer = `hydra-${randomUUID()}`   // unique per call: a shared name lets concurrent pastes land in each other's pane
      const dir = await mkdtemp(join(tmpdir(), 'hydra-paste-'))
      try {
        const file = join(dir, 'text')
        // Strip ESC so pasted text containing `\x1b[201~` cannot break out of tmux bracketed paste into raw TUI input.
        await writeFile(file, action.text.replaceAll('\x1b', ''), { mode: 0o600 })
        await run(['load-buffer', '-b', buffer, file])
      } finally { await rm(dir, { recursive: true, force: true }) }
      // -d deletes the buffer only after a successful paste, so a failed paste removes it here.
      try { await run(['paste-buffer', '-p', '-d', '-b', buffer, '-t', exactPane]) } catch (err) {
        await run(['delete-buffer', '-b', buffer]).catch(() => {})
        throw err
      }
      return
    }
    case 'literal': {
      const trailingKey = action.trailingKey ?? 'Enter'
      if (!action.pinned) {
        await run(['send-keys', '-t', exactPane, '-l', action.text])
        await run(['send-keys', '-t', exactPane, trailingKey])
        return
      }
      // Window names can be reused during surface repair. Pin both the pane and its process so neither a replacement nor a
      // respawn receives this action's remainder.
      const pinned = await paneIdentity(exactPane)
      await action.pinned.ready(pinned.paneId)
      await assertSamePane(pinned)
      await run(['send-keys', '-t', pinned.paneId, '-l', action.text])
      await Bun.sleep(keyTiming.settleMs)
      await assertSamePane(pinned)
      await run(['send-keys', '-t', pinned.paneId, trailingKey])
    }
  }
}

async function paneIdentity(exactPane: string): Promise<{ paneId: string; pid: string }> {
  const stdout = await run(['display-message', '-p', '-t', exactPane, '#{pane_id} #{pane_pid} #{pane_dead}'])
  const match = /^(%\d+) (\d+) 0$/.exec(stdout.trim())
  if (!match) throw new Error(`Codex key target is unavailable: ${exactPane}`)
  return { paneId: match[1]!, pid: match[2]! }
}

async function assertSamePane(pane: { paneId: string; pid: string }): Promise<void> {
  const current = await paneIdentity(pane.paneId)
  if (current.paneId !== pane.paneId || current.pid !== pane.pid) {
    throw new Error('Codex key target changed during submission; remaining keys were not sent')
  }
}
