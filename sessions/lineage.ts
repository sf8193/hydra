// A thread's lineage: who spawned the session in it. A thread outlives its session, and what a session could do to its child's thread
// while the child lived (destroy it) its spawner keeps after the child ends. Two acts read it: destroying an ended thread
// (destroy.ts endedDestroyRefusal) and spawning a new session into one (doSpawnSession).

import { authorityId, isParentOf, registry, threadRegistry, type SessionInfo } from './registry.js'
import { continueSession, isProtocolParticipant } from './protocol-registry.js'
import { isRestrictedSession, isWriteConfinedSession } from './tool-surface.js'

/**
 * Whether `callerSessionId` owns the lineage of `threadId`: it owns the thread of the session that spawned the thread's last session (the
 * spawner, or its handoff successor, which a handoff makes the owner). Owner, not merely in that thread: a protocol guest (the review
 * Critic) must not inherit the owner's authority, and a protocol participant is refused as the live destroy refuses it. A caller with no
 * id, or a thread with no recorded spawner, owns nothing.
 */
export function ownsLineage(callerSessionId: string | null | undefined, threadId: string): boolean {
  if (!callerSessionId) return false
  const spawner = threadRegistry.get(threadId)?.sessionHistory.at(-1)?.spawnerThreadId
  return !!spawner && registry.getByThread(spawner) === callerSessionId && !isProtocolParticipant(callerSessionId)
}

/** What `askedBy` is when a session asked but could not show which (a CLI caller in a session's environment with no valid token). It owns nothing. */
export const UNVERIFIED_SESSION = null

/**
 * Why a session may not spawn into `threadId`, or undefined if it may. A thread hydra had a session in, and no live session is in now (its
 * session ended), belongs to that session's lineage: only its owner (ownsLineage) may start a new session there. Main, the operator and
 * hydra's own starts (resume, respawn, revive, handoff) never ask. A thread hydra never had a session in is not refused here, nor one a
 * live session is in (doSpawnSession refuses that for everyone).
 * `askedBy` is the session that asked, or UNVERIFIED_SESSION.
 */
export function spawnIntoRefusal(askedBy: string | null, threadId: string, live: boolean): string | undefined {
  const thread = threadRegistry.get(threadId)
  if (live || !thread?.sessionHistory.length) return undefined
  if (ownsLineage(askedBy, threadId)) return undefined
  const last = thread.sessionHistory.at(-1)!.tmuxName
  const who = askedBy === UNVERIFIED_SESSION
    ? ' This caller runs in a hydra session but showed no valid session token, so it is treated as a session that spawned nothing.'
    : ''
  return `cannot spawn into thread ${threadId} — its session (${last}) has ended, and only the session that spawned it (or its handoff successor), the operator or main may start a new one there.${who} Nothing was started; spawn into a channel to get a new thread.`
}

/** Every session's parent by authority, ended ones (as their history entry closed) and live ones. */
export function parentsOf(): Map<string, string | null> {
  const parentOf = new Map<string, string | null>()
  for (const t of threadRegistry.values()) for (const h of t.sessionHistory) if (h.endedAt !== undefined) parentOf.set(h.sessionId, h.parentId ?? null)
  for (const s of registry.values()) parentOf.set(s.sessionId, authorityId(s))
  return parentOf
}

/** Whether `sessionId` in `threadId` is a root session (not a guest, child, or spawner-created thread); unknown records return false. */
export function isRootSession(sessionId: string, threadId: string): boolean {
  const live = registry.get(sessionId)
  const hist = threadRegistry.get(live?.threadId ?? threadId)?.sessionHistory.findLast(h => h.sessionId === sessionId)
  if (live) return live.sessionType !== 'thread_guest' && !authorityId(live) && !hist?.spawnerThreadId
  return !!hist && !hist.parentId && !hist.spawnerThreadId
}

/** Whether `caller` may act across threads: a live thread owner that is not a protocol participant, restricted, or write-confined. */
export const canCrossThread = (caller: SessionInfo): boolean =>
  caller.sessionType === 'thread_owner'
  && !isProtocolParticipant(caller.sessionId)
  && !isRestrictedSession(caller.sessionId)
  && !isWriteConfinedSession(caller.sessionId)

/**
 * Whether `caller` is strictly above `targetThreadId` by `parentsOf()` authority alone (live occupant or latest
 * ended history entry). `repointChildren` moves `parentId` on live and ended children on handoff and recovery, so an
 * unrelated session spawned into an ended parent's thread never inherits authority over the old parent's lineage.
 */
export function isAboveThreadByParent(caller: SessionInfo, targetThreadId: string): boolean {
  return canCrossThread(caller) && hasAncestor(targetThreadId, caller.sessionId)
}

/** The session in a thread, else the last one that was. */
const lastIn = (threadId: string): string | undefined => registry.getByThread(threadId) ?? threadRegistry.get(threadId)?.sessionHistory.at(-1)?.sessionId

function hasAncestor(threadId: string, sessionId: string): boolean {
  const parentOf = parentsOf(), seen = new Set<string>()
  for (let at = parentOf.get(lastIn(threadId) ?? ''); at && !seen.has(at); at = parentOf.get(at)) {
    if (at === sessionId) return true
    seen.add(at)
  }
  return false
}

/** Whether `above`'s session, live or ended, is above `threadId`'s by parent at any depth. Kinship, not permission: what a
 *  session may do asks isAboveThread. Not by spawnerThreadId: the session in the spawner's thread now may be another's. */
export function isThreadAbove(above: string, threadId: string): boolean {
  const id = lastIn(above)
  return !!id && hasAncestor(threadId, id)
}

/**
 * Whether `caller` is above `targetThreadId` by authority (at any depth, live or ended):
 * walks `parentsOf()` from the thread's live occupant or latest history entry, and also follows `spawnerThreadId`
 * lineage so a parent that handed off keeps authority over its ended children's threads.
 */
export function isAboveThread(caller: SessionInfo, targetThreadId: string): boolean {
  if (!canCrossThread(caller)) return false
  if (ownsLineage(caller.sessionId, targetThreadId) || isAboveThreadByParent(caller, targetThreadId)) return true
  const seenThreads = new Set<string>([targetThreadId])
  for (let tid = threadRegistry.get(targetThreadId)?.sessionHistory.at(-1)?.spawnerThreadId; tid && !seenThreads.has(tid); tid = threadRegistry.get(tid)?.sessionHistory.at(-1)?.spawnerThreadId) {
    seenThreads.add(tid)
    if (registry.getByThread(tid) === caller.sessionId) return true
  }
  return false
}

/**
 * A handoff or recovery replaced oldId with newId: the same session, continuing. Its
 * children answer to the new record. Legacy children matched by name are upgraded.
 */
export function repointChildren(old: Pick<SessionInfo, 'sessionId' | 'tmuxName' | 'createdAt'>, newId: string): number {
  continueSession(old.sessionId, newId)   // a run it started answers to the successor too
  let n = 0
  for (const s of registry.values()) {
    if (s.sessionId === newId || s.sessionId === old.sessionId) continue
    if (s.parentId === old.sessionId || (s.parentId === undefined && isParentOf(old, s))) {
      s.parentId = newId
      n++
    }
  }
  if (n > 0) registry.persist()
  // A killed child has no record, only its history entry: it follows the parent to the successor too.
  let h = 0
  for (const t of threadRegistry.values()) for (const e of t.sessionHistory) if (e.parentId === old.sessionId) { e.parentId = newId; h++ }
  if (h > 0) threadRegistry.persist()
  return n
}
