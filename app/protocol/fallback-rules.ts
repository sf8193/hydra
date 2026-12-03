import { isTerminal, type ProtocolRun } from './state.js'

// ---------------------------------------------------------------------------
// Participant-death fallback — when a non-owner dies and auto-resume is
// exhausted, a protocol can hand the work to the owner instead of cancelling.
// Fully DSL-driven: a protocol opts in by declaring an `on.fallback` transition
// out of the actor phases plus a `notifications.onFallback` hook for the owner
// instructions. The engine names no protocol (review is currently the only one
// that opts in). Never fires for a dead owner — the fallback asks the owner to
// work, which is meaningless when the owner is the one who vanished, and never
// when the caller passed `noFallback` (`+no-fallback`), which says an
// adversarial review or nothing.
//
// The same phase is also reachable without a death, via enterDirectSubagentPhase
// (`+subagent`) — see beginRun.
// ---------------------------------------------------------------------------

export function canFallbackOnDeath(run: ProtocolRun, deadRole: string): boolean {
  return !run.params.noFallback
    && deadRole !== run.protocol.ownerRole
    && !isTerminal(run)
    && !!run.protocol.phases[run.phase]?.on?.fallback
    && !!run.protocol.notifications.onFallback
}

// Deferred fallback: the current phase has no on.fallback (e.g. owner_turn, where
// firing fallback mid-composition would let the owner's pending advance() land on
// subagent_review and turn the defense into the review summary), but the protocol
// does support fallback from some other phase. Rather than cancel, remember the
// dead role and re-check once the owner advances into a fallback-eligible phase
// (see the _pendingFallback handling in onRunAdvance).
export function canDeferFallback(run: ProtocolRun, deadRole: string): boolean {
  if (run.params.noFallback) return false
  if (deadRole === run.protocol.ownerRole) return false
  if (isTerminal(run)) return false
  if (!run.protocol.notifications.onFallback) return false
  // The current phase doesn't have on.fallback, but some phase does
  return Object.values(run.protocol.phases).some(p => !!p.on?.fallback)
}

// Arm a deferred fallback. A fallback hands the ENTIRE review to the owner
// regardless of which role died, so a single marker covers every dead non-owner
// role: first write wins, and a second non-owner death in the same fallback-less
// phase is subsumed by the same deferred fallback rather than clobbering the
// first (which would drop a dead participant silently). Whichever role armed it
// gets named in the notification; the rest are retired at completion like any
// non-owner participant. Only relevant to a future multi-non-owner protocol —
// review has a single critic — but the engine is generic, so guard it here.
export function armDeferredFallback(run: ProtocolRun, deadRole: string): void {
  if (!run._pendingFallback) run._pendingFallback = deadRole
}
