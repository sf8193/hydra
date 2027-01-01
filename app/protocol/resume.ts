/**
 * A daemon boot takes up the runs its predecessor left in `<state dir>/runs/` (sessions/run-store.ts): each run is rebuilt,
 * its live guest re-attached to it (the registry left it running), the turn holder's tools pushed again, and the timers
 * armed. A run that cannot go on is ended in the open: its guests get an end record, and its thread hears what was lost and
 * how to start it again. A run is never dropped silently.
 *
 * Deciding is `planResume`, a value; the rest of the file carries it out (decide, then act).
 */
import { keepPosts, lineSend, runSend } from './run-posts.js'
import { registry } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { occupancy } from '../../sessions/session-reachability.js'
import { occupied } from '../../sessions/occupancy.js'
import { hasUnreadableRunFiles, heldAtBoot, readRunRecords, removeRunRecord, savedClaudeId, setAsideUnreadableRunFiles, type RunRecord } from '../../sessions/run-store.js'
import type { Protocol } from '../../protocols/dsl.js'
import reviewProto from '../../protocols/review.js'
import spikeProto from '../../protocols/spike.js'
import { clearTimers, formatAdvanceUsagePattern, getWaitingRunByThread, privateProtocolChildren, protocolInThread, runnerLifecycle, runs, sessionToRun, threadToRun, transitioningRuns, waitingRuns, whereRunStood, type ProtocolChildRecord, type ProtocolRun } from './state.js'
import { lostRunText, notifyParticipant } from './notify.js'
import { persistRun } from './persist.js'
import { cleanupRun, setRunTools } from './tools.js'
import { armDeferredFallback, canDeferFallback, canFallbackOnDeath } from './fallback-rules.js'
import { beginRun, cancelRun, capLeftMs, enterFallbackPhase, onRunDisconnect, resetTimeout, resumeParticipant, startHealthMonitor } from './transitions.js'
import { hosts } from '../../infra/host/pool.js'
import { hostReadable } from '../../infra/host/session-presence.js'
import { nowDate, nowMs } from '../../shared/clock.js'
import type { HostName } from '../../shared/host-protocol.js'

/** How long after boot a participant's bridge has to be back before its absence is handled as a disconnect (the 3 s auto-resume, then the grace timer). */
const RECONNECT_WINDOW_MS = 30_000

const PROTOCOLS: Record<string, Protocol> = Object.fromEntries([reviewProto, spikeProto].map(p => [p.name, p]))

/** What a participant's session is at boot: running (re-attach it), or gone (resume it from its Claude session id, if the file has one). */
export type GuestState = { role: string; sessionId: string; claudeSessionId?: string; host?: HostName; running: boolean }

export type ResumePlan =
  | { kind: 'resume'; proto: Protocol; guests: GuestState[] }
  | { kind: 'end'; why: string }

/**
 * A run file older than any run lasts (a phase's hard cap is three of its windows, at most 90 minutes) is the leftover of a
 * daemon that did not write it down again: one that ran this run to its end, or one that did not know run files.
 */
export const STALE_RUN_MS = 3 * 60 * 60 * 1000

export function planResume(rec: RunRecord, protocols: Record<string, Protocol> = PROTOCOLS, now = nowMs()): ResumePlan {
  if (now - rec.savedAt > STALE_RUN_MS) return { kind: 'end', why: `it was last saved ${Math.round((now - rec.savedAt) / 3_600_000)}h ago, longer than a run lasts` }
  const proto = protocols[rec.protocol]
  if (!proto) return { kind: 'end', why: `this hydra does not know the "${rec.protocol}" protocol` }
  if (!proto.phases[rec.phase]) return { kind: 'end', why: `its saved phase "${rec.phase}" is not one this hydra has` }
  const owner = registry.get(rec.ownerSessionId)
  if (!owner) return { kind: 'end', why: 'its owner session is gone' }
  if (!occupied(occupancy(owner))) return { kind: 'end', why: 'its owner session was not running when hydra started' }
  if (protocolInThread(rec.threadId)) return { kind: 'end', why: 'this thread already holds another run' }
  const guests = rec.participants.filter(p => p.sessionId !== rec.ownerSessionId).map(p => {
    const info = registry.get(p.sessionId)
    // The id the session holds now; else the one its record held at boot (a guest resumed since the file was written got its id only when its bridge connected); else the file's.
    return { ...p, claudeSessionId: info?.claudeSessionId ?? savedClaudeId(p.sessionId) ?? p.claudeSessionId, host: hosts.nameOf({ host: info?.host ?? p.host }), running: !!info && info.sessionType === 'thread_guest' && occupied(occupancy(info)) }
  })
  const removed = guests.find(g => !g.running && !heldAtBoot(g.sessionId))
  if (removed) return { kind: 'end', why: `${proto.roles[removed.role] ?? removed.role} was ended after the run was last saved` }
  return { kind: 'resume', proto, guests }
}

/** Takes up every run file. Never throws: a run that fails here is ended and said so, and the boot goes on. */
export async function resumeRuns(): Promise<void> {
  for (const rec of readRunRecords()) {
    try { await resumeRun(rec) } catch (err) {
      const half = runs.get(rec.id)
      if (half) { clearTimers(half); cleanupRun(half) }
      process.stderr.write(`daemon: run ${rec.id} (${rec.protocol}) could not be taken up: ${err instanceof Error ? err.stack ?? err.message : err}\n`)
      await endRun(rec, `hydra could not take it up after restarting (${err instanceof Error ? err.message : err})`).catch(() => {})
    }
  }
  if (hasUnreadableRunFiles()) {
    await endGuestsOfUnreadableRuns()
    for (const name of setAsideUnreadableRunFiles()) process.stderr.write(`daemon: run file ${name} could not be read; moved aside as ${name}.bad (its guests were ended and their threads told)\n`)
  }
}

/**
 * A run file this hydra cannot read names guests it cannot know: the registry kept every running guest through boot, and each one no
 * resumed run holds is ended with a record, its thread told, and the thread's owner told.
 */
async function endGuestsOfUnreadableRuns(): Promise<void> {
  for (const info of [...registry.values()]) {
    if (info.sessionType !== 'thread_guest' || sessionToRun.has(info.sessionId)) continue
    const text = '⚠️ **A run was lost:** its saved state could not be read after hydra restarted. Start it again the way you started it.'
    await runnerLifecycle.killSession(info, 'the run it belonged to could not be read after hydra restarted', { ended: 'killed by hydra' }).catch(err => process.stderr.write(`daemon: ending ${info.sessionId} failed: ${err}\n`))
    if (info.threadId) await lineSend(info.threadId, text)
    const ownerId = info.threadId ? registry.getByThread(info.threadId) : undefined
    const owner = ownerId ? registry.get(ownerId) : undefined
    if (owner && occupied(occupancy(owner))) transport.sendOrQueue(owner.sessionId, { type: 'notification', content: `[system] ${text}`, meta: { chat_id: info.threadId!, message_id: '', user: 'system', user_id: 'system', ts: nowDate().toISOString() } })
    process.stderr.write(`daemon: guest ${info.sessionId} ended at boot: a run file could not be read\n`)
  }
}

/** Retries protocol runs whose gone remote guests waited for `host` to connect at boot. */
export async function resumeWaitingRunsForHost(host: HostName): Promise<void> {
  const due = [...waitingRuns.values()].filter(w => w.host === host)
  for (const { rec } of due) {
    if (!waitingRuns.delete(rec.id)) continue   // cancelled, or taken up by a later call, while an earlier one resumed
    try { await resumeRun(rec) } catch (err) {
      const half = runs.get(rec.id)
      if (half) { clearTimers(half); cleanupRun(half) }
      process.stderr.write(`daemon: run ${rec.id} (${rec.protocol}) could not be taken up after ${host} connected: ${err instanceof Error ? err.stack ?? err.message : err}\n`)
      await endRun(rec, `hydra could not take it up after restarting (${err instanceof Error ? err.message : err})`).catch(() => {})
    }
  }
}

/** Ends the `protocol` run this thread holds for a host that has not answered; false when it holds none. */
export async function cancelWaitingRun(threadId: string, protocol: string): Promise<boolean> {
  const rec = getWaitingRunByThread(threadId)?.rec
  if (rec?.protocol !== protocol) return false
  waitingRuns.delete(rec.id)
  await endRun(rec, 'it was cancelled while it waited for its machine to answer')
  return true
}

async function resumeRun(rec: RunRecord): Promise<void> {
  const plan = planResume(rec)
  if (plan.kind === 'end') return endRun(rec, plan.why)
  const { proto, guests } = plan
  const waitingGuest = guests.find(g => !g.running && g.host && g.host !== hosts.localName && !hostReadable(hosts.of({ host: g.host })))
  if (waitingGuest?.host) {
    // Its sessions stay the run's while it waits, the gone ones too: nothing reaps, relaunches or disowns them.
    for (const p of rec.participants) sessionToRun.set(p.sessionId, rec.id)
    waitingRuns.set(rec.id, { rec, host: waitingGuest.host })
    threadToRun.set(rec.threadId, rec.id)   // its thread stays taken: a second run started meanwhile would end this one
    process.stderr.write(`daemon: ${proto.name} run ${rec.id}: waiting for host ${waitingGuest.host} to resume ${waitingGuest.role}\n`)
    return
  }

  const run: ProtocolRun = {
    id: rec.id, protocol: proto, threadId: rec.threadId, ownerSessionId: rec.ownerSessionId,
    starterSessionId: rec.starterSessionId, starterName: rec.starterName, approvedBy: rec.approvedBy, replyFrom: rec.replyFrom,
    phase: rec.phase, currentRound: rec.currentRound, rounds: rec.rounds, startedAt: rec.startedAt,
    params: rec.params, participants: new Map(), sessionToRole: new Map(), protocolChildren: new Map(rec.children as Array<[string, ProtocolChildRecord]> | undefined),
    _extensions: rec.extensions, _phaseStartedAt: rec.phaseStartedAt, _resumeAttempts: rec.resumeAttempts,
    _enteredFallback: rec.enteredFallback, _begun: rec.begun, _pendingFallback: rec.pendingFallback, disconnectTimers: new Map(),
    decisions: rec.decisions, strike: rec.strike, stayInThread: rec.stayInThread, messageIds: rec.messageIds, statusHistory: rec.statusHistory,
    preludeBrief: rec.preludeBrief, preludeBriefVersion: rec.preludeBriefVersion, _repliesBeforeBrief: rec.repliesBeforeBrief,
    operatorReplies: rec.operatorReplies, _starterNotedAt: rec.starterNotedAt, summary: rec.summary, posts: rec.posts,
  }
  runs.set(run.id, run)
  threadToRun.set(run.threadId, run.id)
  for (const p of rec.participants) {
    const alive = p.sessionId === rec.ownerSessionId || guests.find(g => g.sessionId === p.sessionId)?.running
    if (!alive) continue
    run.participants.set(p.role, p.sessionId)
    run.sessionToRole.set(p.sessionId, p.role)
    sessionToRun.set(p.sessionId, run.id)
  }

  // A run that was saved before it began (its owner's prelude never finished) has no critic yet: start it as the original start would.
  if (!rec.begun && !proto.isPrelude(run.phase) && !run.params.directSubagent) {
    await beginRun(run).catch(() => {}) // beginRun cancelled the run and said why in the thread
    return
  }
  for (const [sid, child] of run.protocolChildren) if (child.phase === run.phase && proto.phases[run.phase]?.privateChildren && registry.has(sid)) privateProtocolChildren.add(sid)

  // A guest whose session is gone is resumed from its Claude session id, as when it dies mid-run (resumeParticipant); with
  // none to resume, or a resume that fails, the run takes the protocol's own way out of a lost participant, or ends. The run
  // refuses an `advance` while this goes on (a resume spawns a session, and the holder's call must not land between).
  const gone = guests.filter(g => !g.running)
  if (gone.length) transitioningRuns.add(run.id)
  try {
    for (const g of gone) {
      try {
        if (!g.claudeSessionId) throw new Error('no session id to resume it from')
        await resumeParticipant(run, g.role, g.sessionId, g.claudeSessionId, g.host)
      } catch (err) {
        const why = `${proto.roles[g.role] ?? g.role} could not be resumed after hydra restarted (${err instanceof Error ? err.message : err})`
        run.participants.set(g.role, g.sessionId)
        run.sessionToRole.set(g.sessionId, g.role)
        if (canFallbackOnDeath(run, g.role)) {
          process.stderr.write(`daemon: ${proto.name} run: ${why}; falling back\n`)
          await enterFallbackPhase(run, g.role)
        } else if (canDeferFallback(run, g.role)) {
          process.stderr.write(`daemon: ${proto.name} run: ${why}; falling back when the owner moves on\n`)
          armDeferredFallback(run, g.role)
        } else {
          await cancelRun(run, why, { lost: true })
          return
        }
      }
    }
  } finally { transitioningRuns.delete(run.id) }

  setRunTools(run)
  persistRun(run)
  resetTimeout(run)
  startHealthMonitor(run)
  watchForReconnect(run)
  process.stderr.write(`daemon: ${proto.name} run ${run.id}: resumed in "${run.phase}" (round ${run.currentRound}/${run.rounds})\n`)
  // A phase whose hard cap ran out while hydra was down is taken to its expiry (resetTimeout fired it at once): that says what happened, once.
  if ((capLeftMs(run) ?? 1) > 0) await announceResumed(run)
}

/** A participant whose bridge is not back after the window is handled like any other disconnect: the run's own 3 s auto-resume, then its grace timer. */
function watchForReconnect(run: ProtocolRun): void {
  for (const sid of run.participants.values()) {
    if (transport.has(sid)) continue
    const timer = setTimeout(() => onRunDisconnect(sid), RECONNECT_WINDOW_MS)
    timer.unref?.()
  }
}

/** Tells the thread, and the participants, that the run went on; the turn holder is told it is theirs, and to call `advance` again if a call failed while hydra was down. */
async function announceResumed(run: ProtocolRun): Promise<void> {
  const actorRole = run.protocol.phases[run.phase]?.actor
  const actorSid = run.protocol.phases[run.phase]?.awaitsOperator ? undefined : actorRole ? run.participants.get(actorRole) : undefined
  const holder = actorSid ? registry.get(actorSid)?.tmuxName ?? actorSid : undefined
  const line = holder
    ? `🔄 hydra restarted; the ${run.protocol.display.toLowerCase()} goes on at ${whereRunStood(run)}. **${holder}** has the turn.`
    : `🔄 hydra restarted; the ${run.protocol.display.toLowerCase()} goes on at ${whereRunStood(run)}.`
  void runSend(run, line).catch(() => {})
  for (const sid of run.participants.values()) {
    const mine = sid === actorSid
    const pattern = mine ? formatAdvanceUsagePattern(run.protocol, run.phase) : undefined
    notifyParticipant(run, sid, mine
      ? `[system] hydra restarted and your ${run.protocol.display.toLowerCase()} goes on. It is still your turn: use \`${pattern}\` when you are done. If an advance failed while hydra was down, call it again.`
      : `[system] hydra restarted and the ${run.protocol.display.toLowerCase()} goes on${holder ? `; ${holder} has the turn` : ''}. Wait for their notification.`)
  }
}

/** A run that cannot go on: its guests are ended with a record, its thread is told what was lost and how to start it again, its file is removed. */
async function endRun(rec: RunRecord, why: string): Promise<void> {
  if (threadToRun.get(rec.threadId) === rec.id) threadToRun.delete(rec.threadId)
  for (const p of rec.participants) {
    if (sessionToRun.get(p.sessionId) === rec.id) sessionToRun.delete(p.sessionId)
    if (p.sessionId === rec.ownerSessionId) continue
    const info = registry.get(p.sessionId)
    if (info?.sessionType === 'thread_guest' && info.threadId === rec.threadId) await runnerLifecycle.killSession(info, `the run it belonged to could not go on: ${why}`, { ended: 'killed by hydra' }).catch(err => process.stderr.write(`daemon: ending ${p.sessionId} failed: ${err}\n`))
  }
  const proto = PROTOCOLS[rec.protocol]
  const text = proto
    ? lostRunText(proto, why, whereRunStood({ protocol: proto, phase: rec.phase, currentRound: rec.currentRound, rounds: rec.rounds }))
    : `⚠️ **A ${rec.protocol} run was lost:** ${why}. Start it again the way you started it.`
  keepPosts(rec.threadId, rec.posts)
  await lineSend(rec.threadId, text)
  const owner = registry.get(rec.ownerSessionId)
  if (owner && occupied(occupancy(owner))) transport.sendOrQueue(owner.sessionId, { type: 'notification', content: `[system] ${text}`, meta: { chat_id: rec.threadId, message_id: '', user: 'system', user_id: 'system', ts: nowDate().toISOString() } })
  removeRunRecord(rec.id)
  process.stderr.write(`daemon: ${rec.protocol} run ${rec.id} ended at boot: ${why}\n`)
}
