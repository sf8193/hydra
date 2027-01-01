import { registry } from '../../sessions/registry.js'
import { hosts } from '../../infra/host/pool.js'
import { removeRunRecord, writeRunRecord, RUN_FILE_VERSION, type RunRecord } from '../../sessions/run-store.js'
import { isTerminal, type ProtocolRun } from './state.js'
import { nowMs } from '../../shared/clock.js'

/** The run as a file holds it: what the next daemon needs to rebuild it, and nothing it can rederive (timers, maps, the protocol object). */
export function snapshotRun(run: ProtocolRun): RunRecord {
  return {
    v: RUN_FILE_VERSION,
    id: run.id,
    protocol: run.protocol.name,
    threadId: run.threadId,
    ownerSessionId: run.ownerSessionId,
    starterSessionId: run.starterSessionId,
    starterName: run.starterName,
    approvedBy: run.approvedBy,
    replyFrom: run.replyFrom,
    phase: run.phase,
    currentRound: run.currentRound,
    rounds: run.rounds,
    startedAt: run.startedAt,
    phaseStartedAt: run._phaseStartedAt,
    extensions: run._extensions,
    resumeAttempts: run._resumeAttempts,
    enteredFallback: run._enteredFallback,
    begun: run._begun,
    pendingFallback: run._pendingFallback,
    children: run.protocolChildren.size ? [...run.protocolChildren] : undefined,
    params: run.params,
    participants: [...run.participants].map(([role, sessionId]) => {
      const info = registry.get(sessionId)
      const host = hosts.nameOf(info ?? registry.get(run.ownerSessionId) ?? {})
      return { role, sessionId, claudeSessionId: info?.claudeSessionId, host }
    }),
    decisions: run.decisions,
    strike: run.strike,
    stayInThread: run.stayInThread,
    messageIds: run.messageIds,
    statusHistory: run.statusHistory,
    posts: run.posts,
    preludeBrief: run.preludeBrief,
    preludeBriefVersion: run.preludeBriefVersion,
    repliesBeforeBrief: run._repliesBeforeBrief,
    operatorReplies: run.operatorReplies,
    starterNotedAt: run._starterNotedAt,
    summary: run.summary,
    savedAt: nowMs(),
  }
}

/** Writes the run's file. A run past its last phase has none: it is over, and the next daemon has nothing to resume. */
export function persistRun(run: ProtocolRun): void {
  if (isTerminal(run)) return
  try { writeRunRecord(snapshotRun(run)) } catch (err) { process.stderr.write(`daemon: run ${run.id} not saved: ${err instanceof Error ? err.message : err}\n`) }
}

export function forgetRun(run: ProtocolRun): void {
  removeRunRecord(run.id)
}
