import type { CompletionEvent } from './protocol-types.js'
import { criticVerdicts, openAtApproval } from './review-convergence.js'

export type ReviewResult = 'approved' | 'approved_after_changes' | 'approved_with_open' | 'unresolved' | 'owner_run' | 'unknown'

/** Procedure completion is not approval. Classify the critic's final decision. */
export function reviewResult(event: CompletionEvent): ReviewResult {
  // Cancelled while closing a run that had already stopped unapproved (round cap or stuck).
  if (event.terminalPhase === 'unresolved_cleanup') return 'unresolved'
  if (event.outcome !== 'complete') return 'unknown'
  if (event.terminalPhase === 'unresolved') return 'unresolved'
  const criticDecisions = criticVerdicts(event.decisions)
  const last = criticDecisions.at(-1)?.value
  if (event.via === 'fallback' || event.via === 'direct') {
    // A self-review cannot clear a live critic's outstanding change request.
    return last === 'request_changes' || last === 'approve_with_changes' ? 'unresolved' : 'owner_run'
  }
  if (event.via !== 'normal' || event.terminalPhase !== 'complete') return 'unknown'
  if (last !== 'approve') return 'unknown'
  // Approved once the structural count stalled, with structural findings still open: they went to the human.
  if ((openAtApproval(event.decisions)?.structural ?? 0) > 0) return 'approved_with_open'
  return criticDecisions.some(d => d.value === 'approve_with_changes')
    ? 'approved_after_changes'
    : 'approved'
}

export function reviewResultLabel(result: ReviewResult): string {
  switch (result) {
    case 'approved': return 'approved'
    case 'approved_after_changes': return 'approved after changes and critic recheck'
    case 'approved_with_open': return 'approved with structural findings still open'
    case 'unresolved': return 'changes unresolved'
    case 'owner_run': return 'owner-run review (no critic verdict)'
    case 'unknown': return 'no valid critic verdict'
  }
}
