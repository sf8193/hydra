// Unified localhost WSS hub (`WsHostHub`) and remote host client handle (`WsHost`).
// Tier 1 only: accepts `onBridgeOpen` / `onHostConnected` callbacks from `app/host-fleet.ts` (T4).

import { createHash, randomUUID, timingSafeEqual } from 'crypto'
import { join } from 'path'
import type { Server, ServerWebSocket } from 'bun'
import type { HostConfig, HostServerConfig } from '../../config/types.js'
import type { BridgeSocket } from '../../shared/bridge-protocol.js'
import { nowMs } from '../../shared/clock.js'
import { MAX_ATTACHMENT_BYTES } from '../../shared/constants.js'
import { MAX_CITED_BYTES } from '../../shared/host-protocol.js'
import type {
  AuthCapabilities, ClaudeLaunchAnswer, ClaudeLaunchSpec, Host, HostName, HostTask, HostTaskAnswer, HostView, InteractAction, PaneTarget, PullAnswer, PullRequest,
  PutAnswer, PutRequest, ScreenOpts, SessionLiveness, StartSpec, StopOutcome, WorktreeAnswer, WorktreeOp,
} from '../../shared/host-protocol.js'
import {
  DAEMON_ID_RE, MAX_RPC_REASSEMBLED_BYTES, MAX_WS_PAYLOAD_BYTES, RpcChunkAssembler, WIRE_VERSION, WS_CLOSE_CODE,
  decodeRpcValue, encodeFrame, encodeRpcArgs, encodeRpcFrames, parseHostFrame, type DaemonToHostFrame,
  type HostIdentity, type HostToDaemonFrame, type RpcChunkFrame, type TranscriptCursor, type WireArgs, type WireOp, type WireSnapshot, type WireValue,
} from '../../shared/host-wire.js'
import { capturedSpawnVars } from '../../shared/spawn-env.js'
import { mergeClaudeStatus, type VitalsSnapshot } from '../../shared/vitals-types.js'
import { snapshotFrom } from '../vitals-snapshot.js'
import { HostProtocolError, HostUnreachableError } from './errors.js'
import { checkAndPinHostIdentity, readPinnedIdentity } from './host-identities.js'
import { PaneQueue, paneName } from './pane-queue.js'
import { VirtualBridgeSocket } from './ws-bridge-socket.js'
import { TIMEOUT_MS } from './ws-rpc-timeouts.js'

/** A snapshot older than this says nothing about liveness: the vitals tick is a minute apart, so two ticks and a margin. */
export const SNAPSHOT_FRESH_MS = 150_000
/** Deadline for an upgraded WebSocket to deliver a valid `hello` frame before closing with 4002. */
export const HELLO_DEADLINE_MS = 5_000
/** Hard cap on simultaneous virtual bridge connections multiplexed over one remote host socket. */
export const MAX_VIRTUAL_BRIDGES_PER_HOST = 64
/**
 * Hard cap on bytes waiting to go out to one host; past it the link is treated as stalled and dropped. Above the largest single RPC
 * (attachments), so one of those never trips it, with room for what is sent while it drains.
 */
export const MAX_SEND_QUEUE_BYTES = MAX_RPC_REASSEMBLED_BYTES + 4 * MAX_WS_PAYLOAD_BYTES
/** Idle deadline for a virtual bridge connection that opens and never sends any frame. */
export const UNREGISTERED_BRIDGE_IDLE_MS = 15_000
const sha256 = (s: string): Buffer => createHash('sha256').update(s, 'utf8').digest()

/** Constant-time bearer comparison (hashes both inputs first so length mismatches do not leak timing). */
export function constantTimeTokenEqual(actual: string, expected: string): boolean {
  return timingSafeEqual(sha256(actual), sha256(expected))
}

/** Default token lookup: reads captured scrubbed env first (`??` fails closed on empty captured value), then live `process.env`. */
export function resolveHostToken(tokenEnv: string): string | undefined {
  const val = capturedSpawnVars()[tokenEnv] ?? process.env[tokenEnv]
  return val && val.trim() !== '' ? val : undefined
}

/** Stable daemon ID derived from `stateDir` + `platform`, matching `DAEMON_ID_RE` so remote `DAEMON_SOCK` survives restarts. */
export function daemonIdFor(stateDir: string, platform = 'hydra'): string {
  const prefix = platform.toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24) || 'hydra'
  const hash = createHash('sha256').update(stateDir, 'utf8').digest('hex').slice(0, 12)
  return `${prefix}-${hash}`
}

type WsData = {
  hostName: HostName
  authenticated: boolean
  helloTimer: ReturnType<typeof setTimeout> | undefined
}

type RemoteSocket = ServerWebSocket<WsData>

type PendingRpc = {
  op: WireOp
  kind?: string
  timer: ReturnType<typeof setTimeout>
  resolve: (value: unknown) => void
  reject: (err: Error) => void
}

export type WsHostOptions = {
  config: HostConfig
  daemonId: string
  now?: () => number
  idleBridgeMs?: number
  maxSendQueueBytes?: number
}

/** A remote machine connected outbound to `WsHostHub`. */
export class WsHost implements Host {
  readonly name: HostName
  readonly maxSessions?: number
  readonly config: HostConfig
  private readonly daemonId: string
  private readonly now: () => number
  private readonly idleBridgeMs: number
  private readonly panes = new PaneQueue()
  private readonly pending = new Map<string, PendingRpc>()
  private readonly bridges = new Map<number, VirtualBridgeSocket>()
  private readonly chunks = new RpcChunkAssembler()
  private readonly maxSendQueueBytes: number
  private readonly sendQueue: Array<{ raw: string; bytes: number }> = []
  private queuedBytes = 0
  private backpressured = false
  /** When the socket last took bytes: attached, drained, or sent a queued frame. */
  private lastDrainAt = 0
  /** When a piece of a chunked answer was last accepted. */
  private lastChunkAt = 0
  private active: RemoteSocket | undefined
  private identity: HostIdentity | undefined
  private pinnedStateDir: string | undefined
  private onDisconnected: ((host: HostName) => void) | undefined
  private cached: { at: number; snapshot: VitalsSnapshot } | undefined
  private changeSeq = 0
  private epoch = 0
  private lastActivitySeq = -1

  constructor(opts: WsHostOptions) {
    this.config = opts.config
    this.name = opts.config.name
    if (opts.config.maxSessions !== undefined) this.maxSessions = opts.config.maxSessions
    this.daemonId = opts.daemonId
    this.now = opts.now ?? nowMs
    this.idleBridgeMs = opts.idleBridgeMs ?? UNREGISTERED_BRIDGE_IDLE_MS
    this.maxSendQueueBytes = opts.maxSendQueueBytes ?? MAX_SEND_QUEUE_BYTES
  }

  get activeWs(): RemoteSocket | undefined { return this.active }
  get connected(): boolean { return this.active !== undefined }

  /** Registers the single disconnect listener invoked by `detachSocket()` (called by `WsHostHub`). */
  setDisconnectListener(fn: ((host: HostName) => void) | undefined): void {
    this.onDisconnected = fn
  }

  /** Seeds `bridgeEndpoint` from persisted `host-identities.json` before the first `hello` after a restart. */
  seedPinnedStateDir(stateDir: string | undefined): void {
    if (stateDir !== undefined) this.pinnedStateDir = stateDir
  }

  stateDir(): string | undefined { return this.identity?.stateDir ?? this.config.expectedStateDir ?? this.pinnedStateDir }
  get bridgeEndpoint(): string | undefined { const dir = this.stateDir(); return dir ? join(dir, `bridge-${this.daemonId}.sock`) : undefined }

  sshTarget(): string | undefined { return this.config.ssh }
  authCapabilities(): AuthCapabilities { return { hasOwnAuth: this.identity?.hasOwnAuth ?? false, hasOwnFallback: this.identity?.hasOwnFallback ?? false } }

  view(): HostView {
    return { liveness: tmuxName => this.liveness(tmuxName) }
  }

  private liveness(tmuxName: string): SessionLiveness {
    const roots = this.cachedSnapshot()?.roots
    if (!roots) return 'unreachable'
    return roots.has(tmuxName) ? 'alive' : 'dead'
  }

  reading(): { freeRamMB?: number } | undefined {
    const snap = this.cachedSnapshot()
    if (!snap) return undefined
    const free = snap.pressure.freeRamMB
    return free === undefined ? {} : { freeRamMB: free }
  }

  cachedSnapshot(): VitalsSnapshot | undefined {
    const c = this.cached
    if (!this.active || !c || this.now() - c.at > SNAPSHOT_FRESH_MS) return undefined
    return c.snapshot
  }

  /** Attaches an authenticated socket after identity pinning passes, superseding any prior socket with code `4009`. False when its `hello_ack` could not be sent: the socket is gone again. */
  attachSocket(ws: RemoteSocket, identity: HostIdentity, snapshot: WireSnapshot, transcriptOffsets?: Record<string, TranscriptCursor>): boolean {
    const prev = this.active
    if (prev && prev !== ws) {
      this.detachSocket(prev, 'superseded', false)
      try { prev.close(WS_CLOSE_CODE.SUPERSEDED, 'superseded') } catch {}
    }
    this.epoch++
    this.lastActivitySeq = -1
    this.active = ws
    this.identity = identity
    this.resetLink()
    this.lastDrainAt = this.now()
    this.applySnapshot(snapshot, this.now(), this.epoch, this.changeSeq)
    this.sendFrame(ws, { v: WIRE_VERSION, type: 'hello_ack', daemonId: this.daemonId, ...(transcriptOffsets && { transcriptOffsets }) })
    return this.active === ws
  }

  private resetLink(): void {
    this.chunks.clear()
    this.sendQueue.length = 0
    this.queuedBytes = 0
    this.backpressured = false
  }

  /**
   * A large transfer is under way and moved in its own direction within `snapMs`, a snapshot's deadline: a late answer is queued behind it, not
   * lost. Other frames from the host say nothing about a stalled queue to it.
   */
  private transferring(now: number, snapMs: number): boolean {
    return (this.backpressured && now - this.lastDrainAt < snapMs) || (this.chunks.receiving && now - this.lastChunkAt < snapMs)
  }

  /** Detaches `ws` only if it is still the active socket, rejecting pending RPCs and closing all virtual bridges. */
  detachSocket(ws: RemoteSocket, reason: string, notify = true): boolean {
    if (this.active !== ws) return false
    this.epoch++
    this.lastActivitySeq = -1
    this.active = undefined
    this.cached = undefined
    this.resetLink()
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer)
      this.pending.delete(id)
      entry.reject(new HostUnreachableError(this.name, reason))
    }
    for (const sock of [...this.bridges.values()]) {
      sock.receiveClose(reason)
    }
    this.bridges.clear()
    if (notify) this.onDisconnected?.(this.name)
    return true
  }

  /** Feeds an `rpc_chunk` frame into the reassembler and dispatches the completed `rpc_res` frame when ready. */
  handleRpcChunk(frame: RpcChunkFrame): { ok: true } | { ok: false; reason: string } {
    const pushed = this.chunks.push(frame)
    if (!pushed.ok) return pushed
    this.lastChunkAt = this.now()
    if (pushed.raw === undefined) return { ok: true }
    const parsed = parseHostFrame(pushed.raw)
    if (!parsed.ok || parsed.frame.type !== 'rpc_res') {
      return { ok: false, reason: parsed.ok ? `chunked frame type ${parsed.frame.type} is not rpc_res` : parsed.reason }
    }
    this.handleRpcResponse(parsed.frame)
    return { ok: true }
  }

  handleRpcResponse(frame: Extract<HostToDaemonFrame, { type: 'rpc_res' }>): void {
    const entry = this.pending.get(frame.id)
    if (!entry) return
    clearTimeout(entry.timer)
    this.pending.delete(frame.id)
    if (!frame.ok) {
      entry.reject(frame.kind === 'unreachable'
        ? new HostUnreachableError(this.name, frame.error)
        : new HostProtocolError(this.name, entry.op, frame.error))
      return
    }
    const decoded = decodeRpcValue(entry.op, frame.value, entry.kind)
    if (!decoded.ok) {
      entry.reject(new HostProtocolError(this.name, entry.op, decoded.reason))
      return
    }
    entry.resolve(decoded.value)
  }

  openBridge(ws: RemoteSocket, connId: number, onBridgeOpen: (host: HostName, sock: BridgeSocket) => void): boolean {
    if (this.bridges.has(connId)) return false
    if (this.bridges.size >= MAX_VIRTUAL_BRIDGES_PER_HOST) {
      this.sendFrame(ws, { v: WIRE_VERSION, type: 'bridge_close', connId, reason: 'too many bridge connections' })
      return true
    }
    const sock = new VirtualBridgeSocket(
      line => this.sendFrame(ws, { v: WIRE_VERSION, type: 'bridge_msg', connId, line }),
      reason => this.sendFrame(ws, { v: WIRE_VERSION, type: 'bridge_close', connId, ...(reason !== undefined && { reason }) }),
      () => { this.bridges.delete(connId) },
      () => this.backpressured,
      this.idleBridgeMs,
    )
    this.bridges.set(connId, sock)
    onBridgeOpen(this.name, sock)
    return true
  }

  deliverBridgeMsg(connId: number, line: string): void {
    this.bridges.get(connId)?.receiveLine(line)
  }

  closeBridge(connId: number, reason?: string): void {
    this.bridges.get(connId)?.receiveClose(reason)
  }

  snapshotMatchesIdentity(wire: WireSnapshot): boolean {
    return this.identity !== undefined && wire.hostname === this.identity.hostname && wire.stateDir === this.identity.stateDir
  }

  applyPushStatus(snapshot: WireSnapshot): boolean {
    if (!this.snapshotMatchesIdentity(snapshot)) return false
    this.applySnapshot(snapshot, this.now(), this.epoch, this.changeSeq)
    return true
  }

  /**
   * Applies a lightweight `push_activity` delta without bumping snapshot freshness (`cached.at`) or
   * touching `roots`/`procs`/`pressure`. Rejects stale sequence numbers.
   */
  applyPushActivity(seq: number, activities: Record<string, number>): boolean {
    const c = this.cached
    if (!c || seq <= this.lastActivitySeq) return false
    this.lastActivitySeq = seq
    const roots = c.snapshot.roots
    if (!roots) return true
    const next: Record<string, NonNullable<VitalsSnapshot['claudeStatus']>[string]> = { ...c.snapshot.claudeStatus }
    let changed = false
    for (const [name, sec] of Object.entries(activities)) {
      if (!roots.has(name)) continue
      const prev = next[name]
      if (prev?.windowActivitySec === sec) continue
      next[name] = { ...prev, windowActivitySec: sec }
      changed = true
    }
    if (changed) c.snapshot = { ...c.snapshot, claudeStatus: next }
    return true
  }

  private applySnapshot(wire: WireSnapshot, at: number, epoch: number, changeSeq: number): VitalsSnapshot | undefined {
    if (epoch !== this.epoch || changeSeq !== this.changeSeq) return undefined
    const roots = wire.roots && new Map(wire.roots)
    const claudeStatus = mergeClaudeStatus(roots, wire.claudeStatus, this.cached?.snapshot.claudeStatus)
    const snapshot = snapshotFrom(wire.procs && new Map(wire.procs), roots, wire.pressure, claudeStatus)
    this.cached = { at, snapshot }
    return snapshot
  }

  async snapshot(): Promise<VitalsSnapshot> {
    const at = this.now()
    const epoch = this.epoch
    const changeSeq = this.changeSeq
    const ws = this.active
    try {
      const wire = await this.call('snapshot', {})
      if (epoch === this.epoch && !this.snapshotMatchesIdentity(wire)) {
        if (ws && this.active === ws) {
          this.detachSocket(ws, 'snapshot identity mismatch')
          try { ws.close(WS_CLOSE_CODE.IDENTITY_MISMATCH, 'snapshot identity mismatch') } catch {}
        }
        throw new HostProtocolError(
          this.name, 'snapshot',
          `answered by ${wire.hostname}:${wire.stateDir}, not ${this.identity?.hostname}:${this.identity?.stateDir}`,
        )
      }
      const cached = this.applySnapshot(wire, at, epoch, changeSeq)
      return cached ?? snapshotFrom(wire.procs && new Map(wire.procs), wire.roots && new Map(wire.roots), wire.pressure, wire.claudeStatus)
    } catch (err) {
      if (epoch === this.epoch && !(err instanceof HostUnreachableError && this.transferring(this.now(), TIMEOUT_MS.snapshot({})))) {
        this.cached = undefined
        if (ws && err instanceof HostUnreachableError && this.active === ws) {
          this.detachSocket(ws, 'snapshot timed out')
          try { ws.close(WS_CLOSE_CODE.PROTOCOL_ERROR, 'snapshot timeout') } catch {}
        }
      }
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

  launch(spec: ClaudeLaunchSpec): Promise<ClaudeLaunchAnswer> {
    return this.changing(() => this.call('launch', spec))
  }

  async stop(tmuxName: string): Promise<StopOutcome> {
    try {
      return await this.changing(() => this.call('stop', { tmuxName }))
    } catch (err) {
      if (err instanceof HostUnreachableError) return 'unreachable'
      throw err
    }
  }

  async cleanLaunchFiles(session: { tmuxName: string; sessionId: string }): Promise<'cleaned' | 'unreachable'> {
    try {
      await this.call('clean_launch_files', { tmuxName: session.tmuxName, sessionId: session.sessionId })
      return 'cleaned'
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
    if (req.kind === 'confined' && answer.ok && 'files' in answer && answer.files.length > req.maxFiles) {
      throw new HostProtocolError(this.name, 'pull', `${answer.files.length} files for a request of at most ${req.maxFiles}`)
    }
    if (req.kind === 'cited_resolve' && answer.ok && 'resolved' in answer && answer.resolved.length !== req.paths.length) {
      throw new HostProtocolError(this.name, 'pull', `cited_resolve returned ${answer.resolved.length} entries for ${req.paths.length} paths`)
    }
    if (req.kind === 'file' && answer.ok && 'file' in answer) {
      const max = Math.min(req.maxBytes, MAX_ATTACHMENT_BYTES), got = answer.file.data.byteLength
      if (got > max) throw new HostProtocolError(this.name, 'pull', `a file of ${got} bytes for a request of at most ${max}`)
    }
    if (req.kind === 'cited_read' && answer.ok && 'text' in answer) {
      const got = Buffer.byteLength(answer.text, 'utf8')
      if (got > MAX_CITED_BYTES) throw new HostProtocolError(this.name, 'pull', `a cited file of ${got} bytes, over the ${MAX_CITED_BYTES} shown`)
    }
    return answer
  }

  async runTask<T extends HostTask>(task: T): Promise<HostTaskAnswer[T['kind']]> {
    return await this.call('task', task) as HostTaskAnswer[T['kind']]
  }

  private async changing<T>(act: () => Promise<T>): Promise<T> {
    const epoch = this.epoch
    let answered = false
    try {
      const outcome = await act()
      answered = true
      return outcome
    } finally {
      if (epoch === this.epoch) {
        this.cached = undefined
        this.changeSeq++
        if (answered) await this.snapshot().catch(() => {})
      }
    }
  }

  /** Resumes queued outbound frames on Bun WebSocket `drain` so multi-chunk payloads never drop or bypass backpressure. */
  flushSendQueue(ws: RemoteSocket, drained = false): void {
    if (this.active !== ws) return
    if (drained) { this.backpressured = false; this.lastDrainAt = this.now() }
    while (this.active === ws && !this.backpressured && this.sendQueue.length > 0) {
      const ret = ws.send(this.sendQueue[0]!.raw)
      if (ret === 0) { this.backpressured = true; return }
      this.queuedBytes -= this.sendQueue.shift()!.bytes
      this.lastDrainAt = this.now()
      if (ret === -1) { this.backpressured = true; return }
    }
  }

  private enqueueRaw(ws: RemoteSocket, raw: string | readonly string[]): boolean {
    if (this.active !== ws) return false
    for (const frame of typeof raw === 'string' ? [raw] : raw) {
      const bytes = Buffer.byteLength(frame, 'utf8')
      this.sendQueue.push({ raw: frame, bytes })
      this.queuedBytes += bytes
    }
    this.flushSendQueue(ws)
    if (this.queuedBytes > this.maxSendQueueBytes) { this.failSend(ws); return false }
    return true
  }

  private failSend(ws: RemoteSocket): void {
    if (this.active !== ws) return
    this.detachSocket(ws, 'send failed')
    try { ws.close(WS_CLOSE_CODE.PROTOCOL_ERROR, 'send failed') } catch {}
  }

  private sendFrame(ws: RemoteSocket, frame: DaemonToHostFrame): boolean {
    try {
      return this.enqueueRaw(ws, encodeFrame(frame))
    } catch {
      this.failSend(ws)
      return false
    }
  }

  private call<K extends WireOp>(op: K, args: WireArgs[K]): Promise<WireValue[K]> {
    const ws = this.active
    if (!ws) return Promise.reject(new HostUnreachableError(this.name, 'not connected'))
    const id = randomUUID()
    const encoded = encodeFrame({ v: WIRE_VERSION, type: 'rpc_req', id, op, args: encodeRpcArgs(op, args) })
    const bytes = Buffer.byteLength(encoded, 'utf8')
    if (bytes > MAX_RPC_REASSEMBLED_BYTES) {
      return Promise.reject(new HostProtocolError(this.name, op, `request payload (${bytes} bytes) exceeds ${MAX_RPC_REASSEMBLED_BYTES}-byte limit`))
    }
    const frames = encodeRpcFrames(id, encoded)
    const timeoutMs = TIMEOUT_MS[op](args)
    return new Promise<WireValue[K]>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        reject(new HostUnreachableError(this.name, `${op} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(id, {
        op,
        kind: (args as { kind?: string }).kind,
        timer,
        resolve: v => resolve(v as WireValue[K]),
        reject,
      })
      try {
        this.enqueueRaw(ws, frames)
      } catch {
        clearTimeout(timer)
        this.pending.delete(id)
        this.failSend(ws)
        reject(new HostUnreachableError(this.name, 'send failed'))
      }
    })
  }
}

export type WsHostHubOptions = {
  server: HostServerConfig
  hosts: readonly WsHost[]
  stateDir: string
  daemonId: string
  onBridgeOpen: (host: HostName, socket: BridgeSocket) => void
  onHostConnected?: (host: HostName) => void
  onHostDisconnected?: (host: HostName) => void
  onPushStatus?: (host: HostName, snapshot: WireSnapshot) => void
  onPushTranscript?: (host: HostName, frame: Extract<HostToDaemonFrame, { type: 'push_transcript' }>) => void
  transcriptOffsetsFor?: (host: HostName) => Record<string, TranscriptCursor>
  resolveToken?: (tokenEnv: string) => string | undefined
  helloDeadlineMs?: number
  log?: (line: string) => void
}

/** Authenticates an HTTP upgrade request before `server.upgrade`. Returns the matching `WsHost` or an HTTP error response. */
function authorizeUpgrade(
  req: Request,
  byName: ReadonlyMap<string, WsHost>,
  resolveToken: (tokenEnv: string) => string | undefined,
): WsHost | Response {
  if (new URL(req.url).pathname !== '/ws') return new Response('Not Found', { status: 404 })
  const hostName = req.headers.get('x-hydra-host')?.trim() ?? ''
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.get('authorization') ?? '')
  const host = byName.get(hostName)
  if (!host || !match) return new Response('Unauthorized', { status: 401 })
  const expected = resolveToken(host.config.tokenEnv)
  if (!expected || !constantTimeTokenEqual(match[1]!, expected)) return new Response('Unauthorized', { status: 401 })
  return host
}

function clearHelloTimer(ws: RemoteSocket): void {
  if (ws.data.helloTimer !== undefined) {
    clearTimeout(ws.data.helloTimer)
    ws.data.helloTimer = undefined
  }
}

/** Handles one incoming frame on a `WsHostHub` socket, enforcing pre-auth `hello` + identity pinning before dispatching post-auth frames. */
function handleHubFrame(
  ws: RemoteSocket, host: WsHost, frame: HostToDaemonFrame, identitiesFile: string,
  opts: WsHostHubOptions, log: (line: string) => void,
): void {
  if (!ws.data.authenticated) {
    if (frame.type !== 'hello') { ws.close(WS_CLOSE_CODE.PROTOCOL_ERROR, 'expected hello frame'); return }
    clearHelloTimer(ws)
    if (frame.snapshot.hostname !== frame.identity.hostname || frame.snapshot.stateDir !== frame.identity.stateDir) {
      log(`daemon: host ${host.name}: refused connection (hello snapshot identity mismatch)\n`)
      ws.close(WS_CLOSE_CODE.IDENTITY_MISMATCH, 'hello snapshot identity mismatch')
      return
    }
    const pin = checkAndPinHostIdentity(identitiesFile, host.name, frame.identity, {
      expectedHostname: host.config.expectedHostname,
      expectedStateDir: host.config.expectedStateDir,
    })
    if (!pin.ok) {
      log(`daemon: host ${host.name}: refused connection (${pin.reason})\n`)
      ws.close(WS_CLOSE_CODE.IDENTITY_MISMATCH, pin.reason.slice(0, 120))
      return
    }
    ws.data.authenticated = true
    if (host.attachSocket(ws, frame.identity, frame.snapshot, opts.transcriptOffsetsFor?.(host.name))) opts.onHostConnected?.(host.name)
    return
  }
  if (host.activeWs !== ws) return
  switch (frame.type) {
    case 'hello': ws.close(WS_CLOSE_CODE.PROTOCOL_ERROR, 'duplicate hello'); break
    case 'rpc_res': host.handleRpcResponse(frame); break
    case 'rpc_chunk': {
      const r = host.handleRpcChunk(frame)
      if (!r.ok) {
        log(`daemon: host ${host.name}: invalid chunked frame (${r.reason})\n`)
        ws.close(WS_CLOSE_CODE.PROTOCOL_ERROR, r.reason.slice(0, 120))
      }
      break
    }
    case 'bridge_open':
      if (!host.openBridge(ws, frame.connId, opts.onBridgeOpen)) ws.close(WS_CLOSE_CODE.PROTOCOL_ERROR, 'duplicate bridge connId')
      break
    case 'bridge_msg': host.deliverBridgeMsg(frame.connId, frame.line); break
    case 'bridge_close': host.closeBridge(frame.connId, frame.reason); break
    case 'push_status':
      if (!host.applyPushStatus(frame.snapshot)) {
        log(`daemon: host ${host.name}: push_status identity mismatch\n`)
        ws.close(WS_CLOSE_CODE.IDENTITY_MISMATCH, 'push_status identity mismatch')
        return
      }
      opts.onPushStatus?.(host.name, frame.snapshot)
      break
    case 'push_activity':
      host.applyPushActivity(frame.seq, frame.activities)
      break
    case 'push_transcript': opts.onPushTranscript?.(host.name, frame); break
    case 'ping':
      try { ws.send(encodeFrame({ v: WIRE_VERSION, type: 'pong', seq: frame.seq })) } catch {}
      break
    case 'pong': break
  }
}

/** Localhost WSS hub accepting outbound authenticated connections from remote host workers at `/ws`. */
export class WsHostHub {
  readonly port: number
  readonly daemonId: string
  private readonly server: Server<WsData>
  private readonly byName = new Map<string, WsHost>()

  constructor(opts: WsHostHubOptions) {
    if (!DAEMON_ID_RE.test(opts.daemonId)) throw new Error(`invalid daemonId "${opts.daemonId}"`)
    this.daemonId = opts.daemonId
    const identitiesFile = join(opts.stateDir, 'host-identities.json')
    const resolveToken = opts.resolveToken ?? resolveHostToken
    const helloDeadlineMs = opts.helloDeadlineMs ?? HELLO_DEADLINE_MS
    const log = opts.log ?? (line => process.stderr.write(line))

    for (const host of opts.hosts) {
      this.byName.set(host.name, host)
      host.seedPinnedStateDir(readPinnedIdentity(identitiesFile, host.name)?.stateDir)
      host.setDisconnectListener(opts.onHostDisconnected)
      if (!resolveToken(host.config.tokenEnv)) {
        log(`daemon: host ${host.name}: token env ${host.config.tokenEnv} is missing or empty (connections refused until set)\n`)
      }
    }

    const byName = this.byName
    this.server = Bun.serve<WsData>({
      port: opts.server.port,
      hostname: opts.server.hostname,
      fetch(req, server) {
        const result = authorizeUpgrade(req, byName, resolveToken)
        if (result instanceof Response) return result
        const ok = server.upgrade(req, { data: { hostName: result.name, authenticated: false, helloTimer: undefined } })
        return ok ? undefined : new Response('Upgrade failed', { status: 400 })
      },
      websocket: {
        maxPayloadLength: MAX_WS_PAYLOAD_BYTES,
        backpressureLimit: MAX_WS_PAYLOAD_BYTES,
        drain(ws) {
          const host = byName.get(ws.data.hostName)
          if (!host) return
          try {
            host.flushSendQueue(ws, true)
          } catch {
            host.detachSocket(ws, 'send failed')
            try { ws.close(WS_CLOSE_CODE.PROTOCOL_ERROR, 'send failed') } catch {}
          }
        },
        open(ws) {
          ws.data.helloTimer = setTimeout(() => {
            if (!ws.data.authenticated) ws.close(WS_CLOSE_CODE.PROTOCOL_ERROR, 'hello deadline exceeded')
          }, helloDeadlineMs)
          ws.data.helloTimer.unref()
        },
        message(ws, raw) {
          const host = byName.get(ws.data.hostName)
          if (!host) { ws.close(WS_CLOSE_CODE.PROTOCOL_ERROR, 'unknown host'); return }
          if (typeof raw !== 'string') { ws.close(WS_CLOSE_CODE.PROTOCOL_ERROR, 'binary frame refused'); return }
          if (Buffer.byteLength(raw, 'utf8') > MAX_WS_PAYLOAD_BYTES) {
            ws.close(WS_CLOSE_CODE.OVERSIZED, 'frame exceeds max payload')
            return
          }
          const parsed = parseHostFrame(raw)
          if (!parsed.ok) {
            log(`daemon: host ${host.name}: invalid frame (${parsed.reason})\n`)
            ws.close(WS_CLOSE_CODE.PROTOCOL_ERROR, parsed.reason.slice(0, 120))
            return
          }
          handleHubFrame(ws, host, parsed.frame, identitiesFile, opts, log)
        },
        close(ws) {
          clearHelloTimer(ws)
          const host = byName.get(ws.data.hostName)
          host?.detachSocket(ws, 'connection closed')
        },
      },
    })
    this.port = this.server.port ?? opts.server.port
  }

  stop(): void {
    for (const host of this.byName.values()) {
      const ws = host.activeWs
      if (ws) {
        host.detachSocket(ws, 'hub stopped')
        try { ws.close(1001, 'hub stopped') } catch {}
      }
    }
    this.server.stop(true)
  }
}
