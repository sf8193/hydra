import { readFileSync } from 'fs'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { randomUUID } from 'crypto'
import { tmpdir } from 'os'
import { join } from 'path'
import { basename } from 'path'
import type { Host, HostTask, HostTaskAnswer, HostView, LocalInteractAction, PaneTarget, PullAnswer, PullRequest, PutAnswer, PutRequest, ScreenOpts, SessionLiveness, StartSpec, StopOutcome, WorktreeAnswer, WorktreeOp } from '../../shared/host-protocol.js'
import { snapshotConfinedFiles } from '../../engines/write-confinement.js'
import { askForkArgv, runFork } from '../claude-fork.js'
import { detectPrUrl } from '../detect-pr.js'
import { preHandoffTask } from '../hooks.js'
import { INBOX_DIR, SOCK_PATH, STATE_DIR } from '../state-dir.js'
import { discardInboxFiles, prepareConfinedInbox, writeInboxFile } from '../confined-inbox.js'
import { spillIfLong } from '../quiet-send.js'
import { exactSession, tmuxAsync, tmuxCreateSession, tmuxLiveness, tmuxTimedOut, exactSessionPane } from '../tmux.js'
import { adoptedKeepReason, checkUnpushedCommits, linkedWorktreeAt, processCwds, reattachWorktree, workAtRisk } from '../worktree-manager.js'
import { vitalsSnapshot } from '../vitals-snapshot.js'
import type { VitalsSnapshot } from '../../shared/vitals-types.js'
import { PaneQueue, paneName } from './pane-queue.js'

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

/** What tmux is given for a pane: it matches a bare session name by prefix too. */
const tmuxTarget = (t: PaneTarget): string => (t.exact ? exactSessionPane(t.tmuxName) + (t.window ?? '') : paneName(t))

/** This machine. Asks tmux directly on every call: local liveness must never be a cached answer. */
export class LocalHost implements Host {
  readonly bridgeEndpoint: string
  private readonly stateDir: string
  private readonly inboxDir: string
  private readonly panes = new PaneQueue()

  constructor(stateDir?: string) {
    this.stateDir = stateDir ?? STATE_DIR
    this.inboxDir = stateDir ? join(stateDir, 'inbox') : INBOX_DIR
    this.bridgeEndpoint = stateDir ? join(stateDir, 'daemon.sock') : SOCK_PATH
  }

  sshTarget(): undefined { return undefined }
  private freeRamMB: number | undefined
  reading(): { freeRamMB?: number } { return this.freeRamMB === undefined ? {} : { freeRamMB: this.freeRamMB } }

  view(): HostView {
    return { liveness: tmuxName => tmuxLiveness(tmuxName) }
  }

  /** One async read of this machine's processes, panes and pressure: the vitals tick's reading, asked of the host. */
  async snapshot(): Promise<VitalsSnapshot> {
    const snap = await vitalsSnapshot()
    this.freeRamMB = snap.pressure.freeRamMB
    return snap
  }

  /**
   * Creates the session and runs `command` as its first process; answers the state tmux reports just after ('unreachable' when it
   * did not answer). Throws what tmuxCreateSession throws: a failed or timed-out create leaves no session behind.
   * The create itself is tmuxCreateSession's own bounded sync call (its created-since check needs that order), as at every launch before it.
   */
  async start(spec: StartSpec): Promise<SessionLiveness> {
    return tmuxCreateSession(spec.tmuxName, [spec.command])
  }

  /**
   * Kills the session. 'stopped': it is gone (a kill that found no session counts). Otherwise it says why it cannot: tmux did not
   * answer in 3 s, or the kill failed and tmux still lists the session. Never throws.
   */
  async stop(tmuxName: string): Promise<StopOutcome> {
    try {
      await tmuxAsync(['kill-session', '-t', exactSession(tmuxName)], localTimeouts.killMs)
      return 'stopped'
    } catch (err) {
      if (tmuxTimedOut(err)) return 'unreachable'
      return tmuxLiveness(tmuxName) === 'dead' ? 'stopped' : 'still running'
    }
  }

  /**
   * Answers a question about a worktree on this disk (the kinds and their answers: WorktreeOp, WorktreeAnswer). Git failures come back
   * as the answer each kind defines; a throw is a bug and is not wrapped.
   */
  async worktree<O extends WorktreeOp>(op: O): Promise<WorktreeAnswer[O['kind']]> {
    return (worktreeAnswers[op.kind] as unknown as (o: O) => Promise<WorktreeAnswer[O['kind']]>)(op)
  }

  /** Writes on this disk (the kinds and their answers: PutRequest, PutAnswer). Outside input that is refused comes back as `{ ok: false, reason }`, never thrown. */
  async put<R extends PutRequest>(req: R): Promise<PutAnswer[R['kind']]> {
    return (putAnswers[req.kind] as unknown as (r: R, stateDir: string, inboxDir: string) => Promise<PutAnswer[R['kind']]>)(req, this.stateDir, this.inboxDir)
  }

  /** Reads files on this disk (PullRequest, PullAnswer). Read-only: the copies the confined checks make are removed before the answer. */
  async pull<R extends PullRequest>(req: R): Promise<PullAnswer[R['kind']]> {
    return (pullAnswers[req.kind] as unknown as (r: R, inboxDir: string) => Promise<PullAnswer[R['kind']]>)(req, this.inboxDir)
  }

  /** Runs a bounded job on this machine (the kinds and their answers: HostTask, HostTaskAnswer). A failure of the job comes back as the answer its kind defines; a throw is a bug. */
  async runTask<T extends HostTask>(task: T): Promise<HostTaskAnswer[T['kind']]> {
    return (taskAnswers[task.kind] as unknown as (t: T, stateDir: string) => Promise<HostTaskAnswer[T['kind']]>)(task, this.stateDir)
  }

  /** A pane's text as tmux prints it (callers trim); `lines` unset or 0 is the visible screen. Rejects when tmux fails or does not answer in time. */
  screen(target: PaneTarget, opts: ScreenOpts = {}): Promise<string> {
    const pane = tmuxTarget(target)
    return tmuxAsync(
      ['capture-pane', '-t', pane, ...(opts.ansi ? ['-e'] : []), '-p', ...(opts.joinWrapped ? ['-J'] : []), ...(opts.lines ? ['-S', `-${opts.lines}`] : [])],
      SCREEN_TIMEOUT_MS,
    )
  }

  /**
   * Writes into a pane. Actions on one pane run one after another, each complete, and a failed one does not poison the next;
   * `interrupt` goes at once. Rejects when tmux fails or does not answer in 3 s, or when a pinned pane was replaced.
   */
  interact(target: PaneTarget, action: LocalInteractAction): Promise<void> {
    const queue = paneName(target), pane = tmuxTarget(target)
    if (action.kind === 'interrupt') return this.panes.submit(queue, 'interrupt', () => run(['send-keys', '-t', pane, 'Escape']).then(() => {}))
    return this.panes.submit(queue, action.kind === 'literal' && !action.pinned ? 'pair' : 'queued', async () => {
      // `exact` is the web page's write. A pane scrolled back (tmux copy mode) takes keys as tmux commands, so it is left first.
      if (target.exact) await run(['copy-mode', '-q', '-t', pane])
      await perform(pane, action)
    })
  }
}

/** One answer per kind, each typed to its `WorktreeAnswer`: a handler returning the wrong kind's answer does not compile. */
const worktreeAnswers: { [K in WorktreeOp['kind']]: (op: Extract<WorktreeOp, { kind: K }>) => Promise<WorktreeAnswer[K]> } = {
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

const pullAnswers: { [K in PullRequest['kind']]: (req: Extract<PullRequest, { kind: K }>, inboxDir: string) => Promise<PullAnswer[K]> } = {
  confined: async (req, inboxDir) => {
    if (req.files.length > req.maxFiles) return { ok: false, reason: `at most ${req.maxFiles} ${req.maxFiles === 1 ? "file" : "files"} can be attached to one message` }
    const snap = snapshotConfinedFiles(req.policy, req.files, inboxDir)
    if ('refusal' in snap) return { ok: false, reason: snap.refusal }
    try { return { ok: true, files: snap.files.map(path => ({ name: basename(path), data: readFileSync(path) })) } } finally { snap.cleanup() }
  },
}

/** One handler per kind, each typed to its `HostTaskAnswer`. */
const taskAnswers: { [K in HostTask['kind']]: (task: Extract<HostTask, { kind: K }>, stateDir: string) => Promise<HostTaskAnswer[K]> } = {
  ask_fork: task => runFork(askForkArgv(task.claudeSessionId, task.question, task.model), task.cwd, task.timeoutMs),
  detect_pr: task => detectPrUrl(task.cwd),
  pre_handoff: (task, stateDir) => preHandoffTask(task.subject, task.letter, join(stateDir, 'hooks', 'pre-handoff')),
}

async function perform(pane: string, action: Exclude<LocalInteractAction, { kind: 'interrupt' }>): Promise<void> {
  switch (action.kind) {
    case 'keys':
      await run(['send-keys', '-t', pane, ...action.keys])
      return
    case 'paste': {
      // tmux refuses a command line past about 16 KB, so the text reaches the buffer by file (private to this call).
      const buffer = `hydra-${randomUUID()}`   // unique per call: a shared name lets concurrent pastes land in each other's pane
      const dir = await mkdtemp(join(tmpdir(), 'hydra-paste-'))
      try {
        const file = join(dir, 'text')
        await writeFile(file, action.text, { mode: 0o600 })
        await run(['load-buffer', '-b', buffer, file])
      } finally { await rm(dir, { recursive: true, force: true }) }
      // -d deletes the buffer only after a successful paste, so a failed paste removes it here.
      try { await run(['paste-buffer', '-p', '-d', '-b', buffer, '-t', pane]) } catch (err) {
        await run(['delete-buffer', '-b', buffer]).catch(() => {})
        throw err
      }
      return
    }
    case 'literal': {
      const trailingKey = action.trailingKey ?? 'Enter'
      if (!action.pinned) {
        await run(['send-keys', '-t', pane, '-l', action.text])
        await run(['send-keys', '-t', pane, trailingKey])
        return
      }
      // Window names can be reused during surface repair. Pin both the pane and its process so neither a replacement nor a
      // respawn receives this action's remainder.
      const pinned = await paneIdentity(pane)
      await action.pinned.ready(pinned.id)
      await assertSamePane(pinned)
      await run(['send-keys', '-t', pinned.id, '-l', action.text])
      await Bun.sleep(keyTiming.settleMs)
      await assertSamePane(pinned)
      await run(['send-keys', '-t', pinned.id, trailingKey])
    }
  }
}

async function paneIdentity(target: string): Promise<{ id: string; pid: string }> {
  const stdout = await run(['display-message', '-p', '-t', target, '#{pane_id} #{pane_pid} #{pane_dead}'])
  const match = /^(%\d+) (\d+) 0$/.exec(stdout.trim())
  if (!match) throw new Error(`Codex key target is unavailable: ${target}`)
  return { id: match[1]!, pid: match[2]! }
}

async function assertSamePane(pane: { id: string; pid: string }): Promise<void> {
  const current = await paneIdentity(pane.id)
  if (current.id !== pane.id || current.pid !== pane.pid) {
    throw new Error('Codex key target changed during submission; remaining keys were not sent')
  }
}
