import { jest } from 'bun:test'
import { readFileSync } from 'fs'
import { hosts } from '../../infra/host/pool.js'
import { onRunReply, onRunAdvance, onRunDisconnect, onRunReconnect, onRunExtend, protocolEvents, cancelRun, startProtocolRun, __test } from '../../app/protocol-runner.js'
import { transport } from '../../sessions/bridge-transport.js'
import { gateway } from '../../infra/config.js'
import { registry } from '../../sessions/registry.js'
import { engines } from '../../sessions/engine-instances.js'
import type { Protocol } from '../../protocols/dsl.js'
import type { ProtocolRun } from '../../app/protocol-runner.js'
import type { CompletionEvent } from '../../shared/protocol-types.js'
import type { SessionInfo } from '../../sessions/registry.js'
import { withoutIntents, type EngineAdapter } from '../../engines/engine-adapter.js'
import type { SessionLabel } from '../../shared/constants.js'
import { resolveSpawnLabel } from '../../infra/util.js'
import { tmuxLiveness } from '../../infra/tmux.js'
import { CodexEngineAdapter } from '../../engines/codex-engine-adapter.js'
import { _setWatchForTesting, type WatchEntry } from '../../connectors/github/pr-watch.js'
import type { CodexPiggyback } from '../../sessions/codex-piggyback.js'
import { codexAdapter } from './codex-adapter.js'
import { LOCAL_HOST } from '../../shared/host-protocol.js'

if (!__test) throw new Error('TestHarness requires NODE_ENV=test')
const { runs, threadToRun, sessionToRun, resetTimeout: armTimeout, WARNING_BEFORE_TIMEOUT_MS, TOTAL_PHASE_CAP_FACTOR: _CAP, setLifecycle, resetLifecycle } = __test
export const TOTAL_PHASE_CAP_FACTOR = _CAP
export { WARNING_BEFORE_TIMEOUT_MS }

type HarnessOpts = {
  rounds?: number
  topic?: string
  strike?: boolean
  ownerLabel?: SessionLabel
  /** The owner record's `sessionMetadata`, where the registry keeps the launched model. */
  ownerMetadata?: { model?: string }
  params?: Record<string, unknown>
  /** The session that started the run for the operator (review_session); unset: the operator started it. */
  starter?: string
}

export class TestHarness {
  // Assigned by the constructor for a synthetic run, or by started() once the
  // real startProtocolRun() returns. Never observable as undefined: started()
  // disposes and rethrows if the start fails.
  private _run!: ProtocolRun
  get run(): ProtocolRun { return this._run }
  readonly spawnOptsSeen: Array<Record<string, unknown>> = []
  private readonly sessionIds: Map<string, string>
  private lastTimeoutArmedAt: number
  private readonly origGatewaySend: typeof gateway.send
  private readonly origGatewayDelete: typeof gateway.delete
  private readonly origGatewayReact: typeof gateway.react
  private readonly origGatewayFetch: typeof gateway.fetchMessages
  private readonly origGatewayFetchPage: typeof gateway.fetchMessagePage
  private readonly origGatewayFetchById: typeof gateway.fetchMessageById
  private readonly origStderrWrite: typeof process.stderr.write
  private readonly completionListener: (e: CompletionEvent) => void
  private msgCounter = 0

  readonly threadMessages: Array<{ text: string; opts?: Record<string, unknown> }> = []
  /** Every post with the id the fake gateway gave it: the thread's history. */
  readonly posted: Array<{ id: string; text: string }> = []
  /** Ids the thread no longer holds: the fake history leaves them out, and deleting one throws. */
  readonly goneIds = new Set<string>()
  /** Ids the history pages leave out though the thread holds them; a single-message read still finds them. */
  readonly hiddenIds = new Set<string>()
  /** Ids whose single-message read fails. */
  readonly unreadableIds = new Set<string>()
  /** How many history pages the dump read. */
  pageReads = 0
  /** Files attached to thread posts, read while sending (a sender may remove them after). */
  readonly attachedFiles: Array<{ name: string; content: string }> = []
  readonly completionEvents: CompletionEvent[] = []
  readonly killedSessions: string[] = []
  private stopSpy?: { mockRestore(): void }
  private lifecycleOverridden = false

  /**
   * `defer` skips the synthetic run: the environment (gateway mocks, fake
   * timers, completion listener) is installed but no run exists yet, so
   * started() can hand the job to the real startProtocolRun(). Only that path
   * exercises spawn-time branches — the direct-subagent entry never spawns
   * anyone, which a hand-built run cannot show.
   */
  constructor(proto: Protocol, opts: HarnessOpts = {}, defer = false) {
    this.origStderrWrite = process.stderr.write
    process.stderr.write = (() => true) as any

    this.origGatewaySend = gateway.send.bind(gateway)
    this.origGatewayDelete = gateway.delete.bind(gateway)
    this.origGatewayReact = gateway.react.bind(gateway)
    this.origGatewayFetch = gateway.fetchMessages.bind(gateway)
    this.origGatewayFetchPage = gateway.fetchMessagePage.bind(gateway)
    this.origGatewayFetchById = gateway.fetchMessageById.bind(gateway)

    const harness = this
    ;(gateway as any).send = async (_channelId: string, text: string, sendOpts?: Record<string, unknown>) => {
      const id = `msg-${++harness.msgCounter}`
      harness.threadMessages.push({ text, opts: sendOpts })
      harness.posted.push({ id, text })
      for (const f of (sendOpts?.files as string[] | undefined) ?? []) harness.attachedFiles.push({ name: f.split('/').pop()!, content: readFileSync(f, 'utf8') })
      return { id }
    }
    ;(gateway as any).delete = async (_channelId: string, id: string) => {
      if (harness.goneIds.has(id)) throw new Error(`unknown message ${id}`)
      harness.goneIds.add(id)
    }
    ;(gateway as any).react = async () => {}
    ;(gateway as any).fetchMessages = async () => []
    // The thread's history 100 at a time, newest first, as Discord pages it.
    ;(gateway as any).fetchMessagePage = async (_channelId: string, cursor?: string) => {
      harness.pageReads++
      const live = harness.posted.filter(m => !harness.goneIds.has(m.id) && !harness.hiddenIds.has(m.id))
      const end = cursor ? live.findIndex(m => m.id === cursor) : live.length
      const page = live.slice(Math.max(0, end - 100), end).reverse()
        .map(m => ({ id: m.id, authorId: 'bot', authorUsername: 'bot', content: m.text, attachmentCount: 0, createdAt: new Date() }))
      return end > 100 ? { messages: page, next: page[page.length - 1].id } : { messages: page }
    }
    ;(gateway as any).fetchMessageById = async (_channelId: string, id: string) => {
      if (harness.unreadableIds.has(id)) throw new Error(`could not read message ${id}`)
      const m = harness.posted.find(p => p.id === id)
      if (!m || harness.goneIds.has(id)) return null
      return { id: m.id, authorId: 'bot', authorUsername: 'bot', content: m.text, attachmentCount: 0, createdAt: new Date() }
    }

    jest.useFakeTimers()
    // flush() settles microtasks only, and a real stop is a tmux child that outlasts it: no session exists here, so tmux would only say stopped.
    this.stopSpy = jest.spyOn(hosts.local, 'stop').mockResolvedValue('stopped')

    this.sessionIds = new Map()
    this.completionListener = (e) => this.completionEvents.push(e)
    protocolEvents.onComplete(this.completionListener)
    this.lastTimeoutArmedAt = Date.now()

    if (defer) return

    const rounds = opts.rounds ?? 3
    const threadId = `test-thread-${crypto.randomUUID().slice(0, 8)}`
    const ownerRole = proto.ownerRole
    const roles = Object.keys(proto.roles)

    const participants = new Map<string, string>()
    const sessionToRole = new Map<string, string>()

    for (const role of roles) {
      const sid = `test-${role}-${crypto.randomUUID().slice(0, 8)}`
      this.sessionIds.set(role, sid)
      participants.set(role, sid)
      sessionToRole.set(sid, role)

      const info: SessionInfo = {
        sessionId: sid,
        topic: `${proto.display} ${proto.roles[role]}`,
        threadId,
        createdAt: Date.now(),
        lastActive: Date.now(),
        tmuxName: role,
        listening: false,
        engine: 'claude',
        adapter: runningClaude,
        sessionType: role === ownerRole ? 'thread_owner' : 'thread_guest',
      }
      registry.set(sid, info)
      this.bridgeUp(sid)
    }

    const ownerSessionId = this.sessionIds.get(ownerRole)!

    const run: ProtocolRun = {
      id: `run-${crypto.randomUUID().slice(0, 8)}`,
      protocol: proto,
      threadId,
      ownerSessionId,
      phase: proto.initialPhase,
      currentRound: 1,
      rounds,
      startedAt: Date.now(),
      _extensions: 0,
      _phaseStartedAt: Date.now(),
      params: { rounds, topic: opts.topic, strike: opts.strike, ...opts.params },
      participants,
      sessionToRole,
      protocolChildren: new Map(),
      timeout: undefined,
      _warningTimeout: undefined,
      _totalTimeout: undefined,
      disconnectTimers: new Map(),
      decisions: [],
      messageIds: [],
      statusHistory: [],
      strike: opts.strike ?? false,
    }

    runs.set(run.id, run)
    threadToRun.set(run.threadId, run.id)
    for (const sid of sessionToRole.keys()) {
      sessionToRun.set(sid, run.id)
    }

    this._run = run

    armTimeout(run)
  }

  /**
   * Build a harness around a run created by the real startProtocolRun(), with
   * session spawning mocked. Use it when what's under test happens at start —
   * otherwise the cheaper synthetic constructor is equivalent and faster.
   */
  static async started(proto: Protocol, opts: HarnessOpts = {}): Promise<TestHarness> {
    const h = new TestHarness(proto, opts, true)
    try {
      await h.startRealRun(proto, opts)
    } catch (err) {
      h.dispose()
      throw err
    }
    return h
  }

  private async startRealRun(proto: Protocol, opts: HarnessOpts): Promise<void> {
    const threadId = `test-thread-${crypto.randomUUID().slice(0, 8)}`
    const ownerRole = proto.ownerRole
    const ownerSid = `test-${ownerRole}-${crypto.randomUUID().slice(0, 8)}`

    registry.set(ownerSid, {
      sessionId: ownerSid,
      topic: `${proto.display} ${proto.roles[ownerRole]}`,
      threadId,
      createdAt: Date.now(),
      lastActive: Date.now(),
      tmuxName: ownerRole,
      listening: false,
      engine: 'claude',
      adapter: runningClaude,
      sessionType: 'thread_owner',
      ...(opts.ownerLabel && { label: opts.ownerLabel }),
      ...(opts.ownerMetadata && { sessionMetadata: opts.ownerMetadata as any }),
    })
    this.bridgeUp(ownerSid)
    this.sessionIds.set(ownerRole, ownerSid)

    // startProtocolRun spawns every non-owner role for real — stub the lifecycle
    // before it gets the chance. Tests can re-stub afterwards.
    this.mockResume()

    this._run = await startProtocolRun(proto, threadId, ownerSid, {
      rounds: opts.rounds ?? 3,
      topic: opts.topic,
      strike: opts.strike,
      ...opts.params,
    }, opts.starter)

    for (const [role, sid] of this._run.participants) this.sessionIds.set(role, sid)
    this.lastTimeoutArmedAt = Date.now()
    await this.flush()
  }

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  get phase(): string { return this.run.phase }
  get round(): number { return this.run.currentRound }
  get decisions(): typeof this.run.decisions { return this.run.decisions }

  get isTerminated(): boolean { return !runs.has(this.run.id) }

  sessionId(role: string): string {
    // A role spawned after start (a prelude's hand-off) is found on the run.
    const sid = this.sessionIds.get(role) ?? this._run?.participants.get(role)
    if (!sid) throw new Error(`unknown role: ${role}`)
    return sid
  }

  // ---------------------------------------------------------------------------
  // Actor simulation
  // ---------------------------------------------------------------------------

  async advance(role: string, content: string, verdict?: string): Promise<{ ok: boolean; reason?: string }> {
    const sid = this.sessionId(role)
    const result = await onRunAdvance(sid, content, verdict)
    await this.flush()
    if (!result.ok) return { ok: false, reason: result.reason }
    return { ok: true }
  }

  async reply(role: string, text: string): Promise<void> {
    const sid = this.sessionId(role)
    const msgIds = [`msg-${++this.msgCounter}`]
    await onRunReply(sid, text, this.run.threadId, msgIds)
    await this.flush()
  }

  /** A session's bridge: connected, so a message is written to the wire. A real session has one, which is what keeps it from being an orphan as the test's clock runs. */
  private readonly wire = new Map<string, Array<Record<string, unknown>>>()
  private bridgeUp(sid: string): void {
    const written: Array<Record<string, unknown>> = this.wire.get(sid) ?? []
    this.wire.set(sid, written)
    transport.set(sid, { sourceHost: LOCAL_HOST, sessionId: sid, buf: '', socket: { write: (d: string) => { written.push(JSON.parse(d)); return true }, end() {}, destroyed: false } as any })
  }

  disconnect(role: string): void {
    transport.delete(this.sessionId(role))
    onRunDisconnect(this.sessionId(role))
  }

  reconnect(role: string): void {
    this.bridgeUp(this.sessionId(role))
    onRunReconnect(this.sessionId(role))
  }

  extend(role: string, reason: string, minutes: number): { ok: boolean; reason?: string } {
    const result = onRunExtend(this.sessionId(role), reason, minutes)
    if (result.ok) this.lastTimeoutArmedAt = Date.now()
    return result
  }

  async cancel(reason: string): Promise<void> {
    await cancelRun(this.run, reason)
    await this.flush()
  }

  // ---------------------------------------------------------------------------
  // Registry control
  // ---------------------------------------------------------------------------

  // The provider's live signal (what isSessionWorking asks the adapter), not a registry field.
  setTurnState(role: string, state: 'working' | 'idle'): void {
    const info = registry.get(this.sessionId(role))
    if (info) info.adapter = Object.assign(Object.create(info.adapter), { turn: () => ({ live: state, activityAt: null, confirmedComplete: false, answer: () => null }) }) as EngineAdapter
  }

  setSessionDead(role: string, claudeSessionId?: string): void {
    const info = registry.get(this.sessionId(role))
    if (info) {
      info.deadAt = Date.now()
      transport.delete(info.sessionId)
      // Its execution is gone too: a stamp alone over a running session reads orphaned.
      info.adapter = Object.assign(Object.create(info.adapter), { liveness: () => 'dead' })
      if (claudeSessionId) (info as any).claudeSessionId = claudeSessionId
    }
  }

  // ---------------------------------------------------------------------------
  // Lifecycle mocking — overrides doSpawnSession/waitForBridge/killSession
  // ---------------------------------------------------------------------------

  mockResume(opts: { spawnMs?: number; waitMs?: number; spawnThrows?: boolean } = {}): void {
    const harness = this
    const spawnMs = opts.spawnMs ?? 0
    const waitMs = opts.waitMs ?? 0
    harness.lifecycleOverridden = true

    setLifecycle({
      doSpawnSession: async (topic: string, _a: any, _b: any, spawnOpts: any) => {
        harness.spawnOptsSeen.push(spawnOpts ?? {})
        if (spawnMs > 0) await new Promise<void>(r => setTimeout(r, spawnMs))
        if (opts.spawnThrows) throw new Error('mock resume spawn failed')
        const sid = `test-resumed-${crypto.randomUUID().slice(0, 8)}`
        const info: SessionInfo = {
          sessionId: sid,
          topic,
          threadId: spawnOpts?.joinThread ?? harness.run.threadId,
          createdAt: Date.now(),
          lastActive: Date.now(),
          tmuxName: `resumed-${sid.slice(14)}`,
          listening: false,
          engine: 'claude',
          adapter: runningClaude,
          sessionType: spawnOpts?.joinThread ? 'thread_guest' : 'thread_owner',
          ...resolveSpawnLabel(topic, spawnOpts?.label, spawnOpts?.inheritedLabel),
        }
        registry.set(sid, info)
        harness.bridgeUp(sid)
        return { name: info.tmuxName, sessionId: sid, threadId: info.threadId, url: '' }
      },
      waitForBridge: async (_sid: string, _timeoutMs: number) => {
        if (waitMs > 0) await new Promise<void>(r => setTimeout(r, waitMs))
        return true
      },
      killSession: async (info: any, _reason: string) => {
        harness.killedSessions.push(info.sessionId)
        registry.delete(info.sessionId)
        return { withdrawnItems: [] }
      },
    })
  }

  // ---------------------------------------------------------------------------
  // Time control
  // ---------------------------------------------------------------------------

  async tick(ms: number): Promise<void> {
    jest.advanceTimersByTime(ms)
    await this.flush()
  }

  async tickToWarning(): Promise<void> {
    const windowMs = this.run.protocol.windowMs(this.run.phase)
    if (!windowMs || windowMs <= WARNING_BEFORE_TIMEOUT_MS) return
    const elapsed = Date.now() - this.lastTimeoutArmedAt
    const remaining = (windowMs - WARNING_BEFORE_TIMEOUT_MS) - elapsed
    if (remaining > 0) await this.tick(remaining)
  }

  async tickToTimeout(): Promise<void> {
    const windowMs = this.run.protocol.windowMs(this.run.phase)
    if (!windowMs) return
    const elapsed = Date.now() - this.lastTimeoutArmedAt
    const remaining = windowMs - elapsed
    if (remaining > 0) await this.tick(remaining)
  }

  // ---------------------------------------------------------------------------
  // Observables
  // ---------------------------------------------------------------------------

  actorMessages(role: string): Array<Record<string, unknown>> {
    const sid = this.sessionId(role)
    return [...(this.wire.get(sid) ?? []), ...(transport.messageQueues.get(sid) ?? [])]
  }

  actorNotifications(role: string): string[] {
    return this.actorMessages(role)
      .filter(m => m.type === 'notification')
      .map(m => m.content as string)
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private async flush(): Promise<void> {
    const MAX_SETTLE_ITERATIONS = 50
    let prevPhase = this.run.phase
    let prevEvents = this.completionEvents.length
    let prevMessages = this.threadMessages.length
    let stableCount = 0

    for (let i = 0; i < MAX_SETTLE_ITERATIONS; i++) {
      await new Promise<void>(resolve => process.nextTick(resolve))

      const settled =
        this.run.phase === prevPhase &&
        this.completionEvents.length === prevEvents &&
        this.threadMessages.length === prevMessages

      if (settled) {
        if (++stableCount >= 3) return
      } else {
        stableCount = 0
        prevPhase = this.run.phase
        prevEvents = this.completionEvents.length
        prevMessages = this.threadMessages.length
      }
    }

    throw new Error(
      `flush() did not converge after ${MAX_SETTLE_ITERATIONS} iterations ` +
      `(phase=${this.run.phase}, events=${this.completionEvents.length}, msgs=${this.threadMessages.length})`
    )
  }

  dispose(): void {
    // Absent only when started() failed mid-start — dispose still has mocks,
    // timers and sessions to unwind.
    const run = this._run as ProtocolRun | undefined
    if (run) {
      clearTimeout(run.timeout)
      clearTimeout(run._warningTimeout)
      clearTimeout(run._totalTimeout)
      clearInterval(run._healthMonitor)
      for (const t of run.disconnectTimers.values()) clearTimeout(t)
    }

    jest.clearAllTimers()
    jest.useRealTimers()
    this.stopSpy?.mockRestore()

    protocolEvents.offComplete(this.completionListener)

    for (const sid of this.sessionIds.values()) {
      sessionToRun.delete(sid)
      registry.delete(sid)
      transport.delete(sid)
      transport.messageQueues.delete(sid)
    }
    if (run) {
      threadToRun.delete(run.threadId)
      runs.delete(run.id)
    }

    if (this.lifecycleOverridden) resetLifecycle()

    ;(gateway as any).send = this.origGatewaySend
    ;(gateway as any).delete = this.origGatewayDelete
    ;(gateway as any).react = this.origGatewayReact
    ;(gateway as any).fetchMessages = this.origGatewayFetch
    ;(gateway as any).fetchMessagePage = this.origGatewayFetchPage
    ;(gateway as any).fetchMessageById = this.origGatewayFetchById
    process.stderr.write = this.origStderrWrite
  }
}

export function createHarness(proto: Protocol, opts?: HarnessOpts): TestHarness {
  return new TestHarness(proto, opts)
}

/** createHarness, but the run comes from the real startProtocolRun(). */
export function createStartedHarness(proto: Protocol, opts?: HarnessOpts): Promise<TestHarness> {
  return TestHarness.started(proto, opts)
}

/** The real Claude adapter reporting its pane alive; harness sessions connect a bridge (`bridgeUp`), as real ones do. */
export const runningClaude = Object.assign(Object.create(engines.claude), { liveness: () => 'alive' }) as typeof engines.claude

/**
 * Shared fake EngineAdapter. Defaults are the members neutral code calls on
 * every record; override anything else per test. isConnected defaults to the
 * Claude answer (session bridge on the singleton transport).
 */

export function fakeAdapter(overrides: Record<string, unknown> = {}): EngineAdapter {
  return {
    provider: 'claude',
    channel: 'bridge',
    isConnected: (info: SessionInfo) => transport.bridges.has(info.sessionId),
    liveness: (info: SessionInfo) => tmuxLiveness(info.tmuxName),
    deliver: async (info: SessionInfo, msg: Record<string, unknown>) => { transport.writeOrQueue(info.sessionId, withoutIntents(msg)); return { status: 'accepted' } },
    turn: () => ({ activityAt: null, confirmedComplete: false, answer: () => null }),
    recoveryPlan: () => ({ generic: true, resume: null, fork: null }),
    ...overrides,
  } as unknown as EngineAdapter
}

/**
 * Shared fake CodexEngine: a safe default for every engine method
 * CodexEngineAdapter calls, so no test's fake is missing one. queueTurn, steer
 * and interruptActiveTurn record `queue:<text>`, `steer:<text>`,
 * `interrupt:<sessionId>` into `calls` (pass your own array as `calls` to read
 * it back). Override anything per test.
 */
export function fakeCodexEngine(overrides: Record<string, unknown> = {}): Record<string, any> {
  const e: Record<string, any> = {
    calls: [] as string[],
    isConnected: () => true,
    isSocketLive: async () => true,
    queueTurn: (_id: string, text: string) => { e.calls.push('queue:' + text); return true },
    steer: async (_id: string, text: string) => { e.calls.push('steer:' + text); return { status: 'accepted' as const, via: 'steer' } },
    interruptActiveTurn: async (id: string) => { e.calls.push('interrupt:' + id); return true },
    connect: async () => ({ threadId: 'fake-thread' }),
    connectAndResume: async () => ({}),
    connectAndFork: async () => ({ threadId: 'fake-fork' }),
    disconnect: () => {},
    discardSession: () => ({ queued: 0, unknown: 0 }),
    ...overrides,
  }
  return e
}

/** Fake app-server process helpers: no-ops that record `mcp:<sid>`, `start:<home>`, `stop:<home>`. */
export function fakeCodexProc() {
  const calls: string[] = []
  return {
    calls,
    registerMcp: (_homeDir: string, sid: string) => { calls.push('mcp:' + sid) },
    start: (o: { homeName: string }) => { calls.push('start:' + o.homeName); return 0 },
    stop: (home: string) => { calls.push('stop:' + home); return true },
  }
}

/** A real CodexEngineAdapter backed by a fake engine for piggyback/delivery tests. */
export function fakeCodexAdapter(engineOverrides: Record<string, unknown> = {}, _proc?: unknown, piggyback?: CodexPiggyback): CodexEngineAdapter {
  const e = fakeCodexEngine(engineOverrides)
  const adapter = codexAdapter(e, undefined, piggyback)
  adapter.isConnected = (info) => Boolean(e.isConnected(info.sessionId))
  adapter.liveness = (info) => e.isConnected(info.sessionId) ? 'alive' : 'dead'
  adapter.deliverTurn = async (info, msg, prefixItems?: readonly string[]) => {
    const text = msg.content
    if (typeof text !== 'string' || !text) return { status: 'rejected', retryable: false, reason: 'non-text content' }
    if (text === '[system] keepalive') return { status: 'rejected', retryable: false, reason: 'keepalive blocked for codex' }
    let deliveryText = prefixItems?.length ? `${prefixItems.join('\n\n')}\n\n---\n\n${text}` : text
    const meta = msg.meta
    if (meta?.downloaded_files) deliveryText += `\n\n[attachments: ${meta.downloaded_files}]`
    return e.steer(info.sessionId, deliveryText)
  }
  return adapter
}

/** A PR watch that delivers to `threadId` (revived when its session is dead), seeded without the network. */
export function seedPrWatch(prUrl: string, threadId: string, extra: Partial<WatchEntry> = {}): void {
  const prNumber = Number(prUrl.split('/').pop())
  _setWatchForTesting({
    prUrl, owner: 'o', repo: 'r', prNumber, to: threadId, revive: true, threadId, lastCheckedAt: '', lastReviewCommentId: 0,
    lastIssueCommentId: 0, lastReviewId: 0, lastHeadSha: '', lastCheckStatus: 'unknown', createdAt: 1, ...extra,
  })
}
