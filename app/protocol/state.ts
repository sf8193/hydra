import { EventEmitter } from 'events'
import type { StatusLineState } from '../../infra/util.js'
import type { ProtocolChildSpawnMetadata } from '../../sessions/protocol-registry.js'
import type { Protocol } from '../../protocols/dsl.js'
import { registry } from '../../sessions/registry.js'
import type { RunRecord } from '../../sessions/run-store.js'
import type { HostName } from '../../shared/host-protocol.js'
import type { RunInProgress } from '../../shared/run-in-progress.js'
import { verdicts, type CompletionEvent, type PhaseChangeEvent } from '../../shared/protocol-types.js'
import { doSpawnSession as _doSpawnSession, killSession as _killSession, waitForBridge as _waitForBridge } from '../session-lifecycle.js'
import { nowMs } from '../../shared/clock.js'

export const runnerLifecycle = {
  doSpawnSession: _doSpawnSession,
  waitForBridge: _waitForBridge,
  killSession: _killSession,
}

export function setRunnerLifecycle(overrides: { doSpawnSession?: typeof _doSpawnSession; waitForBridge?: typeof _waitForBridge; killSession?: typeof _killSession }): void {
  if (overrides.doSpawnSession) runnerLifecycle.doSpawnSession = overrides.doSpawnSession
  if (overrides.waitForBridge) runnerLifecycle.waitForBridge = overrides.waitForBridge
  if (overrides.killSession) runnerLifecycle.killSession = overrides.killSession
}

export function resetRunnerLifecycle(): void {
  runnerLifecycle.doSpawnSession = _doSpawnSession
  runnerLifecycle.waitForBridge = _waitForBridge
  runnerLifecycle.killSession = _killSession
}

// ---------------------------------------------------------------------------
// Run state
// ---------------------------------------------------------------------------

export type ProtocolRun = StatusLineState & {
  id: string
  protocol: Protocol
  threadId: string
  ownerSessionId: string
  /**
   * The session that started the run on the operator's behalf (`review_session`), the only session that may answer its
   * prelude in their place. Set once at start, never changed; unset when the operator started the run.
   */
  starterSessionId?: string
  /** The starter's name, taken when the run starts: how the seeds and posts name who set the topic and who approved. */
  starterName?: string
  /** Set when the starter's `approve` ended the prelude (their name); unset when the operator approved or the check lapsed. */
  approvedBy?: string
  /** The brief version of the starter's last `noted` answer: one per version, so a loop cannot flood the thread and the owner. */
  _starterNotedAt?: number
  /** Who wrote the revision being handed to the owner, set only for the starter (their name); unset: the operator. Read once by the owner's revision. */
  replyFrom?: string
  phase: string
  currentRound: number
  rounds: number
  startedAt: number
  params: Record<string, unknown>
  participants: Map<string, string>
  sessionToRole: Map<string, string>
  protocolChildren: Map<string, ProtocolChildRecord>
  timeout?: ReturnType<typeof setTimeout>
  _warningTimeout?: ReturnType<typeof setTimeout>
  _totalTimeout?: ReturnType<typeof setTimeout>
  _extensions: number
  _phaseStartedAt: number
  _resumeAttempts?: number
  _pendingFallback?: string
  // Set the moment the run leaves the normal path for the protocol's fallback
  // phase, by either door (participant death or a direct request). Read once, at
  // completion, to label the CompletionEvent — the phase itself can't say it,
  // since a completed run has already moved on to a terminal phase.
  _enteredFallback?: boolean
  // What a prelude hands the roles spawned after it: the latest prelude
  // advance's attachment when its phase declares one, else its post
  // (ProtocolSpec.preludes). A revision replaces it.
  preludeBrief?: string
  // How many times the prelude brief has been posted: 1 after the first post, 2 after a revision.
  preludeBriefVersion?: number
  // How many of operatorReplies the last posted brief had already seen; the rest are its notes.
  _repliesBeforeBrief?: number
  // The operator's replies while the run awaited them, oldest first: their
  // own words, which reach the roles spawned after the prelude.
  operatorReplies?: string[]
  // The operator's words that arrived while an advance was posting, taken once it returns.
  heldOperatorWords?: Array<{ said: string; ack?: (emoji: string) => void }>
  /** Set while an advance out of a prelude phase posts and, if it leaves the prelude, launches the roles: the operator's words still wait their turn then, though the phase has moved on. */
  _leavingPrelude?: boolean
  // Set once beginRun has started the run proper; a second call is a no-op.
  _begun?: boolean
  _healthMonitor?: ReturnType<typeof setInterval>
  _nudged?: boolean
  _escalated?: boolean
  _bridgeEscalated?: boolean
  // One entry per disconnect episode of a participant: set when the episode starts,
  // removed only on reconnect, replacement, retirement or run cleanup (an expired
  // grace timer's entry stays, so repeat reports of the same death are ignored).
  disconnectTimers: Map<string, ReturnType<typeof setTimeout>>
  decisions: Array<{ phase: string; role: string; value: string; because: string; context?: string }>
  strike: boolean
  /** Of messageIds, the ones the strike leaves in the thread. They are still saved with the transcript. */
  stayInThread?: string[]
  statusHistory: string[]
  summary?: string
  /** What hydra posted for the run, on web (run-posts.ts). */
  posts?: import('../../sessions/run-store.js').RunPost[]
}

export type ProtocolChildRecord = ProtocolChildSpawnMetadata & {
  phase: string
  parentSessionId: string
  result?: string
}

export const MAX_EXTENSIONS_PER_PHASE = 2
// Privacy outlives the phase record: child termination is asynchronous, so a
// retiring helper remains restricted until killSession has actually settled.
export const privateProtocolChildren = new Set<string>()
// Covers the interval between pre-launch protocol registration and the child
// appearing in the session registry. Phase cleanup must not open a write window.
export const pendingPrivateProtocolChildren = new Set<string>()
export const WARNING_BEFORE_TIMEOUT_MS = 2 * 60 * 1000
export const TOTAL_PHASE_CAP_FACTOR = 3
export const HEALTH_CHECK_INTERVAL_MS = 30_000
export const IDLE_NUDGE_MS = 5 * 60 * 1000
export const IDLE_ESCALATE_MS = 10 * 60 * 1000

export const runs = new Map<string, ProtocolRun>()
export const threadToRun = new Map<string, string>()
/** Runs kept from before a restart that cannot go on until `host` answers, by run id. Each holds its thread in `threadToRun`, and is not in `runs`. */
export const waitingRuns = new Map<string, WaitingRun>()
export const sessionToRun = new Map<string, string>()
export const transitioningRuns = new Set<string>()
export const cancellingRuns = new Set<string>()

// ---------------------------------------------------------------------------
// Completion event bus
// ---------------------------------------------------------------------------

class ProtocolEventBus extends EventEmitter {
  constructor() { super(); this.setMaxListeners(20) }
  emitComplete(event: CompletionEvent): void {
    for (const fn of this.listeners('complete')) {
      try { (fn as (e: CompletionEvent) => void)(event) }
      catch (err) { process.stderr.write(`daemon: completion event listener error: ${err}\n`) }
    }
  }
  emitPhaseChange(event: PhaseChangeEvent): void {
    for (const fn of this.listeners('phase-change')) {
      try { (fn as (e: PhaseChangeEvent) => void)(event) }
      catch (err) { process.stderr.write(`daemon: phase-change event listener error: ${err}\n`) }
    }
  }
  /** Listeners must be synchronous — async rejections are unhandled. */
  onPhaseChange(fn: (event: PhaseChangeEvent) => void): void { this.on('phase-change', fn) }
  offPhaseChange(fn: (event: PhaseChangeEvent) => void): void { this.off('phase-change', fn) }
  /** Listeners must be synchronous — async rejections are unhandled. */
  onComplete(fn: (event: CompletionEvent) => void): void { this.on('complete', fn) }
  offComplete(fn: (event: CompletionEvent) => void): void { this.off('complete', fn) }
  onceComplete(threadId: string, fn: (event: CompletionEvent) => void): () => void {
    const wrapper = (event: CompletionEvent) => {
      if (event.threadId !== threadId) return
      this.offComplete(wrapper)
      fn(event)
    }
    this.onComplete(wrapper)
    return () => this.offComplete(wrapper)
  }}

export const protocolEvents = new ProtocolEventBus()


export function getRunAndRole(sessionId: string): { run: ProtocolRun; role: string } | null {
  const runId = sessionToRun.get(sessionId)
  if (!runId) return null
  const run = runs.get(runId)
  if (!run) return null
  const role = run.sessionToRole.get(sessionId)
  if (!role) return null
  return { run, role }
}


/** The half of the round the run is in; none while it awaits the operator (no session is up). */
export function halfForPhase(run: ProtocolRun): 'top' | 'bottom' | undefined {
  const phase = run.protocol.phases[run.phase]
  return phase?.awaitsOperator ? undefined : phase?.half ?? 'top'
}

/** The round the run shows: 0 in its prelude (no round has started), else the current one. Counting is untouched. */
export function shownRound(run: ProtocolRun): number {
  return run.protocol.isPrelude(run.phase) ? 0 : run.currentRound
}

export function completedRoundsOf(run: ProtocolRun): number {
  return Math.max(0, run.currentRound - 1)
}

export function isTerminal(run: ProtocolRun): boolean {
  const phase = run.protocol.phases[run.phase]
  return !phase || Object.keys(phase.on).length === 0
}

export function clearPhaseTimers(run: ProtocolRun): void {
  if (run.timeout) { clearTimeout(run.timeout); run.timeout = undefined }
  if (run._warningTimeout) { clearTimeout(run._warningTimeout); run._warningTimeout = undefined }
  if (run._totalTimeout) { clearTimeout(run._totalTimeout); run._totalTimeout = undefined }
  if (run._healthMonitor) { clearInterval(run._healthMonitor); run._healthMonitor = undefined }
}


export function clearTimers(run: ProtocolRun): void {
  clearPhaseTimers(run)
  for (const timer of run.disconnectTimers.values()) clearTimeout(timer)
  run.disconnectTimers.clear()
}

export function formatAdvanceUsagePattern(proto: Protocol, phase: string): string {
  const ia = proto.phaseInteraction(phase)
  if (!ia || ia.verdict === 'none') return `advance({ content: "..." })`

  const example = ia.options?.[0] ?? '...'
  const alts = ia.options && ia.options.length > 1 ? ` (or: ${ia.options.slice(1).join(', ')})` : ''
  const verdictCall = `advance({ content: "...", verdict: "${example}" })${alts}`

  if (ia.verdict === 'optional') {
    return `advance({ content: "..." }) for progress, or ${verdictCall} to finish`
  }
  return verdictCall
}

export function resolveAdvanceEvent(run: ProtocolRun, verdict?: string): string | null {
  const phase = run.protocol.phases[run.phase]
  if (!phase) return null

  if (verdict) {
    const decision = Object.values(run.protocol.decisions).find(d => d.phase === run.phase)
    if (!decision) return null
    if (run.currentRound >= run.rounds) {
      const finalEvent = decision.finalEvents?.[verdict] ?? decision.finalEvent
      if (finalEvent) return finalEvent
    }
    if (!decision.events) return verdict
    return decision.events[verdict] ?? null
  }

  if (phase.finalAdvanceEvent && run.currentRound >= run.rounds) return phase.finalAdvanceEvent
  const when = phase.advanceEventWhen
  if (when && run.params[when.param] === when.value) return when.event
  return phase.advanceEvent ?? null
}


// Which door the run came through, for the CompletionEvent. `directSubagent`
// wins over `_enteredFallback` because the direct path sets both — it is the
// more specific truth: the caller chose this, nothing died.
export function completionVia(run: ProtocolRun): 'normal' | 'fallback' | 'direct' {
  if (run.params.directSubagent) return 'direct'
  if (run._enteredFallback) return 'fallback'
  return 'normal'
}

export function getRunByThread(threadId: string): ProtocolRun | undefined {
  const id = threadToRun.get(threadId)
  return id ? runs.get(id) : undefined
}

type WaitingRun = { rec: RunRecord; host: HostName }
/** The run that holds the thread while it waits for its host. */
export const getWaitingRunByThread = (threadId: string): WaitingRun | undefined => waitingRuns.get(threadToRun.get(threadId) ?? '')
/** The run a session belongs to while that run waits for its host. */
export const getWaitingRunBySession = (sessionId: string): WaitingRun | undefined => waitingRuns.get(sessionToRun.get(sessionId) ?? '')

/** The name of the protocol holding the thread, whether its run is going or waits for a host. */
export function protocolInThread(threadId: string): string | undefined {
  return getRunByThread(threadId)?.protocol.name ?? getWaitingRunByThread(threadId)?.rec.protocol
}

export function getActiveRuns(): ProtocolRun[] {
  return [...runs.values()].filter(r => !isTerminal(r))
}

/** `round 2 of 3`, or the prelude's `the check before round 1`. */
export function whereRunStood(run: Pick<ProtocolRun, 'protocol' | 'phase' | 'currentRound' | 'rounds'>): string {
  return run.protocol.isPrelude(run.phase) ? 'the check before round 1' : `round ${run.currentRound} of ${run.rounds}`
}

/** The runs still going, as `hydra health` lists them and `hydra restart` names them. */
export function runsInProgress(now = nowMs()): RunInProgress[] {
  return getActiveRuns().map(run => {
    const phase = run.protocol.phases[run.phase]
    const actor = phase?.awaitsOperator ? undefined : phase?.actor ? run.participants.get(phase.actor) : undefined
    const owner = registry.get(run.ownerSessionId)
    return {
      what: run.protocol.display.toLowerCase(),
      thread: run.threadId,
      url: owner?.threadUrl,
      owner: owner?.tmuxName ?? run.ownerSessionId,
      where: whereRunStood(run),
      turn: actor ? registry.get(actor)?.tmuxName ?? actor : 'the operator',
      minutes: Math.round((now - run.startedAt) / 60_000),
    }
  })
}

// Protocol context for autopsy — joins session to protocol state
export function getProtocolContext(sessionId: string): { protocol: string; phase: string; round: string; advanceCalled: boolean; role: string } | null {
  const runId = sessionToRun.get(sessionId)
  if (!runId) return null
  const run = runs.get(runId)
  if (!run) return null
  const role = run.sessionToRole.get(sessionId)
  if (!role) return null
  const advanceCalled = verdicts(run.decisions).some(d => d.role === role)
  return {
    protocol: run.protocol.name,
    phase: run.phase,
    round: `${run.currentRound}/${run.rounds}`,
    advanceCalled,
    role,
  }
}
