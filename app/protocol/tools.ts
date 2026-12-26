import { registry, type SessionInfo } from '../../sessions/registry.js'
import { addCapability, removeCapability, setToolDescription, removeToolDescriptions, setToolInputSchema, removeToolInputSchemas } from '../../sessions/tool-surface.js'
import { killsInProgress } from '../session-lifecycle.js'
import { forgetRun, persistRun } from './persist.js'
import { keepPosts } from './run-posts.js'
import type { ProtocolChildSpawnMetadata } from '../../sessions/protocol-registry.js'
import { pushToolSurface } from '../../sessions/tool-surface.js'
import { requiredLenses } from '../../protocols/modifiers.js'
import { countsByRound, findingCounts, saysStuck, stage3Clean, stallBar, stalled, stuckTwice, STALL_ROUNDS } from '../../shared/review-convergence.js'
import {
  formatAdvanceUsagePattern, isTerminal, MAX_EXTENSIONS_PER_PHASE,
  pendingPrivateProtocolChildren, privateProtocolChildren, runnerLifecycle, runs,
  sessionToRun, threadToRun, type ProtocolRun,
} from './state.js'
import { nowMs } from '../../shared/clock.js'

export function describePhaseTools(run: ProtocolRun, sessionId: string): { descriptions: { advance: string; extend_phase: string }; schemas: { advance: object } } | null {
  const role = run.sessionToRole.get(sessionId)
  if (!role) return null
  if (run.protocol.phases[run.phase]?.actor !== role) return null
  const ia = run.protocol.phaseInteraction(run.phase)
  if (!ia) return null
  const remaining = MAX_EXTENSIONS_PER_PHASE - run._extensions
  const descriptions = {
    advance: formatAdvanceUsagePattern(run.protocol, run.phase),
    extend_phase: remaining > 0
      ? `Request more time in the current protocol phase (${remaining} remaining). Resets the idle timeout.`
      : `All extensions used (${MAX_EXTENSIONS_PER_PHASE}/${MAX_EXTENSIONS_PER_PHASE}). No more extensions available this phase.`,
  }
  const schemas = {
    advance: buildAdvanceSchema(ia),
  }
  return { descriptions, schemas }
}

export function buildAdvanceSchema(ia: { verdict: 'none' | 'required' | 'optional'; options?: readonly string[] }): object {
  const contentProp = { type: 'string', description: 'Your deliverable — posted to the thread verbatim.' }
  const verdictDesc = ia.options?.length
    ? `Structured choice: ${ia.options.join(', ')}.`
    : 'Optional structured choice (pass when the protocol phase requires one).'
  const verdictProp = { type: 'string', description: verdictDesc }
  return {
    type: 'object',
    properties: { content: contentProp, verdict: verdictProp },
    required: ia.verdict === 'required' ? ['content', 'verdict'] : ['content'],
  }
}

export function clearProtocolOverrides(info: SessionInfo): void {
  removeCapability(info, 'protocol_context')
  removeCapability(info, 'protocol_spawn')
  removeToolDescriptions(info, 'advance', 'extend_phase')
  removeToolInputSchemas(info, 'advance')
}

export function setProtocolTools(run: ProtocolRun, sessionId: string): void {
  const info = registry.get(sessionId)
  if (!info) return

  clearProtocolOverrides(info)

  const overrides = describePhaseTools(run, sessionId)
  if (overrides) {
    addCapability(info, 'protocol_context')
    setToolDescription(info, 'advance', overrides.descriptions.advance)
    setToolDescription(info, 'extend_phase', overrides.descriptions.extend_phase)
    setToolInputSchema(info, 'advance', overrides.schemas.advance)
  }

  const role = run.sessionToRole.get(sessionId)
  const phase = run.protocol.phases[run.phase]
  if (role === phase?.actor) {
    for (const capability of phase.capabilities ?? []) addCapability(info, capability)
  }

  pushToolSurface(sessionId)
}

export function setRunTools(run: ProtocolRun): void {
  for (const [, sid] of run.participants) setProtocolTools(run, sid)
  registry.persist()
}

export function clearProtocolTools(run: ProtocolRun): void {
  for (const [, sid] of run.participants) {
    const info = registry.get(sid)
    if (!info) continue
    clearProtocolOverrides(info)
    pushToolSurface(sid)
  }
  registry.persist()
}

export function registerParticipant(run: ProtocolRun, role: string, sessionId: string): void {
  run.participants.set(role, sessionId)
  run.sessionToRole.set(sessionId, role)
  sessionToRun.set(sessionId, run.id)
  setProtocolTools(run, sessionId)
  persistRun(run)
}

export function registerChild(run: ProtocolRun, parentSessionId: string, childSessionId: string, metadata: ProtocolChildSpawnMetadata): boolean {
  const role = run.sessionToRole.get(parentSessionId)
  const phase = run.protocol.phases[run.phase]
  if (role !== phase?.actor || !phase.capabilities?.includes('protocol_spawn')) return false
  ;(run.protocolChildren ??= new Map()).set(childSessionId, { phase: run.phase, parentSessionId, ...metadata })
  if (phase.privateChildren) privateProtocolChildren.add(childSessionId)
  persistRun(run)
  return true
}

export function markPrivateChildLaunching(sessionId: string): void {
  pendingPrivateProtocolChildren.add(sessionId)
}

export function finishPrivateChildLaunch(sessionId: string): void {
  pendingPrivateProtocolChildren.delete(sessionId)
  if (!registry.has(sessionId)) privateProtocolChildren.delete(sessionId)
}

export function registerChildResult(run: ProtocolRun, childSessionId: string, targetSessionId: string, text: string): boolean {
  const child = run.protocolChildren.get(childSessionId)
  if (!child || child.phase !== run.phase || child.parentSessionId !== targetSessionId) return false
  child.result = text.trim()
  persistRun(run)
  return true
}

export function releasePrivateChildWhenGone(sessionId: string): void {
  if (!registry.has(sessionId)) {
    privateProtocolChildren.delete(sessionId)
    return
  }
  // A concurrent/manual kill may already own this session. Keep the privacy
  // tombstone until registry removal proves the helper can no longer call us.
  const timer = setTimeout(() => releasePrivateChildWhenGone(sessionId), 250)
  timer.unref?.()
}

export function retireProtocolChildren(run: ProtocolRun, phase?: string): void {
  for (const [sessionId, child] of run.protocolChildren ?? []) {
    if (phase && child.phase !== phase) continue
    run.protocolChildren.delete(sessionId)
    const info = registry.get(sessionId)
    if (info && !killsInProgress.has(sessionId)) {
      void runnerLifecycle.killSession(info, 'protocol phase ended', { ended: 'killed by hydra' })
        .catch(err => process.stderr.write(`daemon: protocol child cleanup failed: ${err}\n`))
        .finally(() => releasePrivateChildWhenGone(sessionId))
    } else if (info) {
      releasePrivateChildWhenGone(sessionId)
    } else if (!pendingPrivateProtocolChildren.has(sessionId)) {
      privateProtocolChildren.delete(sessionId)
    }
  }
}


export function validateDelegatedBuildVerification(run: ProtocolRun, content: string): string | null {
  const reviewers = [...(run.protocolChildren?.values() ?? [])].filter(child =>
    child.phase === run.phase && child.readThread && !!child.phaseBudgetMs && !!child.result)
  if (reviewers.length === 0) {
    return 'step_passed requires a current-phase reviewer spawned with read_thread=true, and phase_budget that returned a result'
  }
  const verdicts = reviewers.map(reviewer => ({
    verdict: reviewer.result!.match(/(?:^|\n)[ \t]*verdict[ \t]*:[ \t]*(PASS WITH FIXES|PASS|FAIL)\b/i)?.[1]?.toUpperCase(),
    hasEvidence: /(?:^|\n)[ \t]*evidence[ \t]*:[ \t]*\S+/i.test(reviewer.result!),
  }))
  if (verdicts.some(({ verdict }) => verdict === 'FAIL')) {
    return 'step_passed is blocked because a current-phase reviewer returned `Verdict: FAIL`'
  }
  if (!verdicts.some(({ verdict, hasEvidence }) => verdict === 'PASS' && hasEvidence)) {
    return 'step_passed requires at least one reviewer result with `Verdict: PASS` and non-empty `Evidence:`'
  }
  const hasMechanicalChecks = /(?:^|\n)[ \t]*mechanical checks[ \t]*:[ \t]*\S+/i.test(content)
  const hasReviewer = /(?:^|\n)[ \t]*reviewer[ \t]*:[ \t]*\S+/i.test(content)
  const hasEvidence = /(?:^|\n)[ \t]*evidence[ \t]*:[ \t]*\S+/i.test(content)
  if (!hasMechanicalChecks || !hasReviewer || !hasEvidence) {
    return 'step_passed requires non-empty structured proof fields: `Mechanical checks:`, `Reviewer:`, and `Evidence:`'
  }
  return null
}

// Lens helpers are the reviewer's own native subagents, which Hydra can't observe,
// so the gate is on the output: `+<lens>` sections.
// ponytail: trusts the reviewer not to write a section it didn't delegate; same trust as its own review.
function lensSection(name: string): RegExp {
  // A section line: optional markdown lead (#, >, *, _, `, bullets, "1.") then `+name` not followed by more lens-name chars.
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|\\n)[\\s#>*_\`-]*(\\d+\\.\\s*)?[*_\`]*\\+${esc}(?![a-z0-9-])`, 'i')
}

export function validateRequestedReviewLenses(run: ProtocolRun, content: string, verdict?: string): string | null {
  const required = requiredLenses(run.params)
  const lensHint = 'Run each required lens in its own native subagent and report it under a "+<lens>:" section (or "+<lens>: helper returned nothing")'
  // +subagent is a single pass: every lens in this one summary.
  if (run.phase === 'subagent_review') {
    const missing = required.filter(n => !lensSection(n).test(content))
    return missing.length ? `missing lens section${missing.length > 1 ? 's' : ''}: ${missing.map(n => `+${n}:`).join(', ')}. ${lensHint} before advancing` : null
  }
  // Critic: lenses run in their stage, so coverage accumulates across rounds and is checked at approve.
  const covered = new Set<string>((run.params.coveredLenses as string[] | undefined) ?? [])
  for (const n of required) if (lensSection(n).test(content)) covered.add(n)
  run.params.coveredLenses = [...covered]
  if (verdict !== 'approve') return null
  const missing = required.filter(n => !covered.has(n))
  if (missing.length) return `cannot approve: lens${missing.length > 1 ? 'es' : ''} never reported: ${missing.map(n => `+${n}:`).join(', ')}. ${lensHint}`
  return null
}

const plural = (n: number, word: string) => `${n} ${word} finding${n === 1 ? '' : 's'}`

/**
 * The severity gate on a critic's verdict. Every critique declares its open findings (`Structural: n · Bounded: m`).
 * Approve is refused while a structural finding is open; any other verdict is refused when none is, since bounded
 * findings ride in the approval and get no round of their own. Once the structural count has stalled (this critique's
 * count no lower than STALL_ROUNDS critiques ago: the same rule the critic's turn notice states), the critic approves
 * with its list, or goes on only with a `Stuck:` line.
 */
export function validateCriticVerdict(run: ProtocolRun, content: string, verdict: string): string | null {
  const counts = findingCounts(content)
  if (!counts) return 'end the critique with a line `Structural: <n> · Bounded: <m>`: the findings still open (not fixed, not settled), each tagged structural or bounded'
  const trail = countsByRound(run.decisions)
  const stuck = stalled(trail, counts)
  // The staged loop approves from a clean last stage; a stage with nothing structural moves on in the same turn.
  const stagesLeft = run.params.autoReviewLenses === true && !run.params.noAutoLenses && !stage3Clean(content)
  const runOn = 'run the next stage in this same turn, and approve once stage 3 is clean (a `Stage 3: clean` line)'
  if (verdict === 'approve') {
    if (stuck) return null
    if (counts.structural > 0) return `cannot approve: ${plural(counts.structural, 'structural')} open. Approve once none is, listing the open bounded ones for the owner to apply`
    if (stagesLeft) return `cannot approve yet: ${runOn}`
    return null
  }
  if (counts.structural === 0) return stagesLeft
    ? `nothing structural is open at this stage: ${runOn}, listing the ${plural(counts.bounded, 'bounded')}`
    : `nothing structural is open: approve, listing the ${plural(counts.bounded, 'bounded')} for the owner to apply with no further round`
  if (stuck && !saysStuck(content)) return `your structural count (${counts.structural}) is no lower than ${STALL_ROUNDS} critiques ago (${stallBar(trail)}): approve with your open findings listed, or add a line \`Stuck: <why>\``
  return null
}

/** A stalled `Stuck:` non-approval straight after another: the review cannot move, so it ends unresolved (review.ts `critic_stuck`). */
export function criticStuckTwice(run: ProtocolRun, content: string, verdict: string): boolean {
  return stuckTwice(run.decisions, { phase: 'critic_turn', role: 'critic', value: verdict, because: content })
}



export function advancePhase(run: ProtocolRun, to: string, from: string): boolean {
  if (run.phase !== from) return false
  retireProtocolChildren(run, from)
  run.phase = to
  run._extensions = 0
  run._phaseStartedAt = nowMs()
  run._nudged = false
  run._escalated = false
  run._bridgeEscalated = false
  if (run._warningTimeout) { clearTimeout(run._warningTimeout); run._warningTimeout = undefined }
  if (run._totalTimeout) { clearTimeout(run._totalTimeout); run._totalTimeout = undefined }
  if (!isTerminal(run)) setRunTools(run)
  persistRun(run)
  return true
}

// Rounds the run actually finished. The counter names the round in FLIGHT, so
// a run that stops mid-round has completed one fewer — and a direct start, which
// never enters a round at all, has completed none. Only a run that reached its
// closing phase has finished the round it is counting.


export function cleanupRun(run: ProtocolRun): void {
  retireProtocolChildren(run)
  run._pendingFallback = undefined
  for (const sid of run.sessionToRole.keys()) sessionToRun.delete(sid)
  threadToRun.delete(run.threadId)
  runs.delete(run.id)
  keepPosts(run.threadId, run.posts)
  forgetRun(run)
}
