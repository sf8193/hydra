// Post-reboot / crash recovery engine: manual `recover [name]` and automatic post-reboot recovery share recoverOne, dedup, and single-flight locking.
import { gateway } from '../infra/config.js'
import { recordHome } from './thread-kept.js'
import { registry, threadRegistry } from '../sessions/registry.js'
import { emojiOfName } from '../sessions/anchor-state.js'
import type { ThreadMetadata, SessionConversation, SessionInfo } from '../sessions/registry.js'
import { RECOVERY_REVERIFY_GUARD } from './session-lifecycle.js'
import { safeSend } from '../infra/util.js'
import { TMUX_HOLD_MS } from '../infra/tmux.js'
import { hosts } from '../infra/host/pool.js'
import { hostReadable } from '../infra/host/session-presence.js'
import { occupancy } from '../sessions/session-reachability.js'
import { occupied } from '../sessions/occupancy.js'
import { unwatchBySession } from '../connectors/github/pr-watch.js'
import { dedupForRecovery } from './recovery-dedup.js'
import { notifyOperator } from '../sessions/access.js'
import { parseIdleTtl } from '../shared/constants.js'
import { conversationOf, isOwnSessionOf, declaredEngineOf, declaredInToml, getSpecialist, readKickoff, setSpecialistThread, specialistForThread, targetKeyForThread, withTargetLock, type Specialist } from '../sessions/specialists.js'
import { formatAutoRecoverySummary, formatRecoveryGap, leftIdleNote, markListed, seedHeard, splitIdle, type LeftIdle, type RecoverResult } from './recover-idle.js'
import { isPlainWorker } from '../shared/policy-record.js'
import type { InboundMessage } from '../gateways/gateway.js'
import { nowMs } from '../shared/clock.js'
import { WITHDRAWN, type DeliverFailure } from '../shared/exit-codes.js'
import type { HostName } from '../shared/host-protocol.js'

export type { ReviveRequest, ReviveMethod, ReviveFailure, ReviveOutcome } from './revive-thread.js'
export { _setRecoveryDeps, _resetRecoveryDeps, _activeResumeLocksForTesting, currentRecoveryDeps, reviveThread, reviveFailureMessage, reviveFailureExit, deliverFailureForRevive, wasTornDown, backoffRefusal } from './revive-thread.js'
import { backoffRefusal, currentRecoveryDeps, deliverFailureForRevive, reviveThread, warnUnstoppedPane, type ReviveOutcome } from './revive-thread.js'

/** Test seam: the platform's answer to "is this thread still there?" (`threadExists` reports gone only on a definitive code). */
export const reviveDeps = { threadExists: (threadId: string) => gateway.threadExists(threadId) }

export type ThreadReviveResult =
  | { ok: true; revived: boolean; /** Where the session is: not the thread asked for when that id cannot be addressed. */ threadId: string }
  | { ok: false; failure: DeliverFailure }

/** Runs `fn` with the thread `asked` goes on in now, under that thread's lock (or `own`, its specialist's): a revive that held it may have moved the thread while this waited. */
async function atHome<T>(asked: string, own: string | undefined, fn: (threadId: string) => Promise<T>): Promise<T> {
  const threadId = recordHome(asked)
  const done = await withTargetLock(own ?? targetKeyForThread(threadId), async () => {
    const now = recordHome(threadId)
    return own || now === threadId ? { result: await fn(now) } : undefined
  })
  return done ? done.result : atHome(threadId, own, fn)
}

/**
 * `deliver --thread <id> --revive` for a thread no specialist owns: an unnamed thread heals only when asked. Under
 * the thread's lock: an orphan is reported (exit 4), never revived over; someone home, or a session whose host cannot answer, is left alone; a thread backing
 * off is refused before the platform is asked; otherwise, while the platform still has the thread, a session is
 * revived there with the plain resume prompt, even when hydra has no record of the thread. A deleted thread is exit 3.
 */
export function reviveThreadForDelivery(asked: string, initiator?: string, wanted?: () => boolean): Promise<ThreadReviveResult> {
  return atHome(asked, undefined, async threadId => {
    const home = registry.get(registry.getByThread(threadId) ?? '')
    const occ = occupancy(home)
    if (occ === 'orphaned') return { ok: false, failure: { kind: 'orphaned', reason: `${home!.tmuxName} is running but not connected; resume it in the thread, and kill it only if that fails` } }
    if (occupied(occ)) return { ok: true, revived: false, threadId }
    const refusal = backoffRefusal(threadId)
    if (refusal) return { ok: false, failure: { kind: 'failed', reason: refusal.reason } }
    // An id the platform cannot address is no deleted thread. A record that stored one (a session id where a thread id belongs) is revived into
    // a fresh thread (doSpawnSession rehomes it); an id nobody stored has nothing to revive.
    if (!gateway.isThreadId(threadId)) {
      if (!home && !threadRegistry.has(threadId)) return { ok: false, failure: { kind: 'gone', reason: `"${threadId}" is not a ${gateway.platform} thread id, and no session sits in it` } }
    } else if (!(await reviveDeps.threadExists(threadId))) return { ok: false, failure: { kind: 'gone', reason: `thread ${threadId} is gone` } }
    if (wanted && !wanted()) return WITHDRAWN
    const thread = threadRegistry.get(threadId) ?? threadStub(threadId, 'Continue the work in this thread.')
    const outcome = await reviveThread({ thread, backoffKey: threadId, ...(initiator && { initiator }), trigger: 'deliver --revive' })
    if (!outcome.ok) {
      if (outcome.failure.kind === 'unstopped-pane') await warnUnstoppedPane(recordHome(threadId), outcome.failure)
      return { ok: false, failure: deliverFailureForRevive(outcome.failure) }
    }
    return { ok: true, revived: true, threadId: outcome.result.threadId }
  })
}

/** A thread the daemon has no metadata for (the platform still has it, or it has none yet): enough for a respawn. */
export function threadStub(threadId: string, topic: string): ThreadMetadata {
  return { threadId, topic, sessionHistory: [], respawnCount: 0 } as unknown as ThreadMetadata
}

/**
 * A specialist's session started by the rule: in its thread while the platform has it, so the session resumes the conversation or reads
 * the history; in a new thread in its channel when `onPlatform` is false. The one copy of what that asks of `reviveThread`, for a refill
 * (`fill`) and for boot recovery of a session whose thread is gone, so both start the same session. Where the session ends up becomes the
 * specialist's thread, unless the specialist is `unstored` (a conversation's own session, never written to specialists.json). The caller
 * holds the specialist's lock and has checked there is somewhere to start it.
 */
export async function reviveSpecialist(name: string, specialist: Specialist, onPlatform: boolean, o: { initiator?: string; key: string; ignoreBackoff?: boolean; unstored?: boolean; conversation?: SessionConversation }): Promise<ReviveOutcome> {
  // A revive that failed after it moved the thread left the record naming the old one.
  const home = specialist.threadId && recordHome(specialist.threadId)
  const thread = (home && threadRegistry.get(home)) || threadStub(home ?? '', name)
  const idle = specialist.idle ? parseIdleTtl(specialist.idle) : null
  const outcome = await reviveThread({
    thread,
    ...(!onPlatform && { newThreadIn: specialist.channel }),
    respawnTopic: () => {
      const kickoff = readKickoff(specialist)
      if (!kickoff) throw new Error(`the specialist has no kickoff: ${declaredInToml() ? `give [specialists.${name}] a kickoff or kickoff_file in hydra.toml` : `set one with \`hydra specialist set ${name} --kickoff-file <file>\``}`)
      return kickoff
    },
    name, model: specialist.model, declaredEngine: declaredEngineOf(specialist), ...(specialist.workdir && { cwd: specialist.workdir }),
    // A quiet session ends: nudged, then reaped once it has been idle this long (idle-limit.ts). Applied by reviveThread, on every tier.
    ...(idle && { idleMs: idle }),
    // Whose account the session runs under comes from this id: a conversation's own session names its specialist (a session
    // it replaces from before that was kept, by its `<id>_…` name).
    specialist: o.conversation?.specialist ?? conversationOf({ tmuxName: name })?.specialist ?? name,
    ...(o.conversation && { conversation: o.conversation }),
    initiator: o.initiator ?? `specialist:${name}`, trigger: `specialist:${name}`,
    backoffKey: o.key, ignoreBackoff: o.ignoreBackoff,
  })
  if (outcome.ok && !o.unstored && outcome.result.threadId !== specialist.threadId) {
    // The session is already running in the new thread; a failed write must not fail the revive.
    try { setSpecialistThread(name, outcome.result.threadId) } catch (err) {
      process.stderr.write(`daemon: specialist ${name}: could not record its new thread ${outcome.result.threadId}: ${err}\n`)
    }
  }
  return outcome
}

// ---------------------------------------------------------------------------
// Recover — crash recovery via resume or resurrect
// ---------------------------------------------------------------------------

let recoveryInProgress = false
export const recovering = (): boolean => recoveryInProgress
const MAX_CONCURRENT = 2
const STAGGER_MS = 5_000

// Dead, recoverable sessions for the manual `recover` command. Broader than the
// auto-recover filter (which is thread_owner-only + excludes parked/ephemeral):
// a user may deliberately recover any non-guest session whose occupancy is dead and that the
// recoverOne cascade may act on (recoveryPlan().generic: every engine but Codex, whose live records its runtime reconnects and whose dead ones wait for `resume`).
// An orphan (running, stamped dead or not) is never a candidate: a revive would race it. resume and
// respawn tear it down first.
function findDeadSessions(): SessionInfo[] {
  return [...registry.values()].filter(info =>
    info.sessionType !== 'thread_guest'
    && info.adapter.recoveryPlan(info).generic
    // suppressAutoRecover intentionally NOT checked — it gates only AUTOMATIC boot recovery
    // (parked awaiting_pm / branch-gone); an explicit manual `recover` asks again (reviveThread refuses a gone branch again).
    && !occupied(occupancy(info))
    && threadRegistry.has(info.threadId),
  )
}

// Map a dead SessionInfo to recoverOne's input (thread metadata resolved from the
// registry; guaranteed present since callers filter on threadRegistry.has).
function toRecoverInput(info: SessionInfo, promptPrefix?: string) {
  return {
    sessionId: info.sessionId,
    thread: threadRegistry.get(info.threadId)!,
    claudeSessionId: info.claudeSessionId,
    lastTmuxName: info.tmuxName,
    promptPrefix,
    description: info.description,
  }
}

/** `already-live`: someone filled the thread before recovery reached it (a resume by hand, or a delivery that revived its specialist), so recovery left it. Not a failure. */
const isFailed = (r: RecoverResult): r is Extract<RecoverResult, { method: 'failed' }> => r.method === 'failed'
const isLive = (r: RecoverResult): r is Extract<RecoverResult, { method: 'already-live' }> => r.method === 'already-live'

async function recoverOne(dead: { sessionId?: string; thread: ThreadMetadata; claudeSessionId?: string; lastTmuxName: string; promptPrefix?: string; description?: string }): Promise<RecoverResult> {
  const { thread, lastTmuxName } = dead
  const displayName = dead.description || thread.description || thread.topic

  // Resolve by the caller's exact sessionId when known (avoids a second, possibly-stale threadId→session map lookup);
  // fall back to getByThread only for callers that don't pass it. Where it works (its worktree) reviveThread decides.
  const deadInfo = (dead.sessionId ? registry.get(dead.sessionId) : undefined)
    ?? registry.get(registry.getByThread(thread.threadId) ?? '')
  const outcome = await reviveThread({
    thread, dead: deadInfo, promptPrefix: dead.promptPrefix ?? RECOVERY_REVERIFY_GUARD,
    backoffKey: targetKeyForThread(thread.threadId), ignoreBackoff: true,
  })
  if (!outcome.ok && outcome.failure.kind === 'worktree' && outcome.failure.refusal === 'gone' && deadInfo) {
    // Nothing left to continue: recovery at each boot stops trying it, and its PR watches go (pollPr skips a dead owner's watches,
    // so they could never unwatch themselves on merge). Only recovery does this: `resume` and `respawn` by hand only refuse.
    deadInfo.suppressAutoRecover = true
    unwatchBySession(deadInfo)
    registry.persist()
  }
  if (!outcome.ok && outcome.failure.kind === 'contested' && deadInfo) {
    // Its thread is now another specialist's: recovery at each boot stops trying it (a `recover` by hand asks again, and is told why).
    deadInfo.suppressAutoRecover = true
    registry.persist()
  }
  // Summary/DM callers already report the reason; post only to the thread here to avoid double-warning.
  if (!outcome.ok && outcome.failure.kind === 'unstopped-pane' && outcome.failure.fresh) await safeSend(recordHome(thread.threadId), `⚠️ ${outcome.failure.reason}`)
  if (!outcome.ok) return { name: lastTmuxName, method: 'failed', reason: outcome.failure.reason, threadUrl: thread.threadUrl, displayName }
  const method = outcome.method === 'respawned' ? 'resurrected' : outcome.method
  return { name: lastTmuxName, method, newName: outcome.result.name, threadUrl: thread.threadUrl, displayName }
}

/**
 * A dead session whose thread the platform no longer has (deleted while it was down): resuming it there would only fail every post,
 * and would leave the thread occupied so no refill came. A declared specialist with a channel starts the way a refill starts it, in a
 * new thread in that channel, and the pointer moves (only while the pointer is still this thread); anything else is not revived, and boot recovery stops trying it
 * (a `recover` by hand asks again). Runs under the lock `recoverLocked` holds.
 */
async function recoverFromGoneThread(info: SessionInfo, own: string | undefined, input: Parameters<typeof recoverOne>[0]): Promise<RecoverResult> {
  const { thread } = input
  const displayName = input.description || thread.description || thread.topic
  const specialist = own ? getSpecialist(own) : undefined
  // The specialist's own pointer decides where it lives, as in `fill`: a record in another thread is superseded, and must not move it.
  if (own && specialist?.channel && specialist.threadId === info.threadId) {
    const outcome = await reviveSpecialist(own, specialist, false, { key: own, ignoreBackoff: true })
    if (outcome.ok) return { name: info.tmuxName, method: 'resurrected', newName: outcome.result.name, threadUrl: outcome.result.url, displayName }
    return { name: info.tmuxName, method: 'failed', reason: outcome.failure.reason, threadUrl: thread.threadUrl, displayName }
  }
  info.suppressAutoRecover = true
  registry.persist()
  return { name: info.tmuxName, method: 'failed', reason: `thread ${info.threadId} is gone`, threadUrl: thread.threadUrl, displayName }
}

// Only while nobody is home, under the lock a delivery's fill takes (a specialist's own session, named for it: the specialist's;
// else the thread's): a resume or a fill may have filled it since the candidates were listed, in this thread or, for a specialist
// whose thread was gone from the platform, in the new one the fill moved it to. A conversation's own session is filled under its
// last thread's lock (this one), and in a new thread when that one was gone: it is home if that conversation's session runs elsewhere
// (by its record's `conversation`; a record from before it was kept, by its name).
function recoverLocked(info: SessionInfo, input: Parameters<typeof recoverOne>[0]): Promise<RecoverResult> {
  const own = getSpecialist(info.tmuxName) ? info.tmuxName : undefined
  const ownOf = conversationOf(info)
  const sameConversation = (i: SessionInfo) => ownOf?.id !== undefined ? isOwnSessionOf(i, ownOf.specialist, ownOf.id) : i.tmuxName === info.tmuxName
  return atHome(info.threadId, own, async threadId => {
    const home = [threadId, own && getSpecialist(own)?.threadId].map(t => t ? registry.get(registry.getByThread(t) ?? '') : undefined).find(h => h && occupied(occupancy(h)))
      ?? (conversationOf(info) ? [...registry.values()].find(i => i !== info && sameConversation(i) && occupied(occupancy(i))) : undefined)
    if (!home) return gateway.isThreadId(threadId) && !(await reviveDeps.threadExists(threadId)) ? recoverFromGoneThread(info, own, input) : recoverOne({ ...input, thread: threadRegistry.get(threadId) ?? input.thread })
    // Home elsewhere: the record is superseded, so no later boot revives it in its old thread (a `recover` by hand asks again).
    if (home.threadId !== info.threadId) { info.suppressAutoRecover = true; registry.persist() }
    return { name: info.tmuxName, method: 'already-live', liveAs: home.tmuxName, threadUrl: threadRegistry.get(home.threadId)?.threadUrl ?? input.thread.threadUrl }
  })
}

export async function handleRecoverIntercept(msg: InboundMessage, targetName?: string): Promise<void> {
  void gateway.react(msg.channelId, msg.id, '🔮').catch(() => {})

  if (recoveryInProgress) {
    await safeSend(msg.channelId, 'Recovery already in progress.', { replyTo: msg.id })
    return
  }

  const idleOnly = targetName === 'idle'
  const single = !!targetName && targetName !== 'all' && !idleOnly
  // A bare `recover` (or `recover all`) leaves those left dead as idle at a boot, and lists them; `recover idle` takes only them, `recover <name>` one.
  const idle = single || idleOnly ? [] : findDeadSessions().filter(i => i.leftIdle)
  const deadSessions = findDeadSessions().filter(i => single || (idleOnly ? !!i.leftIdle : !i.leftIdle))
  if (deadSessions.length === 0) {
    await safeSend(msg.channelId, idle.length ? `No dead sessions to recover.\n${leftIdleNote(idle)}` : 'No dead sessions found.', { replyTo: msg.id })
    return
  }

  let candidates = deadSessions
  if (single) {
    candidates = candidates.filter(d => d.tmuxName === targetName)
    if (candidates.length === 0) {
      await safeSend(msg.channelId, `"${targetName}" not found in dead sessions.`, { replyTo: msg.id })
      return
    }
  }

  recoveryInProgress = true
  const results: Awaited<ReturnType<typeof recoverOne>>[] = []
  let skipped: Array<{ info: SessionInfo; reason: string }> = []
  try {
    // A single explicit `recover <name>` is user-targeted — no dedup. `recover all` (or
    // bare) dedups by work-key so it can't put two sessions on one PR (same guard the
    // auto path uses). dedupForRecovery does git I/O — safe, single-flight is already set.
    let unique: SessionInfo[]
    if (single) {
      unique = candidates
    } else {
      ({ unique, skipped } = await dedupForRecovery(candidates))
    }
    // Most-recently-active first (dedupForRecovery already sorts; sort the single/no-dedup case too).
    unique.sort((a, b) => b.lastActive - a.lastActive)

    const skipNote = skipped.length > 0 ? ` (${skipped.length} deduped)` : ''
    await safeSend(msg.channelId, `Recovering ${unique.length} session(s)${skipNote}...${idle.length ? `\n${leftIdleNote(idle)}` : ''}`, { replyTo: msg.id })

    for (let i = 0; i < unique.length; i += MAX_CONCURRENT) {
      const wave = unique.slice(i, i + MAX_CONCURRENT)
      const wavePromises = wave.map(async (info, j) => {
        if (j > 0) await new Promise(r => setTimeout(r, STAGGER_MS * j))
        try {
          const r = await recoverLocked(info, toRecoverInput(info))
          if (r.method !== 'failed' && r.method !== 'already-live') {
            const e = emojiOfName(r.newName)
            void safeSend(recordHome(info.threadId), `${e} \`${r.newName}\` recovered (${r.method})`)
          }
          return r
        } catch (err) {
          return { name: info.tmuxName, method: 'failed' as const, reason: String(err) }
        }
      })
      const settled = await Promise.allSettled(wavePromises)
      for (const s of settled) {
        if (s.status === 'fulfilled') results.push(s.value)
      }
    }
  } finally {
    recoveryInProgress = false
    drainPendingHostQueue()
  }

  const resumed = results.filter(r => r.method === 'resumed')
  const forked = results.filter(r => r.method === 'forked')
  const resurrected = results.filter(r => r.method === 'resurrected')
  const failed = results.filter(isFailed)
  const live = results.filter(isLive)

  const fmtName = (r: { name: string; threadUrl?: string }) =>
    r.threadUrl ? `[\`${r.name}\`](${r.threadUrl})` : `\`${r.name}\``

  const lines = [`**Recovery complete** — ${results.length} session(s)`]
  if (resumed.length > 0) lines.push(`• ${resumed.length} resumed (full context): ${resumed.map(fmtName).join(', ')}`)
  if (forked.length > 0) lines.push(`• ${forked.length} forked (transcript preserved): ${forked.map(fmtName).join(', ')}`)
  if (resurrected.length > 0) lines.push(`• ${resurrected.length} resurrected (thread re-read): ${resurrected.map(fmtName).join(', ')}`)
  if (live.length > 0) lines.push(`• ${live.length} already live (filled before recovery reached them): ${live.map(r => `${fmtName(r)} (as \`${r.liveAs}\`)`).join(', ')}`)
  if (failed.length > 0) lines.push(`• ${failed.length} failed: ${failed.map(r => `${fmtName(r)} (${r.reason})`).join(', ')}`)
  if (skipped.length > 0) lines.push(`• ${skipped.length} skipped (duplicate work): ${skipped.map(s => `\`${s.info.tmuxName}\` — ${s.reason}`).join(', ')}`)

  await safeSend(msg.channelId, lines.join('\n'), { replyTo: msg.id })
}

// ---------------------------------------------------------------------------
// Auto-recovery — revive dead worker sessions on daemon boot (post-reboot)
// ---------------------------------------------------------------------------

async function postAutoRecoverySummary(
  results: Awaited<ReturnType<typeof recoverOne>>[],
  gapMs?: number,
  leftIdle: LeftIdle[] = [],
): Promise<void> {
  // Listed once, and only once the operator has the list; unsent, the next boot lists them.
  if (await notifyOperator(formatAutoRecoverySummary(results, gapMs, leftIdle))) markListed(leftIdle)
}

/**
 * A dead record boot recovery takes up (deadAt: loadPersisted stamps every tmux-gone non-guest session at boot): a plain worker the
 * generic cascade may act on (any engine but Codex, whose runtime reconnects its live records), not ephemeral, not set aside (`suppressAutoRecover`, or left
 * dead as idle and listed), in a known thread. The daemon's outage report reads it too, to know whether recovery will carry the gap.
 */
export const bootRecoveryCandidate = (info: SessionInfo): boolean =>
  !!info.deadAt
  && isPlainWorker(info) && !info.suppressAutoRecover && !info.leftIdle && !info.ephemeral
  && info.adapter.recoveryPlan(info).generic && threadRegistry.has(info.threadId)

/** Hosts handled by the initial boot recovery pass, so `setHostRecoveryHandler` does not re-run them. */
const handledHostsAtBoot = new Set<HostName>()
/** Host-scoped recoveries waiting for the active pass to end, each a call that lets one go on. */
const pendingHostQueue: Array<() => void> = []
export const bootHandledHosts = (): ReadonlySet<HostName> => handledHostsAtBoot

// Opt-in via HYDRA_AUTO_RECOVER=1. Runs once at daemon startup; `stoppedAt` is the prior heartbeat (idle is counted to then).
export async function autoRecoverAfterBoot(gapMs?: number, only?: ReadonlySet<string>, stoppedAt = nowMs()): Promise<void> {
  if (!only) handledHostsAtBoot.clear()
  return runAutoRecover({ gapMs, only, stoppedAt }).finally(drainPendingHostQueue)
}

/**
 * Host-scoped boot recovery invoked when a remote host connects and answers after boot; waits its turn if a pass is active. False: the host was not
 * answering when its turn came (it can drop while it waits), so nothing was looked at and the next connect must ask again.
 */
export async function autoRecoverHost(host: HostName, gapMs?: number, stoppedAt = nowMs()): Promise<boolean> {
  while (recoveryInProgress) {
    process.stderr.write(`daemon: auto-recover: queued host ${host} behind active recovery pass\n`)
    await new Promise<void>(go => pendingHostQueue.push(go))
  }
  try {
    if (!hostReadable(hosts.of({ host }))) return false
    await runAutoRecover({ gapMs, stoppedAt, host })
    return true
  } finally { drainPendingHostQueue() }
}

const drainPendingHostQueue = (): void => { pendingHostQueue.shift()?.() }

async function runAutoRecover(opts: { gapMs?: number; only?: ReadonlySet<string>; stoppedAt: number; host?: HostName }): Promise<void> {
  const { gapMs, only, stoppedAt, host } = opts
  if ((process.env.HYDRA_AUTO_RECOVER || '') !== '1') return
  if (recoveryInProgress) {
    if (only) process.stderr.write('daemon: auto-recover: deferred pass skipped, a recovery is in progress; its records wait for `recover` or the next boot\n')
    return
  }
  const allCandidates = [...registry.values()].filter(info => bootRecoveryCandidate(info) && (!only || only.has(info.sessionId)) && (!host || hosts.nameOf(info) === host))
  let candidates = allCandidates
  if (!process.env.SPAWN_CWD && (host === undefined || host === hosts.localName)) {
    const remote = allCandidates.filter(info => hosts.nameOf(info) !== hosts.localName)
    if (remote.length === 0) {
      process.stderr.write('daemon: auto-recover: SPAWN_CWD unset — skipping to avoid destroying dead records on a broken boot\n')
      await notifyOperator('⚠️ **Auto-recovery skipped** — `SPAWN_CWD` is unset, so the daemon booted without a sessions working dir. Dead worker sessions were left untouched (not lost). Set `SPAWN_CWD` and restart to recover them.')
      return
    }
    if (remote.length < allCandidates.length) {
      process.stderr.write('daemon: auto-recover: SPAWN_CWD unset — skipping local dead records; continuing remote candidates\n')
      await notifyOperator('⚠️ **Auto-recovery skipped local sessions** — `SPAWN_CWD` is unset, so local dead worker sessions were left untouched (not lost). Set `SPAWN_CWD` and restart to recover them.')
    }
    candidates = remote
  }
  const state = new Map(candidates.map(info => [info, hosts.of(info).view().liveness(info.tmuxName)]))
  if (host === undefined && !only) {
    for (const [info, s] of state) if (hosts.nameOf(info) !== hosts.localName && s !== 'unreachable') handledHostsAtBoot.add(hosts.nameOf(info))
  }
  const deferred = host ? [] : candidates.filter(info => state.get(info) === 'unreachable' && hosts.nameOf(info) === hosts.localName)
  const { revive: due, leftIdle } = splitIdle(candidates.filter(info => state.get(info) === 'dead'), stoppedAt, info => !!specialistForThread(info.threadId), info => threadRegistry.get(info.threadId)?.threadUrl)
  seedHeard(due)
  try {
    await revive(due, gapMs, leftIdle)
  } finally {
    if (deferred.length > 0 && only) {
      process.stderr.write(`daemon: auto-recover: tmux still not responding; ${deferred.length} dead record(s) left dead; \`recover\` or the next boot retries them\n`)
    } else if (deferred.length > 0) {
      process.stderr.write(`daemon: auto-recover: tmux not responding; ${deferred.length} dead record(s) deferred to one more pass in ${TMUX_HOLD_MS / 1000}s\n`)
      const ids = new Set(deferred.map(info => info.sessionId))
      currentRecoveryDeps().later(() => autoRecoverAfterBoot(gapMs, ids, stoppedAt).catch(err => {
        process.stderr.write(`daemon: auto-recovery failed: ${err instanceof Error ? err.message : err}\n`)
      }), TMUX_HOLD_MS)
    }
  }
}

/**
 * The dead records boot recovery is about to revive, by name, each until its revive settles. Slack connects beside recovery,
 * so a new conversation can ask for a place first: a per-conversation specialist counts these against its `max_sessions`
 * (app/targets.ts), as it counts the sessions it has decided to start.
 */
const toRevive = new Map<string, SessionInfo>()
export const aboutToRevive = (): ReadonlyMap<string, SessionInfo> => toRevive

async function revive(deadInfos: SessionInfo[], gapMs: number | undefined, leftIdle: LeftIdle[] = []): Promise<void> {
  if (deadInfos.length === 0 && leftIdle.length === 0) return
  const gapLabel = gapMs ? ` (${formatRecoveryGap(gapMs)} gap)` : ''
  const promptPrefix = `You were recovered automatically after a system restart${gapLabel}. ${RECOVERY_REVERIFY_GUARD}`
  recoveryInProgress = true
  for (const info of deadInfos) toRevive.set(info.tmuxName, info)
  const results: Awaited<ReturnType<typeof recoverOne>>[] = []
  try {
    process.stderr.write(`daemon: auto-recover: ${deadInfos.length} dead session(s) to revive${leftIdle.length ? `; ${leftIdle.length} left dead, idle over a day` : ''}\n`)

    for (let i = 0; i < deadInfos.length; i += MAX_CONCURRENT) {
      const wave = deadInfos.slice(i, i + MAX_CONCURRENT)
      const settled = await Promise.allSettled(wave.map(async (info, j) => {
        if (j > 0) await new Promise(r => setTimeout(r, STAGGER_MS * j))
        try {
          return await recoverLocked(info, toRecoverInput(info, promptPrefix))
        } finally {
          toRevive.delete(info.tmuxName)
        }
      }))
      for (const s of settled) {
        if (s.status === 'fulfilled') results.push(s.value)
        else results.push({ name: '(unknown)', method: 'failed', reason: String(s.reason) })
      }
    }
    await postAutoRecoverySummary(results, gapMs, leftIdle)
  } finally {
    recoveryInProgress = false
    toRevive.clear()
  }
}
