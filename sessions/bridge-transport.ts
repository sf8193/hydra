import { readFileSync, unlinkSync } from 'fs'
import { join } from 'path'
import type { BridgeSocket } from '../shared/bridge-protocol.js'
import { STATE_DIR } from '../infra/config.js'
import { sessionItemsOf, ownerHoldsOf, ownerWaitsOf, registry, type SessionInfo } from './registry.js'
import { formatOpenEcho, openItems } from '../shared/items.js'
import { formatHoldsMeta } from '../shared/holds.js'
import { formatWaitsMeta } from '../shared/waits.js'
import { atomicWriteFileSync } from '../infra/util.js'
import { emit } from '../infra/event-bus.js'
import { deliverable, occupancyOf, type BridgeState } from './occupancy.js'
import { countDelivery } from './message-tally.js'
import type { HostName } from '../shared/host-protocol.js'
import { withoutIntents, type DeliveryResult, type Notification } from '../engines/engine-adapter.js'
import { nowMs } from '../shared/clock.js'
import { timed } from '../shared/loop-watch.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type BridgeConn = {
  sessionId: string
  socket: BridgeSocket
  buf: string
  /** The host whose listener accepted this connection: set once by that listener, never read from the wire. Every listener tags what it accepts (`serveBridgeConnection` is the only constructor). */
  readonly sourceHost: HostName
  /** Link heartbeat (app/bridge-heartbeat.ts): pings sent, pings since the last pong, and whether this bridge ever answered one. */
  pingSeq?: number
  unanswered?: number
  answeredOnce?: boolean
  mainCloseRecorded?: boolean // guards double 'error'+'end' from recording twice
  connectionRole?: 'session' | 'control'
  lastToolsPushAt?: number // request_tools throttle; held on the conn so it dies with it
  backpressureLogged?: boolean // first stall per connection is news, the rest is volume
  bridgePid?: number
}

// ---------------------------------------------------------------------------
// BridgeTransport — owns bridges + messageQueues Maps
// ---------------------------------------------------------------------------

/**
 * Whether this session may be delivered to, now or from its queue: a reason it may not, or undefined. Set by daemon.ts at boot
 * (the gate is app/restricted.ts's `deliveryRefusal`, the one drift gate; it cannot be imported here, since it reaches back to this module through the specialists).
 */
let deliveryGate: ((info: SessionInfo) => string | undefined) | undefined
export function setDeliveryGate(gate: ((info: SessionInfo) => string | undefined) | undefined): void { deliveryGate = gate }

/** The session may have forgotten what its thread keeps (a `/clear`, a silent relaunch): its next message brings the open holds, waits and items again. */
export function retellState(info: SessionInfo): void {
  if (info.stateUntold) return
  if (!ownerHoldsOf(info)?.length && !ownerWaitsOf(info)?.length && !openItems(sessionItemsOf(info)).length) return
  info.stateUntold = true
  registry.persist()
}

/** Why this session may not be delivered to, or undefined. No gate set (daemon.ts has not armed it) refuses: a delivery and a queue flush both fail closed. */
function gateReason(info: SessionInfo): string | undefined {
  return deliveryGate ? deliveryGate(info) : 'the delivery gate is not set (daemon.ts sets it at boot)'
}

/**
 * The one way to hand a message to a session's engine: the drift gate first (a session whose policy no longer matches hydra.toml, or that
 * was never verified, is not delivered to), then `deliverable` (an orphaned or dead session is refused, not queued behind a bridge that
 * will never read it), then the adapter. Every adapter delivery goes through here, so no engine checks either (a session with no adapter,
 * such as main, is not one). `bridge` is the caller's transport's `bridgeState`. A silent relaunch's new id rides on the first message delivered here.
 */
export function deliverToAdapter(info: SessionInfo, msg: Notification, bridge: BridgeState): Promise<DeliveryResult> {
  const refused = gateReason(info)
  if (refused) return Promise.resolve({ status: 'rejected', retryable: false, reason: refused })
  const can = deliverable(occupancyOf(info, bridge))
  if (!can.ok) return Promise.resolve({ status: 'rejected', retryable: false, reason: `${info.tmuxName} is ${can.reason}`, standing: true })
  // A session a silent relaunch started was told nothing: its new id comes with the next message it is given (set_description takes it).
  // After `/clear` (detected via `stateUntold` or a changed engine conversation id vs `holdsToldConvId`, never mutating `claudeSessionId`)
  // or a silent relaunch, active holds, waits and open items ride as separate labelled `meta` fields so they cannot pass for the operator's words.
  const curConv = info.adapter.currentConversationId?.(info)
  const baseline = info.holdsToldConvId ?? info.claudeSessionId
  const cleared = Boolean(curConv && baseline && curConv !== baseline)
  const retell = info.stateUntold || cleared
  const activeHolds = retell ? ownerHoldsOf(info) : undefined
  // Those still to come: a due one is this very message, or the next.
  const pendingWaits = retell ? ownerWaitsOf(info)?.filter(w => w.at > nowMs()) : undefined
  const openEcho = retell ? formatOpenEcho(sessionItemsOf(info), nowMs()) : ''
  const extraMeta: Record<string, string> = {
    ...(info.idUntold ? { session_id: info.sessionId } : {}),
    ...(activeHolds?.length ? { active_holds: formatHoldsMeta(activeHolds) } : {}),
    ...(pendingWaits?.length ? { pending_waits: formatWaitsMeta(pendingWaits, nowMs()) } : {}),
    ...(openEcho ? { open_items: openEcho } : {}),
  }
  const told = Object.keys(extraMeta).length ? { ...msg, meta: { ...msg.meta, ...extraMeta } } as Notification : msg
  const untold = info.stateUntold
  const delivery = info.adapter.deliver(info, told)
  // Off while it is on its way, back if it does not land: one set meanwhile (a `/clear`) is for the next message.
  delete info.stateUntold
  const notTold = (): void => { if (untold) { info.stateUntold = true; registry.debouncedPersist() } }
  // Counted beside the caller's promise, not through it: the caller's own timing and its failures are as the adapter gave them.
  void delivery.then(result => {
    if (result.status !== 'accepted') return notTold()
    countDelivery(msg, info)
    let dirty = false
    if (curConv && info.holdsToldConvId !== curConv) { info.holdsToldConvId = curConv; dirty = true }
    if (info.idUntold) { delete info.idUntold; dirty = true }
    if (dirty || untold) registry.debouncedPersist()
  }, notTold)
  return delivery
}

/** Set (`true`) on the message that asks main to write a handoff letter: it means something only to the daemon run that asked, which holds the request's state. */
export const DEPARTING_NOTICE = 'departingNotice'

export class BridgeTransport {
  readonly bridges = new Map<string, BridgeConn>()
  readonly controlBridges = new Map<string, Set<BridgeConn>>()
  /** When each session's bridge last dropped; cleared when it registers again. A drop is not an orphan until the grace passes. */
  private readonly droppedAt = new Map<string, number>()
  readonly messageQueues = new Map<string, Array<Record<string, unknown>>>()
  private readonly maxQueueSize = 50
  private readonly queueFile: string
  private readonly queueFullLogged = new Set<string>()
  /** A relaunched session's old id, and the id of the launch that took its place: a delivery picked for the old id goes there. */
  private readonly movedTo = new Map<string, string>()
  /** Sessions about to be ended for a relaunch: what comes for them waits in their queue, to go to the new launch (moveQueue). */
  private readonly retiring = new Set<string>()
  /** Sessions that registered a bridge shortly after their start and whose Claude Code has not yet gone idle: their notifications wait in the queue. */
  private readonly settling = new Map<string, ReturnType<typeof setInterval>>()
  constructor() {
    this.queueFile = join(STATE_DIR, 'message-queue.json')
  }

  get(sessionId: string): BridgeConn | undefined {
    return this.bridges.get(sessionId)
  }

  has(sessionId: string): boolean {
    if (this.bridges.has(sessionId)) return true
    // Otherwise the session's adapter decides; no record (e.g. 'main') → false.
    const info = registry.get(sessionId)
    return info?.adapter ? info.adapter.isConnected(info) : false
  }

  /** The bridge as occupancy reads it: connected (`has`) and when it last dropped. */
  bridgeState(sessionId: string): BridgeState {
    return { connected: this.has(sessionId), droppedAt: this.droppedAt.get(sessionId) }
  }

  set(sessionId: string, conn: BridgeConn): void {
    this.droppedAt.delete(sessionId)
    this.bridges.set(sessionId, conn)
  }

  addControl(sessionId: string, conn: BridgeConn): void {
    const controls = this.controlBridges.get(sessionId) ?? new Set<BridgeConn>()
    controls.add(conn)
    this.controlBridges.set(sessionId, controls)
  }

  removeControl(sessionId: string, conn: BridgeConn): void {
    const controls = this.controlBridges.get(sessionId)
    if (!controls) return
    controls.delete(conn)
    if (controls.size === 0) this.controlBridges.delete(sessionId)
  }

  delete(sessionId: string): void {
    const t = this.settling.get(sessionId)
    if (t !== undefined) { clearInterval(t); this.settling.delete(sessionId) }
    if (this.bridges.delete(sessionId)) this.droppedAt.set(sessionId, nowMs())
    this.queueFullLogged.delete(sessionId)
  }

  clear(): void {
    for (const t of this.settling.values()) clearInterval(t)
    this.settling.clear()
    this.bridges.clear()
    this.controlBridges.clear()
  }

  /** Whether the message was written. One that was not is queued, unless `queue` is false: then nothing of it is kept. */
  sendToBridge(bridge: BridgeConn, msg: Record<string, unknown>, queue = true): boolean {
    if (bridge.socket.destroyed) {
      process.stderr.write(`daemon: bridge ${bridge.sessionId} socket destroyed, ${queue ? 'queueing' : 'refusing'} type=${msg.type ?? 'unknown'}\n`)
      if (queue) this.enqueue(bridge.sessionId, msg)
      return false
    }
    try {
      const flushed = bridge.socket.write(JSON.stringify(msg) + '\n')
      if (!flushed && bridge.socket.destroyed) {
        // The write itself found the link gone (a remote host's, multiplexed), so nothing took the message. A false on a live socket is
        // only backpressure: the message is buffered there, and queueing it as well would deliver it twice.
        process.stderr.write(`daemon: bridge ${bridge.sessionId} link lost on write, ${queue ? 'queueing' : 'refusing'} type=${msg.type ?? 'unknown'}\n`)
        if (queue) this.enqueue(bridge.sessionId, msg)
        return false
      }
      if (!flushed) {
        // Report the first stall on a connection and then go quiet. A socket that
        // stops draining stops draining for every subsequent write, so logging each
        // one turns a single fault into log volume proportional to the send rate —
        // which is exactly how one runaway loop wrote a 2.3GB daemon log. The stall
        // is a property of the connection; it deserves one line per connection.
        if (!bridge.backpressureLogged) {
          bridge.backpressureLogged = true
          process.stderr.write(`daemon: bridge ${bridge.sessionId} backpressure on type=${msg.type ?? 'unknown'} (further stalls on this connection suppressed)\n`)
        }
      } else {
        bridge.backpressureLogged = false
      }
      return true
    } catch (err) {
      process.stderr.write(`daemon: failed to write to bridge ${bridge.sessionId}, ${queue ? 'queueing' : 'refusing'}: ${err}\n`)
      if (queue) this.enqueue(bridge.sessionId, msg)
      return false
    }
  }

  private enqueue(sessionId: string, msg: Record<string, unknown>): void {
    let queue = this.messageQueues.get(sessionId)
    if (!queue) {
      queue = []
      this.messageQueues.set(sessionId, queue)
    }
    if (queue.length < this.maxQueueSize) {
      queue.push(msg)
      this.persistQueues()
    } else if (!this.queueFullLogged.has(sessionId)) {
      this.queueFullLogged.add(sessionId)
      process.stderr.write(`daemon: message queue full for ${sessionId} (${this.maxQueueSize}), dropping type=${msg.type ?? 'unknown'}\n`)
    }
  }

  /** The id a delivery for `sessionId` goes to: the launch a relaunch put in its place, if any (followed through each relaunch since). */
  current(sessionId: string): string {
    let id = sessionId
    for (let next = this.movedTo.get(id); next !== undefined; next = this.movedTo.get(id)) id = next
    return id
  }

  /** The session is about to be ended for a relaunch: from now, what comes for it is queued, not handed to the launch being ended. */
  retire(sessionId: string): void { this.retiring.add(sessionId) }

  /**
   * A relaunch of `oldId` ended. Started as `newId`: what was queued for the old id goes ahead of anything queued for the new one, and every
   * later delivery for the old id goes to the new one (the same id: it was not ended, and gets its queue). Not started (undefined): the queue
   * is dropped and returned, so the caller can say so.
   */
  moveQueue(oldId: string, newId: string | undefined): Array<Record<string, unknown>> {
    this.retiring.delete(oldId)
    const queue = this.messageQueues.get(oldId) ?? []
    this.messageQueues.delete(oldId)
    if (newId === undefined) { this.persistQueues(); return queue }
    if (newId !== oldId) this.movedTo.set(oldId, newId)
    if (queue.length) this.messageQueues.set(newId, [...queue, ...(this.messageQueues.get(newId) ?? [])])
    this.persistQueues()
    this.flushQueue(newId)
    return []
  }

  sendOrQueue(sessionId: string, msg: Record<string, unknown>): void {
    void this.deliver(sessionId, msg)
  }

  /**
   * sendOrQueue for a caller that must tell someone what became of the message: the adapter's outcome, not just the event.
   * A refusal or an uncertain delivery is still reported to the session's chat (delivery:failed), as for every sender.
   * Nothing awaits before the write, so it has happened by the time this returns a promise.
   */
  deliver(picked: string, msg: Record<string, unknown>): Promise<DeliveryResult> {
    const accepted = (via: string): Promise<DeliveryResult> => Promise.resolve({ status: 'accepted', via })
    // Picked before a relaunch took its place, or while it runs: it goes to the new launch.
    const sessionId = this.current(picked)
    if (this.retiring.has(sessionId)) { this.enqueue(sessionId, msg); return accepted('queued') }
    // Codex's MCP sidecar owns tool discovery. Capability changes must reach it
    // even though ordinary user messages route through the app-server.
    if (msg.type === 'tools_update') {
      const controls = this.controlBridges.get(sessionId)
      if (controls?.size) {
        for (const control of controls) this.sendToBridge(control, msg)
        return accepted('bridge-socket')
      }
      const bridge = this.bridges.get(sessionId)
      if (bridge) { this.sendToBridge(bridge, msg); return accepted('bridge-socket') }
      this.enqueue(sessionId, msg)
      return accepted('queued')
    }
    // Every registered session delivers through its adapter, which owns the
    // mechanics (Claude: writeOrQueue on its own transport; Codex: steer or
    // queue a turn). 'main' and unregistered ids have no adapter.
    const info = registry.get(sessionId)
    if (!info?.adapter) { return accepted(this.writeOrQueue(sessionId, withoutIntents(msg)) === 'written' ? 'bridge-socket' : 'queued') }
    const text = typeof msg.content === 'string' && msg.content ? msg.content : undefined
    const meta = msg.meta as Record<string, string> | undefined
    const complete = (result: DeliveryResult): DeliveryResult => {
      // Non-text content is no user input; its refusal stays silent (PINNED E1b).
      if (result.status !== 'accepted' && text) reportDeliveryFailure(sessionId, result, meta?.message_id)
      return result
    }
    try {
      return deliverToAdapter(info, msg as Notification, this.bridgeState(sessionId)).then(complete, err => complete({ status: 'unknown', reason: String(err) }))
    } catch (err) {
      return Promise.resolve(complete({ status: 'unknown', reason: String(err) }))
    }
  }

  /** Write to the session bridge, else enqueue (persisted), or with `queue` false refuse and keep no copy. Synchronous; the Claude adapter's delivery. */
  writeOrQueue(sessionId: string, msg: Record<string, unknown>, queue = true): 'written' | 'queued' | 'write-failed' | 'refused' {
    const bridge = this.bridges.get(sessionId)
    if (!bridge || (this.settling.has(sessionId) && msg.type === 'notification')) {
      if (!queue) return 'refused'
      this.enqueue(sessionId, msg)
      return 'queued'
    }
    return this.sendAndAnnounce(bridge, msg, queue) ? 'written' : queue ? 'write-failed' : 'refused' // sendToBridge re-queues on failure
  }

  /**
   * A freshly started session's bridge registers while Claude Code is still starting (its channel handler is not up yet, and its kickoff turn
   * is running); a notification pushed then is dropped by Claude Code with nothing logged. So the flush waits for the session's first idle
   * (`ready`), and a notification arriving meanwhile queues behind it. After `capMs` it flushes anyway: a session that never reports idle
   * must not hold its messages forever.
   */
  settleThenFlush(sessionId: string, ready: () => boolean, capMs = 30_000, pollMs = 250): void {
    const done = (): void => {
      const t = this.settling.get(sessionId)
      if (t === undefined) return
      clearInterval(t)
      this.settling.delete(sessionId)
      this.flushQueue(sessionId)
    }
    const earlier = this.settling.get(sessionId)
    if (earlier !== undefined) { clearInterval(earlier); this.settling.delete(sessionId) }
    let idle = false
    try { idle = ready() } catch {}
    if (idle) { this.flushQueue(sessionId); return }
    const startedAt = nowMs()
    this.settling.set(sessionId, setInterval(() => timed('bridge-settle', () => {
      let nowIdle = false
      try { nowIdle = ready() } catch {}
      if (nowIdle || nowMs() - startedAt >= capMs || !this.bridges.has(sessionId)) done()
    }), pollMs))
  }

  /** Registered, but what is sent to it now waits in its queue for its first idle (settleThenFlush). */
  isSettling(sessionId: string): boolean { return this.settling.has(sessionId) }

  private sendAndAnnounce(bridge: BridgeConn, msg: Record<string, unknown>, queue = true): boolean {
    const sent = this.sendToBridge(bridge, msg, queue)
    if (sent && msg.type === 'notification') emit('session:notification-written', { sessionId: bridge.sessionId, msg })
    return sent
  }

  flushQueue(sessionId: string): void {
    if (this.settling.has(sessionId)) return // held until the session's first idle (settleThenFlush)
    const queue = this.messageQueues.get(sessionId)
    if (!queue || queue.length === 0) return
    const bridge = this.bridges.get(sessionId)
    if (!bridge) return
    // What was queued (while the session started, or before a daemon restart) is held to the same rule as a new message: if the
    // session's policy no longer matches hydra.toml, or a restricted or write-confined session has no `verified` marker (a queue persisted for one that
    // was never verified, or that started before hydra verified starts), its notifications are dropped here (the thread is told why
    // and the remedy), the rest goes. A dropped notification is not redelivered: the sender sees the thread's notice.
    const info = registry.get(sessionId)
    const refused = info?.adapter ? gateReason(info) : undefined
    const sendable = refused ? queue.filter(m => m.type !== 'notification') : queue
    if (refused) process.stderr.write(`daemon: dropped ${queue.length - sendable.length} queued message(s) for ${sessionId}: ${refused}\n`)
    process.stderr.write(`daemon: flushing ${sendable.length} queued message(s) for ${sessionId}\n`)
    // Taken off before sending: a send that fails re-queues into a fresh queue, which survives this flush.
    this.messageQueues.delete(sessionId)
    this.queueFullLogged.delete(sessionId)
    // The first failed write stops the flush: sendToBridge has re-queued that message, and the rest follow it, so a later message
    // never overtakes an earlier one (a write that throws mid-flush used to let the next message through ahead of it).
    for (let i = 0; i < sendable.length; i++) {
      if (this.sendAndAnnounce(bridge, sendable[i]!)) continue
      for (const rest of sendable.slice(i + 1)) this.enqueue(sessionId, rest)
      break
    }
    this.persistQueues()
  }

  disconnect(sessionId: string): void {
    const settling = this.settling.get(sessionId)
    if (settling !== undefined) { clearInterval(settling); this.settling.delete(sessionId) }
    const bridge = this.bridges.get(sessionId)
    if (bridge) {
      try { bridge.socket.end() } catch {}
      this.bridges.delete(sessionId)
      this.droppedAt.set(sessionId, nowMs())
    }
  }

  persistQueues(): void {
    try {
      const data: Record<string, Array<Record<string, unknown>>> = {}
      for (const [sid, queue] of this.messageQueues) {
        if (queue.length > 0) data[sid] = queue
      }
      if (Object.keys(data).length > 0) {
        atomicWriteFileSync(this.queueFile, JSON.stringify(data) + '\n')
      } else {
        try { unlinkSync(this.queueFile) } catch {}
      }
    } catch (err) {
      process.stderr.write(`daemon: failed to persist message queues: ${err}\n`)
    }
  }

  restorePersistedQueues(): void {
    try {
      const raw = readFileSync(this.queueFile, 'utf8')
      const data = JSON.parse(raw) as Record<string, Array<Record<string, unknown>>>
      let total = 0
      for (const [sid, msgs] of Object.entries(data)) {
        if (msgs.length === 0) continue
        // Main has no registry record but has a bridge and a queue (main-handoff); a session with no record is gone.
        if (sid === 'main' || registry.has(sid)) {
          // A departing notice asks for a letter the old daemon was tracking; the restart lost that request (the letter, the note to pass on),
          // so replaying it would ask main for a letter nobody wants. The successor prompt is kept: main cleared and needs its pointer.
          // Ordinary messages to main are kept.
          const kept = sid === 'main' ? msgs.filter(m => m[DEPARTING_NOTICE] !== true) : msgs
          if (kept.length < msgs.length) process.stderr.write(`daemon: dropped ${msgs.length - kept.length} queued departing notice(s) for ${sid}: the handoff they asked for was from before the restart\n`)
          if (kept.length === 0) continue
          this.messageQueues.set(sid, kept)
          total += kept.length
        } else {
          process.stderr.write(`daemon: dropped ${msgs.length} queued message(s) for ${sid}: no such session\n`)
        }
      }
      if (total > 0) process.stderr.write(`daemon: restored ${total} queued message(s)\n`)
      this.persistQueues()
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        process.stderr.write(`daemon: failed to load queued messages: ${err}\n`)
      }
    }
  }
}

export const transport = new BridgeTransport()

/** A text delivery that was not accepted: log it and tell the session's chat (delivery:failed). */
export function reportDeliveryFailure(sessionId: string, result: Exclude<DeliveryResult, { status: 'accepted' }>, messageId?: string): void {
  process.stderr.write(`daemon: delivery failed for ${sessionId}: ${result.status}: ${result.reason}\n`)
  emit('delivery:failed', { sessionId, status: result.status, reason: result.reason, ...(messageId ? { messageId } : {}), ...(result.status === 'rejected' && result.standing ? { standing: true as const } : {}) })
}

