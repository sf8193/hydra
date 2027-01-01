import { spawn as nodeSpawn, type ChildProcess } from 'child_process'
import { chmodSync, lstatSync, mkdirSync } from 'fs'
import { join } from 'path'
import { isValidSshTarget, type Host, HostName, HostTask, HostView, InteractAction, PaneTarget, PullAnswer, PullRequest, PutAnswer, PutRequest, ScreenOpts, SessionLiveness, StartSpec, StopOutcome, WorktreeAnswer, WorktreeOp, HostTaskAnswer } from '../../shared/host-protocol.js'
import { decodeResponse, encodeRequest, type WireArgs, type WireOp, type WireValue } from '../../shared/host-wire.js'
import type { VitalsSnapshot } from '../../shared/vitals-types.js'
import { MAX_ATTACHMENT_BYTES } from '../../shared/constants.js'
import { PLATFORM, STATE_DIR } from '../config.js'
import { FAR_PATH, HOST_KEY_FLAGS, SSH_BIN } from './ssh-argv.js'
import { snapshotFrom } from '../vitals-snapshot.js'
import { NEW_SESSION_TIMEOUT_MS } from '../tmux-session.js'
import { TMUX_TIMEOUT_MS } from '../tmux.js'
import { INTERACT_TIMEOUT_MS, KILL_TIMEOUT_MS, SCREEN_TIMEOUT_MS } from './local-host.js'
import { PaneQueue, paneName } from './pane-queue.js'
import { nowMs } from '../../shared/clock.js'

/** The far side did not answer: the link is down, `hydra` is not there, or the call outlived its time. A caller's own failure path runs; nothing is queued. */
export class HostUnreachableError extends Error {
  /** `why`: the tail of the far side's stderr (ssh's own words), when there is one. */
  constructor(readonly host: string, why = '') { super(`host ${host} is not answering${why ? `: ${why}` : ''}`) }
}

/** The far side answered, but not as the wire form says (another exit, no answer line, bad JSON, another version, or the op threw there). It says nothing about the session: never read as 'dead' or empty. */
export class HostProtocolError extends Error {
  constructor(readonly host: string, op: WireOp, why: string) { super(`host ${host}: ${op}: ${why}`) }
}

/** What runs one far-side command: `argv` is the command there (`hydra host <op>`), `stdin` its request. A killed process has `code: null`. */
export type SshRun = (argv: string[], stdin: string, timeoutMs: number) => Promise<{ code: number | null; signal: string | null; stdout: string; stderr?: string }>

/** After an unreachable answer, calls fail at once for this long, so a down link costs one timeout and not one per call. It is the ssh link's own number: tmux's hold (TMUX_HOLD_MS) is another fact that changes for another reason. */
export const UNREACHABLE_HOLD_MS = 30_000
/** A snapshot older than this says nothing about liveness: the vitals tick is a minute apart, so two ticks and a margin. */
export const SNAPSHOT_FRESH_MS = 150_000
/** How many calls run at once, and how many of those only a snapshot or a stop may take: a slow task never starves a health check. */
export const SSH_CHANNELS = 6
export const SSH_RESERVED = 2
/** Tasks that name no time of their own (a PR lookup; the pre-handoff hook has 15 s of its own). */
const TASK_DEFAULT_MS = 30_000
/** What a call may take beyond the far side's own bound where it has one (ssh's round trip and the far `hydra` starting up), so the far side times out first and says so. */
export const TRANSPORT_MARGIN_MS = 3_000

/** Bytes of the far side's stderr kept in an error's reason. */
const STDERR_KEPT = 500

/** The longest the far side can spend on an interact: one tmux call per step (keys and interrupt 1, an unpinned literal 2, a paste 3). */
const interactFarMs = (kind: InteractAction['kind'], exact?: boolean): number => INTERACT_TIMEOUT_MS * ((kind === 'paste' ? 3 : kind === 'literal' ? 2 : 1) + (exact ? 1 : 0))

/** Per op, how long a call may run before it counts as unreachable. Where the far side has a bound of its own (tmux calls, a fork's timeout) this is that bound plus the margin; snapshot, worktree, put and pull have none exported (git and disk), so these are the call's own limits. */
const TIMEOUT_MS: { [K in WireOp]: (args: WireArgs[K]) => number } = {
  snapshot: () => 5_000,
  screen: () => SCREEN_TIMEOUT_MS + TRANSPORT_MARGIN_MS,
  interact: args => interactFarMs(args.action.kind, args.target.exact) + TRANSPORT_MARGIN_MS,
  start: () => 2 * NEW_SESSION_TIMEOUT_MS + 2 * TMUX_TIMEOUT_MS + TRANSPORT_MARGIN_MS,
  stop: () => KILL_TIMEOUT_MS + TMUX_TIMEOUT_MS + TRANSPORT_MARGIN_MS,
  worktree: args => (args.kind === 'audit' ? 30_000 : 20_000),
  put: () => 30_000,
  pull: () => 30_000,
  task: args => (args.kind === 'ask_fork' ? args.timeoutMs + TRANSPORT_MARGIN_MS : TASK_DEFAULT_MS),
}
const RESERVED_OPS: ReadonlySet<WireOp> = new Set<WireOp>(['snapshot', 'stop'])

/** Exits that mean the far side did not run our command: ssh's own failure (255), a `hydra` that cannot run (126) or is not found (127). */
const UNREACHABLE_EXITS: ReadonlySet<number> = new Set([255, 126, 127])

class Channels {
  private active = 0
  private ordinary = 0
  private readonly waiting: { reserved: boolean; go: (release: () => void) => void }[] = []

  constructor(private readonly host: string) {}

  /** Rejects as unreachable when no channel frees within `waitMs`: a stuck call cannot starve the pool for ever. */
  acquire(reserved: boolean, waitMs: number): Promise<() => void> {
    return new Promise((go, reject) => {
      const w = { reserved, go: (release: () => void) => { clearTimeout(timer); go(release) } }
      const timer = setTimeout(() => {
        this.waiting.splice(this.waiting.indexOf(w), 1)
        reject(new HostUnreachableError(this.host, 'no free ssh channel'))
      }, waitMs)
      this.waiting.push(w)
      this.pump()
    })
  }

  private pump(): void {
    for (let i = 0; i < this.waiting.length;) {
      const w = this.waiting[i]!
      if (this.active >= SSH_CHANNELS || (!w.reserved && this.ordinary >= SSH_CHANNELS - SSH_RESERVED)) { i++; continue }
      this.waiting.splice(i, 1)
      this.active++
      if (!w.reserved) this.ordinary++
      w.go(() => { this.active--; if (!w.reserved) this.ordinary--; this.pump() })
    }
  }
}

/** After the ssh client exits, how long its stdout may still be read: a forked ControlMaster can hold the pipes open for its whole life, so `close` may never come. */
export const SSH_DRAIN_MS = 200
/**
 * The most stdout a call may return. The largest answer is a `pull` of the most files a message carries (10, the gateways' `maxAttachments`) at
 * MAX_ATTACHMENT_BYTES (25 MiB) each, as base64 (4/3 the size): 10 x 25 MiB x 4/3 = 333.3 MiB, plus 1 MiB for the envelope and a margin.
 */
export const SSH_STDOUT_CAP = Math.ceil(10 * MAX_ATTACHMENT_BYTES * 4 / 3) + 1024 * 1024

/** A target is a host name or `user@host` that ssh reads as a destination: no leading `-` (an option), no whitespace or control characters. */
export class InvalidSshTargetError extends Error {
  constructor(readonly target: string) { super(`ssh target ${JSON.stringify(target)} is not a host name`) }
}

/**
 * The control dir holds the master sockets, so anyone who can write there can ride our logins. It must stay under the state dir: write-confined
 * sessions cannot read it. Refused when it is not ours or others can write it; tightened to 0700 otherwise (mkdir's mode only applies on create).
 */
function secureControlDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const st = lstatSync(dir)
  if (!st.isDirectory() || st.uid !== process.getuid!() || (st.mode & 0o022) !== 0) throw new Error(`ssh control dir ${dir} is not a directory of ours that only we can write`)
  chmodSync(dir, 0o700)
}

/**
 * Where a session on host `name` reaches the daemon: a socket on that machine's own disk, which the forward below makes. Fixed per host so a session's `DAEMON_SOCK`
 * never changes across reconnects. It sits in /tmp because ssh does not make the folder of a forwarded socket, and the daemon cannot know the far side's state dir.
 */
export const remoteBridgeSock = (name: HostName): string => `/tmp/hydra-bridge-${name}.sock`

/** The ssh flags that keep a dead link from lingering: 3 missed probes 10 s apart end the connection. */
const LINK_FLAGS = ['-o', 'BatchMode=yes', ...HOST_KEY_FLAGS, '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3']
/** How long after the forward's ssh ends before the next is started. */
export const FORWARD_RETRY_MS = 5_000

/** `ssh -N -R <far socket>:<daemon's socket for this host> <target>`: the far side's bridges reach `localSock`. A forward that cannot be made ends ssh at once (`ExitOnForwardFailure`). A socket left by an earlier forward is removed first (`removeStaleArgv`). */
export function forwardArgv(target: string, remoteSock: string, localSock: string): string[] {
  return [...LINK_FLAGS, '-o', 'ExitOnForwardFailure=yes', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-N', '-R', `${remoteSock}:${localSock}`, '--', target]
}

/**
 * `ssh <target> rm -f <remoteSock>`: a killed ssh client leaves the far socket behind, and the far sshd (StreamLocalBindUnlink is off by default, and we are not root)
 * then refuses the next forward. The path is the one the daemon chose for this host, never request data.
 */
export function removeStaleArgv(target: string, remoteSock: string): string[] {
  return [...LINK_FLAGS, '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '--', target, 'rm', '-f', remoteSock]
}

/**
 * Runs the forward for as long as the daemon lives: each time, the far socket is removed first, then ssh forwards; when that ssh ends (link down, far side restarted)
 * it starts again after `FORWARD_RETRY_MS` and `onExit` is told its exit code. `spawn` is the test seam; the returned function stops it.
 */
export function startForward(
  target: string, remoteSock: string, localSock: string,
  onExit: (code: number | null) => void = () => {},
  spawn: (argv: string[]) => ChildProcess = argv => nodeSpawn(SSH_BIN, argv, { stdio: 'ignore' }),
): () => void {
  let child: ChildProcess | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  const forward = () => {
    if (stopped) return
    child = spawn(forwardArgv(target, remoteSock, localSock))
    child.on('error', () => {})
    child.on('close', code => { if (!stopped) { onExit(code); timer = setTimeout(run, FORWARD_RETRY_MS); timer.unref() } })
  }
  const run = () => {
    child = spawn(removeStaleArgv(target, remoteSock))
    child.on('error', () => {})
    // Whether or not the removal worked, the forward is tried: it fails and is retried if the link is down.
    child.on('close', forward)
  }
  run()
  return () => { stopped = true; clearTimeout(timer); child?.kill() }
}

/**
 * What ssh is given: the flags, the target, then the far command. A non-interactive ssh shell has a short PATH (no Homebrew), so the command runs under `env PATH=...`
 * with the two usual folders put first; the remote shell expands `$PATH`. `CHAT_PLATFORM` is this daemon's own, so the far `hydra host` reads the same platform's state folder
 * (with two platforms' folders on the machine it refuses to guess). Only fixed words and the configured command are in it: the request travels on stdin.
 */
export const runnerArgv = (flags: string[], target: string, argv: string[]): string[] =>
  [...flags, '--', target, 'env', `CHAT_PLATFORM=${PLATFORM}`, FAR_PATH, ...argv]

/** The production runner: the only place ssh and its flags appear. One master connection per target, so a call costs a channel and not a login. `bin` and `maxStdout` are for specs. */
export function sshRunner(target: string, controlDir: string = join(STATE_DIR, 'ssh'), bin = SSH_BIN, maxStdout = SSH_STDOUT_CAP): SshRun {
  if (!isValidSshTarget(target)) throw new InvalidSshTargetError(target)
  secureControlDir(controlDir)
  const flags = ['-o', 'ControlMaster=auto', '-o', `ControlPath=${join(controlDir, '%C')}`, '-o', 'ControlPersist=10m', ...LINK_FLAGS]
  return (argv, stdin, timeoutMs) => new Promise(resolve => {
    let stdout = '', stdoutBytes = 0, stderr = '', done = false
    const child = nodeSpawn(bin, runnerArgv(flags, target, argv), { stdio: ['pipe', 'pipe', 'pipe'] })
    const finish = (r: { code: number | null; signal: string | null; stderr?: string }) => {
      if (done) return
      done = true
      clearTimeout(timer)
      child.stdout.destroy()
      child.stderr.destroy()
      resolve({ stdout, stderr, ...r })
    }
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish({ code: null, signal: 'SIGKILL' }) }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d: string) => {
      stdoutBytes += Buffer.byteLength(d)
      if (stdoutBytes > maxStdout) { child.kill('SIGKILL'); stdout = ''; finish({ code: 1, signal: 'SIGKILL', stderr: `answer is over ${maxStdout} bytes` }) }
      else stdout += d
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d: string) => { stderr = (stderr + d).slice(-STDERR_KEPT) })
    child.stdin.on('error', () => {})
    child.stdin.end(stdin)
    // No ssh binary: the same answer as a `hydra` that is not found.
    child.on('error', () => finish({ code: 127, signal: null }))
    child.on('exit', (code, signal) => { setTimeout(() => finish({ code, signal }), SSH_DRAIN_MS) })
  })
}

/**
 * Another machine, driven over SSH (`hydra host <op>` there: cli/host-cli.ts). The far side is a `LocalHost` and answers as it does; this class only carries
 * the call and says so, as the kind's own 'unreachable' (start, stop, liveness) or a `HostUnreachableError`, when the far side did not answer. Liveness is read from
 * the last good snapshot, never from a guess, and a snapshot that is old or failed reads 'unreachable' for every name.
 */
export class SshHost implements Host {
  readonly name: HostName
  readonly bridgeEndpoint: string
  readonly maxSessions?: number
  private readonly sshRun: SshRun
  private readonly target: string
  private readonly command: string
  private readonly now: () => number
  private readonly channels: Channels
  private readonly panes = new PaneQueue()
  private heldUntil = 0
  /** Who answered the first good snapshot: a later one from another machine or state dir is a different place, not a session gone. */
  private identity: { hostname: string; stateDir: string } | undefined
  /** The last good snapshot's tmux sessions and when it was asked; undefined when none, or the last one failed. */
  private cached: { at: number; roots: ReadonlyMap<string, number> | undefined; freeRamMB?: number } | undefined
  /** When a start or stop last completed: a snapshot asked before it does not know its effect, and is not kept. */
  private changedAt = 0

  constructor(opts: { name: HostName; target: string; command?: string; maxSessions?: number; run?: SshRun; now?: () => number }) {
    this.command = opts.command ?? 'hydra'
    this.name = opts.name
    this.channels = new Channels(opts.name)
    if (opts.maxSessions !== undefined) this.maxSessions = opts.maxSessions
    this.bridgeEndpoint = remoteBridgeSock(opts.name)
    this.target = opts.target
    this.sshRun = opts.run ?? sshRunner(opts.target)
    this.now = opts.now ?? nowMs
  }

  view(): HostView {
    return { liveness: tmuxName => this.liveness(tmuxName) }
  }

  private liveness(tmuxName: string): SessionLiveness {
    const c = this.cached
    if (!c?.roots || this.now() - c.at > SNAPSHOT_FRESH_MS) return 'unreachable'
    return c.roots.has(tmuxName) ? 'alive' : 'dead'
  }

  sshTarget(): string { return this.target }

  reading(): { freeRamMB?: number } | undefined {
    const c = this.cached
    return c && this.now() - c.at <= SNAPSHOT_FRESH_MS ? (c.freeRamMB === undefined ? {} : { freeRamMB: c.freeRamMB }) : undefined
  }

  /** Rejects with `HostUnreachableError` when the far side does not answer: there is no reading to give. */
  async snapshot(): Promise<VitalsSnapshot> {
    const at = this.now()
    try {
      const wire = await this.call('snapshot', {})
      this.identity ??= { hostname: wire.hostname, stateDir: wire.stateDir }
      if (wire.hostname !== this.identity.hostname || wire.stateDir !== this.identity.stateDir) {
        throw new HostProtocolError(this.name, 'snapshot', `answered by ${wire.hostname}:${wire.stateDir}, not ${this.identity.hostname}:${this.identity.stateDir}`)
      }
      const roots = wire.roots && new Map(wire.roots)
      if (at >= this.changedAt) this.cached = { at, roots, freeRamMB: wire.pressure.freeRamMB }
      return snapshotFrom(wire.procs && new Map(wire.procs), roots, wire.pressure)
    } catch (err) {
      this.cached = undefined
      throw err
    }
  }

  async start(spec: StartSpec): Promise<SessionLiveness> {
    try {
      return await this.changing(() => this.call('start', spec))
    } catch (err) {
      if (err instanceof HostUnreachableError) return 'unreachable'
      throw err
    }
  }

  async stop(tmuxName: string): Promise<StopOutcome> {
    try {
      return await this.changing(() => this.call('stop', { tmuxName }))
    } catch (err) {
      if (err instanceof HostUnreachableError) return 'unreachable'
      throw err
    }
  }

  screen(target: PaneTarget, opts: ScreenOpts = {}): Promise<string> {
    return this.call('screen', { target, opts })
  }

  interact(target: PaneTarget, action: InteractAction): Promise<void> {
    const write = action.kind === 'interrupt' ? 'interrupt' : action.kind === 'literal' ? 'pair' : 'queued'
    return this.panes.submit(paneName(target), write, async () => { await this.call('interact', { target, action }) })
  }

  async worktree<O extends WorktreeOp>(op: O): Promise<WorktreeAnswer[O['kind']]> {
    return await this.call('worktree', op) as WorktreeAnswer[O['kind']]
  }

  async put<R extends PutRequest>(req: R): Promise<PutAnswer[R['kind']]> {
    return await this.call('put', req) as PutAnswer[R['kind']]
  }

  async pull<R extends PullRequest>(req: R): Promise<PullAnswer[R['kind']]> {
    const answer = await this.call('pull', req) as PullAnswer[R['kind']]
    if (answer.ok && answer.files.length > req.maxFiles) throw new HostProtocolError(this.name, 'pull', `${answer.files.length} files for a request of at most ${req.maxFiles}`)
    return answer
  }

  async runTask<T extends HostTask>(task: T): Promise<HostTaskAnswer[T['kind']]> {
    return await this.call('task', task) as HostTaskAnswer[T['kind']]
  }

  /**
   * A start or stop may have changed what the far side runs, whatever its outcome (a call that timed out may still have run): no reading from before it is
   * believed, so liveness reads 'unreachable' until a snapshot taken after it. One is taken now when the call answered.
   */
  private async changing<T>(act: () => Promise<T>): Promise<T> {
    let answered = false
    try {
      const outcome = await act()
      answered = true
      return outcome
    } finally {
      this.cached = undefined
      this.changedAt = this.now()
      if (answered) await this.snapshot().catch(() => {})
    }
  }

  private failIfHeld(): void {
    if (this.now() < this.heldUntil) throw new HostUnreachableError(this.name)
  }

  private async call<K extends WireOp>(op: K, args: WireArgs[K]): Promise<WireValue[K]> {
    this.failIfHeld()
    const timeoutMs = TIMEOUT_MS[op](args)
    const release = await this.channels.acquire(RESERVED_OPS.has(op), timeoutMs + TRANSPORT_MARGIN_MS)
    let result: Awaited<ReturnType<SshRun>>
    try {
      this.failIfHeld()
      result = await this.sshRun([this.command, 'host', op], encodeRequest(op, args), timeoutMs)
    } finally { release() }
    const stderrTail = (result.stderr ?? '').trim().slice(-STDERR_KEPT)
    if (result.code === null || UNREACHABLE_EXITS.has(result.code)) {
      this.heldUntil = this.now() + UNREACHABLE_HOLD_MS
      throw new HostUnreachableError(this.name, stderrTail)
    }
    if (result.code !== 0) throw new HostProtocolError(this.name, op, `exit ${result.code}${stderrTail && `: ${stderrTail}`}`)
    const answer = decodeResponse(op, result.stdout, (args as { kind?: string }).kind)
    if (!answer.ok) throw new HostProtocolError(this.name, op, `${answer.reason}${stderrTail && `: ${stderrTail}`}`)
    return answer.value
  }
}
