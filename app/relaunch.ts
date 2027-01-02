// A relaunch: a session ended and started again in its thread by resume (else fork, else fresh), so the new launch loads its engine's
// tools and sign-in afresh while the conversation, worktree and thread stay. Three ask for it:
// - the sign-in move (login-fallback.ts) and `hydra relaunch <name>`: said in the thread and to the parent, at once or at the next quiet moment;
// - a boot whose tool definitions changed, for an engine whose sessions keep the tools they loaded (EngineAdapter.toolsFixedAtLaunch): it only
//   marks its live sessions due. A due session is relaunched silently once it has finished a turn since then and been quiet a while
//   (relaunchWaiting, after each probe pass): a session nobody uses is never touched, and no message changes session on its way.

import { createHash } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from '../infra/config.js'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import { safeSend } from '../infra/util.js'
import { ownerHoldsOf, registry, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { getSpecialist, targetKeyForThread, withTargetLock } from '../sessions/specialists.js'
import { awaitingReply, busyFrom, idleTtlMs } from '../sessions/idle-limit.js'
import { sessionLiveAsync } from '../sessions/session-activity.js'
import { occupancy } from '../sessions/session-reachability.js'
import { occupied } from '../sessions/occupancy.js'
import { isProtocolParticipant } from '../sessions/protocol-registry.js'
import { refreshSessionVisual } from '../sessions/anchor-state.js'
import { transport } from '../sessions/bridge-transport.js'
import { holdThread, type HoldOutcome } from '../sessions/relaunch-hold.js'
import { UNIVERSAL_TOOLS } from '../shared/tool-definitions.js'
import { nowMs } from '../shared/clock.js'
import type { LiveState } from '../engines/engine-adapter.js'
import { reviveThread, warnUnstoppedPane, wasTornDown } from './revive-thread.js'
import { movePendingReplies, restorePendingReplies, sessionsWithPendingReplies, takePendingReplies } from './reply-guard.js'
import { killsInProgress } from './lifecycle/kill.js'
import { deliveryBlocked } from './restricted.js'
import { notifyParentOfEnd } from './parent-notice.js'
import type { SessionRef } from './login-outage.js'

/**
 * Tagged failure union for a relaunch attempt (replacing overlapping optional flags).
 * - `busy`: still running and cannot relaunch right now; retry later.
 * - `not-started`: refused or failed before tearing down the session; do not retry as busy.
 * - `torn-down`: old session was torn down and no new session started; `dropped` notifications were discarded.
 * - `unconnected`: old session was torn down and a new launch started, but its bridge has not connected; `waiting` notifications remain queued.
 */
export type RelaunchFailure =
  | { kind: 'busy'; reason: string }
  | { kind: 'not-started'; reason: string }
  | { kind: 'torn-down'; reason: string; dropped: number }
  | { kind: 'unconnected'; reason: string; waiting: number }

/** What a relaunch did: which tier ran and the session it started, or a tagged `RelaunchFailure`. */
export type Relaunched =
  | { ok: true; method: 'resumed' | 'forked' | 'respawned'; sessionId: string; tmuxName: string }
  | ({ ok: false } & RelaunchFailure)

/**
 * When a relaunch may run. `now`: whatever the session is doing. `quiet`: not in a turn, blocked on a person, running background work, or
 * owing a reply. `tools`: as toolsRelaunchWait says, asked again right before the kill; and silent.
 */
export type RelaunchWhen = 'now' | 'quiet' | 'tools'

/** Whether the session is not quiet enough for `now` or `quiet`. */
async function busyFor(when: Exclude<RelaunchWhen, 'tools'>, info: SessionInfo): Promise<boolean> {
  if (when === 'now') return false
  return awaitingReply(info) || busyFrom(await sessionLiveAsync(info))
}

/** Why a session being killed is not relaunched: the relaunch would start again what the kill ends. */
const BEING_KILLED = 'it is being killed'

/**
 * Relaunch `p` in its thread. Under the lock a delivery's fill takes, so a message arriving between the kill and the new start cannot fill a
 * second session. The new launch keeps the phase budget's time left and a quiet-ending session's idle limit. For the tools only (a Claude
 * session, whose queue drains through its bridge): right before the kill, what comes for the session is queued (transport.retire) and the
 * replies it owes are taken; once the new launch runs, that queue, later deliveries picked for the old id and those replies go to the new one.
 * If none starts, or anything throws on the way, the queue is dropped and counted (`dropped`) and the relaunch returns `kind: 'torn-down'`.
 * If the new launch has not connected, queued notifications remain waiting (`kind: 'unconnected'`, `waiting`).
 */
export async function relaunchInThread(p: SessionRef, reason: string, when: RelaunchWhen): Promise<Relaunched> {
  // The lock a delivery's fill takes (recovery.ts recoverLocked): a specialist's own session's is the specialist's, else the thread's.
  const key = getSpecialist(p.tmuxName) ? p.tmuxName : targetKeyForThread(p.threadId)
  return withTargetLock(key, async () => {
    const info = registry.get(p.sessionId)
    const thread = threadRegistry.get(p.threadId)
    // Ended or moved while it waited for the lock: nothing of it to relaunch here.
    if (!info || !thread || registry.getByThread(p.threadId) !== p.sessionId) return { ok: false, kind: 'not-started', reason: 'the session was no longer in its thread' }
    if (killsInProgress.has(p.sessionId)) return { ok: false, kind: 'not-started', reason: BEING_KILLED }
    const notNow = when === 'tools' ? await toolsWait(info) : await busyFor(when, info) ? 'busy' : undefined
    if (notNow) return { ok: false, kind: 'busy', reason: notNow }
    // For the tools, asked again once the worktree is settled (git can take a while), right before the kill.
    let lastWord: string | undefined
    let killing = false
    // For the tools, from the kill on: what it owed (the kill clears it), and whether its deliveries are being queued for the new launch.
    let owed: ReturnType<typeof takePendingReplies> = []
    let retired = false
    const budgetLeft = info.budgetDeadline !== undefined ? info.budgetDeadline - nowMs() : 0
    try {
      const out = await reviveThread({
        // Hydra ends it on purpose, to start it again: its parent hears "killed by hydra", not a crash (for the tools, nothing).
        thread, orphan: { info, reason, ended: 'killed by hydra' },
        // Not a person asking, but not a crash loop either: each relaunch is asked for once.
        backoffKey: key, ignoreBackoff: true,
        ...(when === 'tools' && { silent: true as const }),
        beforeTearDown: async () => {
          if (when === 'tools' && (lastWord = await toolsWait(info))) return lastWord
          if ((killing = killsInProgress.has(info.sessionId))) return BEING_KILLED
          if (when === 'tools') { transport.retire(info.sessionId); retired = true; owed = takePendingReplies(info.sessionId) }
          return undefined
        },
        ...(budgetLeft > 0 && { phaseBudgetMs: budgetLeft }),
        // An ephemeral session stays one, on its own idle limit or the default.
        ...(info.ephemeral && { idleMs: idleTtlMs(info) }),
      })
      if (!out.ok && killing) return { ok: false, kind: 'not-started', reason: BEING_KILLED }
      if (!out.ok && lastWord) return { ok: false, kind: 'busy', reason: lastWord }
      if (!out.ok) {
        const tornDown = wasTornDown(out.failure)
        if (when !== 'tools' && out.failure.kind === 'unstopped-pane') {
          await warnUnstoppedPane(p.threadId, out.failure)
            .catch(err => process.stderr.write(`daemon: relaunch: failed to warn unstopped pane for ${p.tmuxName}: ${err}\n`))
        }
        if (!retired) {
          return tornDown
            ? { ok: false, kind: 'torn-down', reason: out.failure.reason, dropped: 0 }
            : { ok: false, kind: 'not-started', reason: out.failure.reason }
        }
        // Refused before the kill: it runs on, with its queue and what it owed. Torn down and not started: what waited for it goes nowhere.
        if (!tornDown) { retired = false; transport.moveQueue(p.sessionId, p.sessionId); restorePendingReplies(owed, p.sessionId); return { ok: false, kind: 'not-started', reason: out.failure.reason } }
        return dropAll(out.failure.reason)
      }
      if (retired) {
        transport.moveQueue(p.sessionId, out.result.sessionId)
        restorePendingReplies(owed, out.result.sessionId)
        movePendingReplies(p.sessionId, out.result.sessionId)
        retired = false
      }
      // Best-effort post-launch bookkeeping: a persist error must not misreport a live relaunch as failed/not-started,
      // and a saveServed error must not skip marking holdsUntold on a resumed session with active holds.
      if (due.delete(p.sessionId)) {
        try { saveServed(toolsHash()) } catch (err) {
          process.stderr.write(`daemon: relaunch: saveServed failed for ${out.result.name}: ${err}\n`)
        }
      }
      // Only a silent resume skips buildInitialPrompt; a fork or respawn fallback already included active holds in its start prompt.
      if (when === 'tools' && out.method === 'resumed') {
        const next = registry.get(out.result.sessionId)
        if (next && ownerHoldsOf(next)?.length) {
          next.holdsUntold = true
          try { registry.persist() } catch (err) {
            process.stderr.write(`daemon: relaunch: registry.persist failed for ${out.result.name}: ${err}\n`)
          }
        }
      }
      // Silent, nobody would hear of a launch that never connected: for the tools, that is a failure (what was queued waits for it to connect).
      if (when === 'tools' && out.result.bridge) {
        const waiting = transport.messageQueues.get(out.result.sessionId)?.filter(m => m.type === 'notification').length ?? 0
        return { ok: false, kind: 'unconnected', reason: 'its new launch has not connected to hydra', waiting }
      }
      return { ok: true, method: out.method, sessionId: out.result.sessionId, tmuxName: out.result.name }
    } catch (err) {
      // Between the queueing and the move, a throw would leave the session deaf: its queue is dropped, counted, and the relaunch has failed.
      if (!retired) throw err
      return dropAll(err instanceof Error ? err.message : String(err))
    }

    function dropAll(why: string): Relaunched {
      const dropped = transport.moveQueue(p.sessionId, undefined).filter(m => m.type === 'notification').length
      return { ok: false, kind: 'torn-down', reason: why, dropped }
    }
  })
}

/** The relaunches asked for and not yet done (sign-in, `hydra relaunch`), by session id: each waits for its session's quiet moment (relaunchWaiting). */
const waiting = new Map<string, { ref: SessionRef; reason: string }>()
const refOf = (info: SessionInfo): SessionRef => ({ tmuxName: info.tmuxName, sessionId: info.sessionId, threadId: info.threadId })

/** Ask a relaunch of `info` at its next quiet moment. */
export function askRelaunch(info: SessionInfo, reason: string): void { waiting.set(info.sessionId, { ref: refOf(info), reason }) }
/** Whether a relaunch of the session waits. */
export const relaunchWaits = (sessionId: string): boolean => waiting.has(sessionId)

let draining = false
/**
 * Relaunches each asked session that is quiet now, and each session due for the tools that toolsRelaunchWait lets go; one that is not waits
 * for a later call. One that ended or that the relaunch refuses for good is dropped, with a line in the log. daemon.ts calls this after each
 * probe pass.
 */
export async function relaunchWaiting(): Promise<void> {
  if (draining || (!waiting.size && !due.size)) return
  draining = true
  try {
    for (const [id, w] of [...waiting]) {
      const r = await relaunchInThread(w.ref, w.reason, 'quiet').catch((err): Relaunched => ({ ok: false, kind: 'not-started', reason: err instanceof Error ? err.message : String(err) }))
      if (!r.ok && r.kind === 'busy') continue
      waiting.delete(id)
      process.stderr.write(r.ok ? `daemon: relaunch: ${w.ref.tmuxName} relaunched as ${r.tmuxName} (${r.method})\n` : `daemon: relaunch: ${w.ref.tmuxName} not relaunched: ${r.reason}\n`)
    }
    for (const id of [...due.keys()]) {
      const info = registry.get(id)
      if (!info) { due.delete(id); saveServed(toolsHash()); continue }
      if (!(await toolsWait(info))) await relaunchForTools(info)
    }
  } finally { draining = false }
}

// ---------------------------------------------------------------------------
// A tools change: due, and relaunched after a turn
// ---------------------------------------------------------------------------

/** The sessions a tools change left due a relaunch, by session id, with when each was marked (epoch ms). */
const due = new Map<string, number>()
/** Where the tool definitions' hash of the last boot is kept, with the sessions still due (`relaunch`), so a restart keeps the marks. */
const TOOLS_FILE = () => join(STATE_DIR, 'tools-served.json')
export type ToolsServed = { hash: string; relaunch: string[] }
/** The hash of the tool definitions this build serves: what a session loads at launch. */
export const toolsHash = (): string => createHash('sha256').update(JSON.stringify(UNIVERSAL_TOOLS)).digest('hex')
const saveServed = (hash: string): void => atomicWriteFileSync(TOOLS_FILE(), `${JSON.stringify({ hash, relaunch: [...due.keys()].filter(id => registry.get(id)) } satisfies ToolsServed)}\n`)
/** Whether a tools change left the session due a relaunch. */
export const relaunchDue = (sessionId: string): boolean => due.has(sessionId)

/** Why a session is relaunched for the tools: the daemon log says it, and nothing else does. */
export const TOOLS_CHANGED = "hydra's tools changed since it launched"
/** How long a due session is idle, after a turn since it was marked, before it is relaunched. */
export const TOOLS_QUIET_MS = 3 * 60_000
/** How long past a wakeup's time it still counts as pending: most fire within a second, a few minutes late. */
export const WAKEUP_GRACE_MS = 2 * 60_000
/** The longest a relaunch for the tools holds its thread: past it, the messages that wait, and those that come while it runs on, are refused. */
export const RELAUNCH_LIMIT_MS = 3 * 60_000
let limitMs = RELAUNCH_LIMIT_MS
/** Tests shorten the limit; undefined puts it back. */
export function _setRelaunchLimitForTesting(ms: number | undefined): void { limitMs = ms ?? RELAUNCH_LIMIT_MS }

/**
 * At boot: when the tool definitions served differ from the last boot's, every live session whose engine keeps the tools it loaded
 * (toolsFixedAtLaunch) is marked due; nothing is relaunched now. The marks are stored beside the hash, so a restart keeps them (marked again
 * at that boot: each waits for a turn after it). A boot with no stored hash (the first of a build that keeps it) cannot tell what its
 * sessions loaded, so it marks them all.
 */
export function markToolsDue(sessions: readonly SessionInfo[], hash: string = toolsHash(), now = nowMs()): string[] {
  let last: ToolsServed | undefined
  try { last = existsSync(TOOLS_FILE()) ? JSON.parse(readFileSync(TOOLS_FILE(), 'utf8')) as ToolsServed : undefined } catch { last = undefined }
  const live = sessions.filter(s => occupied(occupancy(s)))
  const ids = new Set(toolsRelaunchDue(last, hash, live.map(s => ({ sessionId: s.sessionId, fixed: s.adapter.toolsFixedAtLaunch === true }))))
  const marked = live.filter(s => ids.has(s.sessionId))
  for (const s of marked) due.set(s.sessionId, now)
  saveServed(hash)
  return marked.map(s => s.tmuxName)
}

/**
 * Which live sessions a boot marks due, of those whose engine keeps the tools it loaded: with another hash, or none stored (a boot that
 * cannot tell what they loaded), every one; with the same hash, those still due when the daemon last stopped.
 */
export function toolsRelaunchDue(last: ToolsServed | undefined, hash: string, live: readonly { sessionId: string; fixed: boolean }[]): string[] {
  const fixed = live.filter(s => s.fixed)
  return (!last || last.hash !== hash ? fixed : fixed.filter(s => last.relaunch.includes(s.sessionId))).map(s => s.sessionId)
}

/** What toolsRelaunchWait decides on, as toolsFacts reads it. */
export type ToolsFacts = {
  now: number
  markedAt: number
  /** The engine's own signal, and since when it holds (epoch ms; undefined when the engine cannot say). */
  live: LiveState | null
  liveSince?: number
  /** Working, blocked, or running background work (sessionLiveAsync). */
  busy: boolean
  /** A message it has not answered, or a reply the reply guard waits for. */
  owes: boolean
  participant: boolean
  /** Messages queued for it and not yet written. */
  queued: number
  handoff: boolean
  /** Its phase budget's deadline (epoch ms), if it has one. */
  budgetDeadline?: number
  /** The delivery gate would refuse a message to it (its policy drifted, or its start is not checked). */
  refused: boolean
  /** Its pending self-scheduled wakeup (EngineAdapter.pendingWakeup); 'none' when its engine has none. */
  wakeup: number | 'none' | 'unknown'
}

/**
 * Why a due session is not relaunched for the tools now, or undefined: relaunch it. It waits for a turn finished since it was marked (its
 * engine says idle since after the mark) and TOOLS_QUIET_MS idle after it; and while it holds something a relaunch would lose or cut short:
 * work in flight, a reply owed, a protocol run, queued messages, a handoff, a phase budget that is up or ends within RELAUNCH_LIMIT_MS,
 * a policy the delivery gate refuses, or a pending wakeup (a relaunch loses it; crons it keeps). One that cannot be read waits.
 */
export function toolsRelaunchWait(f: ToolsFacts): string | undefined {
  if (f.live !== 'idle' || f.liveSince === undefined || f.liveSince <= f.markedAt) return 'no turn finished since it was marked'
  if (f.now - f.liveSince < TOOLS_QUIET_MS) return 'idle for less than the quiet time'
  if (f.busy) return 'working, blocked or running background work'
  if (f.owes) return 'owes a reply'
  if (f.participant) return 'in a protocol run'
  if (f.queued > 0) return 'messages are queued for it'
  if (f.handoff) return 'a handoff is in progress'
  if (f.budgetDeadline !== undefined && f.budgetDeadline - f.now < RELAUNCH_LIMIT_MS) return 'its phase budget is up or nearly'
  if (f.refused) return 'the delivery gate would refuse a message to it'
  if (f.wakeup === 'unknown') return 'whether it has a pending wakeup cannot be read'
  if (f.wakeup !== 'none' && f.wakeup + WAKEUP_GRACE_MS > f.now) return 'a wakeup it scheduled is pending'
  return undefined
}

/** The facts toolsRelaunchWait decides on that cost little to read (no live probe, no transcript): `busy` false and no wakeup, for now. */
function cheapFacts(info: SessionInfo, markedAt: number): ToolsFacts {
  const turn = (() => { try { return info.adapter.turn(info, 0) } catch { return undefined } })()
  return {
    now: nowMs(), markedAt, live: turn?.live ?? null, liveSince: turn?.liveSince, busy: false,
    owes: awaitingReply(info) || sessionsWithPendingReplies().has(info.tmuxName),
    participant: isProtocolParticipant(info.sessionId),
    queued: transport.messageQueues.get(info.sessionId)?.length ?? 0,
    handoff: info.handoffArtifact !== undefined,
    budgetDeadline: info.budgetDeadline,
    refused: deliveryBlocked(info),
    wakeup: 'none',
  }
}

/**
 * Why the session is not relaunched for the tools now (toolsRelaunchWait), or undefined; one not due is not. The cheap facts first: the live
 * probe and the transcript are read only for a session they let through (a pass over every due session reads few transcripts).
 */
async function toolsWait(info: SessionInfo): Promise<string | undefined> {
  const markedAt = due.get(info.sessionId)
  if (markedAt === undefined) return 'not due'
  const cheap = cheapFacts(info, markedAt)
  return toolsRelaunchWait(cheap) ?? toolsRelaunchWait({
    ...cheap, busy: busyFrom(await sessionLiveAsync(info)), wakeup: info.adapter.pendingWakeup?.(info) ?? 'none', now: nowMs(),
  })
}

/**
 * Relaunch a due session for the tools, silently, holding its thread meanwhile (sessions/relaunch-hold.ts): a message to it waits and is
 * routed again once the relaunch settles, so it lands on the new launch. Past RELAUNCH_LIMIT_MS the messages that wait, and those that come
 * while it runs on, are refused with why. The new launch is told its new id on the next message delivered to it (SessionInfo.idUntold).
 */
async function relaunchForTools(info: SessionInfo): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<HoldOutcome>(resolve => {
    timer = setTimeout(() => resolve(`${info.tmuxName} is being relaunched to load hydra's new tools, and that took longer than ${Math.round(limitMs / 60_000)} minutes. ${NOT_DELIVERED}`), limitMs)
  })
  const run = relaunchInThread(refOf(info), TOOLS_CHANGED, 'tools')
    .catch((err): Relaunched => ({ ok: false, kind: 'not-started', reason: err instanceof Error ? err.message : String(err) }))
  const settled = Promise.race([run.then(r => heldOutcome(info, r)), late])
  holdThread(info, settled, run.finally(() => clearTimeout(timer)))
  await settled
  // Past the limit, the relaunch still ends one way or the other, and is reported then; the probe pass is not held for it.
  void run.then(r => reportTools(info, r))
}

/** What a message refused by a relaunch's hold is told: it went nowhere. */
const NOT_DELIVERED = 'This message was not delivered: send it again'
/** What a message held during the relaunch does: routed again (the session it named runs, the same one or relaunched), or refused with why. */
function heldOutcome(info: SessionInfo, r: Relaunched): HoldOutcome {
  if (r.ok) return undefined
  switch (r.kind) {
    case 'busy':
    case 'not-started':
      return undefined
    case 'unconnected':
      return `${info.tmuxName} was relaunched to load hydra's new tools, but its new launch has not connected to hydra. ${NOT_DELIVERED} once it is back`
    case 'torn-down':
      return `${info.tmuxName} was stopped to load hydra's new tools and did not start again: ${r.reason}. ${NOT_DELIVERED} once it is back`
    default: {
      const _exhaustive: never = r
      return _exhaustive
    }
  }
}

/** The one log line of a relaunch for the tools; and, when it ended the session and could not start it again, a line in its thread and to its parent. */
function reportTools(info: SessionInfo, r: Relaunched): void {
  if (r.ok) {
    const next = registry.get(r.sessionId)
    if (next) { next.idUntold = true; registry.persist() }
    process.stderr.write(`daemon: relaunch: ${info.tmuxName} relaunched as ${r.tmuxName} (${r.method}): ${TOOLS_CHANGED}\n`)
    return
  }
  if (r.kind === 'busy') return
  if (due.delete(info.sessionId)) saveServed(toolsHash())
  process.stderr.write(`daemon: relaunch: ${info.tmuxName} not relaunched: ${r.reason}\n`)
  switch (r.kind) {
    case 'not-started':
      return
    case 'unconnected': {
      const n = r.waiting
      const waitingNote = n ? ` ${n} message${n === 1 ? '' : 's'} sent to it meanwhile ${n === 1 ? 'was' : 'were'} not delivered yet: they will be if it connects.` : ''
      // Started, not connected: a `resume` now would only answer "still starting up".
      void safeSend(info.threadId, `⚠️ **${info.tmuxName}** was relaunched to load hydra's new tools, but its new launch has not connected to hydra.${waitingNote} If it has not connected in a few minutes, say \`resume\` here.`)
      notifyParentOfEnd(info, 'killed by hydra', "relaunched to load hydra's new tools, but its new launch has not connected to hydra")
      return
    }
    case 'torn-down': {
      const n = r.dropped
      const lost = n ? ` ${n} message${n === 1 ? '' : 's'} sent to it meanwhile ${n === 1 ? 'was' : 'were'} not delivered.` : ''
      void safeSend(info.threadId, `⚠️ **${info.tmuxName}** was stopped to load hydra's new tools and did not start again: ${r.reason}.${lost} Say \`resume\` here to bring it back.`)
      refreshSessionVisual(info.threadId, { state: 'crashed' })
      notifyParentOfEnd(info, 'killed by hydra', `stopped to load hydra's new tools and did not start again: ${r.reason}`)
      return
    }
    default: {
      const _exhaustive: never = r
      return _exhaustive
    }
  }
}
