// Shared types between protocol-dsl.ts and protocol-runner.ts.
// Keeps only what inline behaviors need — no dependency on Protocol or runner internals.

export type RunState = {
  readonly id: string
  readonly threadId: string
  readonly ownerSessionId: string
  phase: string
  currentRound: number
  readonly rounds: number
  readonly params: Record<string, unknown>
  readonly participants: Map<string, string>
  readonly sessionToRole: Map<string, string>
  readonly decisions: Array<{ phase: string; role: string; value: string; because: string }>
  readonly messageIds: string[]
  readonly statusHistory: string[]
  /** Set once a participant loss moves the run onto its declared fallback path. */
  _enteredFallback?: boolean
  /** What the run's prelude hands the roles spawned after it: its attachment, else its post (ProtocolSpec.preludes). */
  preludeBrief?: string
  /** How many times the prelude brief has been posted (2 after one revision); unset before the first post. */
  preludeBriefVersion?: number
  /** The operator's replies while the run awaited them, oldest first. */
  operatorReplies?: string[]
  /** The name of the starting session whose revision is being handed to the owner; unset: the operator's. Cleared once the owner has it. */
  replyFrom?: string
  /** The session that started the run for the operator (its name), when one did. */
  starterName?: string
  /** The starter's name when its `approve` ended the prelude. */
  approvedBy?: string
}

export type BehaviorContext = {
  postStatusLine: (run: RunState) => Promise<void>
  resetTimeout: (run: RunState) => void
  afterTransition: (run: RunState, prevPhase: string, content: string) => Promise<void>
  fireTransition: (run: RunState, event: string, content: string, reason: string) => Promise<void>
  safeSend: (threadId: string, text: string) => Promise<string[]>
  sendToActor: (run: RunState, content: string) => void
}

/** Return true to suppress the default notify/reset after this phase entry. All behaviors in the chain still run regardless — true does not halt the chain. */
export type PhaseBehaviorFn = (run: RunState, prevPhase: string, content: string, ctx: BehaviorContext) => boolean | Promise<boolean>

/**
 * Emitted on every non-terminal phase transition of a live run.
 *
 * Carries no authority — only enough to decide whether the event is yours, and
 * a "run state moved" nudge. Anything about the run's position, the round
 * counter included, is read from the run itself: a copy here would be a second
 * source of truth with nobody keeping it honest.
 */
export type PhaseChangeEvent = {
  protocol: string
  threadId: string
  phase: string
}

export type CompletionEvent = {
  protocol: string
  threadId: string
  topic?: string
  rounds: { completed: number; requested: number }
  outcome: 'complete' | 'cancelled'
  // Terminal FSM phase. A procedure can finish while its substantive result
  // remains unresolved; consumers must not treat outcome=complete as approval.
  terminalPhase?: string
  reason?: string
  decisions: Array<{ phase: string; role: string; value: string; because: string }>
  durationMs: number
  // Owner's closing summary posted in the cleanup phase (present on 'complete' only).
  // Verdict-less advances aren't recorded as decisions, so this is the only channel
  // for the cleanup content — consumers can't recover it from `decisions`.
  summary?: string
  // Which path the run took to its summary. 'normal' is the protocol as
  // designed; 'fallback' means a participant died and the owner finished the
  // work; 'direct' means the caller asked for the owner-run path up front.
  // Absent on 'cancelled' — a cancelled run never reached a summary, so it took
  // no path there. Consumers that treat every completion alike would otherwise
  // report an owner's self-review as an adversarial one.
  via?: 'normal' | 'fallback' | 'direct'
  // What the non-normal path gave up, in the protocol's own words (its
  // `fallbackDegradation`). Present only when `via` is set and not 'normal'.
  degradation?: string
}

/** What extend_phase() records among a run's decisions; every other record is an advance() verdict. */
export const EXTEND_RECORD = 'extend'

/** A run's verdicts: its decisions without the extend_phase() requests recorded beside them. */
export function verdicts<D extends { value: string }>(decisions: readonly D[]): D[] {
  return decisions.filter(d => d.value !== EXTEND_RECORD)
}
