// Thread-owned holds ("do not do X until Y"): setting, updating in place, lifting (by the thread's own session
// or any session above it by authority, including on ended child threads), and reading ended-thread holds for the board.

import { randomBytes } from 'crypto'
import { ownsLineage } from '../sessions/lineage.js'
import { isProtocolParticipant } from '../sessions/protocol-registry.js'
import { registry, threadRegistry, type SessionInfo, type ThreadMetadata } from '../sessions/registry.js'
import { isRestrictedSession, isWriteConfinedSession } from '../sessions/tool-surface.js'
import { occupied } from '../sessions/occupancy.js'
import { occupancy } from '../sessions/session-reachability.js'
import {
  formatActiveHoldsList,
  holdIdentityKey,
  MAX_HOLDS_PER_THREAD,
  parseAddHolds,
  parseLiftHolds,
  type BoardHold,
  type Hold,
  type HoldEvent,
} from '../shared/holds.js'
import { parentsOf, type HomeScope } from './home-scope.js'

const sameBy = (a: Hold['by'], b: Hold['by']): boolean => JSON.stringify(a) === JSON.stringify(b)

function nextHoldId(existing: readonly Hold[]): string {
  const used = new Set(existing.map(h => h.id))
  for (;;) {
    const id = `h-${randomBytes(3).toString('hex')}`
    if (!used.has(id)) return id
  }
}

const canCrossThread = (caller: SessionInfo): boolean =>
  caller.sessionType === 'thread_owner'
  && !isProtocolParticipant(caller.sessionId)
  && !isRestrictedSession(caller.sessionId)
  && !isWriteConfinedSession(caller.sessionId)

/**
 * Whether `caller` is above `targetThreadId` by authority (at any depth, live or ended):
 * walks `parentsOf()` from the thread's live occupant or latest history entry, and also follows `spawnerThreadId`
 * lineage so a parent that handed off keeps authority over its ended children's holds.
 */
export function isAboveThread(caller: SessionInfo, targetThreadId: string): boolean {
  if (!canCrossThread(caller)) return false
  if (ownsLineage(caller.sessionId, targetThreadId)) return true
  const parentOf = parentsOf()
  const target = threadRegistry.get(targetThreadId)
  const occupantId = registry.getByThread(targetThreadId)
  const startId = occupantId ?? target?.sessionHistory.at(-1)?.sessionId
  if (startId) {
    const seen = new Set<string>()
    for (let at: string | null | undefined = parentOf.get(startId); at && !seen.has(at); at = parentOf.get(at)) {
      if (at === caller.sessionId) return true
      seen.add(at)
    }
  }
  // Walk spawnerThreadId chain across ended/handed-off ancestors.
  const seenThreads = new Set<string>([targetThreadId])
  for (let tid = target?.sessionHistory.at(-1)?.spawnerThreadId; tid && !seenThreads.has(tid); ) {
    seenThreads.add(tid)
    if (registry.getByThread(tid) === caller.sessionId) return true
    tid = threadRegistry.get(tid)?.sessionHistory.at(-1)?.spawnerThreadId
  }
  return false
}

function findHoldAcrossThreads(holdId: string): { thread: ThreadMetadata; index: number } | undefined {
  for (const thread of threadRegistry.values()) {
    const index = thread.holds?.findIndex(h => h.id === holdId) ?? -1
    if (index >= 0) return { thread, index }
  }
  return undefined
}

export type HoldMutationResult = {
  events: HoldEvent[]
  notes: string[]
  refused?: string
}

/**
 * Applies `add_holds` and `lift_holds` from a valid progress update.
 * - `thread_guest` is refused (guests share a host's thread and must not mutate its holds).
 * - Bad entries or hitting the 12-hold limit refuse that batch cleanly (the rest of progress is still stored) and say NOT set / NOT lifted.
 * - Same `(key, dont)` with identical `until` and `by` is a no-op; with different `until` or `by`, updates in place keeping its id and logs a set.
 * - Lifting allows the thread's own session or any session above that thread by authority (live or ended).
 */
export function applyHoldMutations(
  info: SessionInfo,
  rawAdd: unknown,
  rawLift: unknown,
  at: number,
): HoldMutationResult {
  const hasAdd = rawAdd !== undefined && rawAdd !== null
  const hasLift = rawLift !== undefined && rawLift !== null
  if (!hasAdd && !hasLift) return { events: [], notes: [] }
  if (info.sessionType === 'thread_guest') {
    const what = hasAdd && hasLift ? 'set or lifted' : hasAdd ? 'set' : 'lifted'
    return { events: [], notes: [], refused: `holds were NOT ${what}: a thread guest shares its host's thread and cannot change holds` }
  }
  const ownThread = threadRegistry.get(info.threadId)
  if (!ownThread) {
    const what = hasAdd && hasLift ? 'set or lifted' : hasAdd ? 'set' : 'lifted'
    return { events: [], notes: [], refused: `holds were NOT ${what}: thread record not found for ${info.threadId}` }
  }

  const events: HoldEvent[] = []
  const notes: string[] = []
  const refusals: string[] = []

  // Validate both lift_holds and add_holds completely before mutating either so a bad batch never leaves half-applied holds.
  const crossAllowed = canCrossThread(info)
  const findHold = (id: string) => {
    const ownIdx = ownThread.holds?.findIndex(h => h.id === id) ?? -1
    if (ownIdx >= 0) return { thread: ownThread, index: ownIdx }
    return crossAllowed ? findHoldAcrossThreads(id) : undefined
  }

  let validatedLifts: { id: string; reason: string }[] | undefined
  if (hasLift) {
    const parsed = parseLiftHolds(rawLift)
    if ('why' in parsed) {
      refusals.push(`holds were NOT lifted: ${parsed.why}`)
    } else {
      const inaccessible = parsed.lifts.find(l => {
        const hit = findHold(l.id)
        return !hit || (hit.thread.threadId !== info.threadId && !isAboveThread(info, hit.thread.threadId))
      })
      if (inaccessible) {
        const active = ownThread.holds?.length
          ? ` — active on this thread: ${formatActiveHoldsList(ownThread.holds)}`
          : ' — no active holds on this thread'
        refusals.push(`holds were NOT lifted: unknown or inaccessible hold id ${inaccessible.id}${active}`)
      } else {
        const seen = new Set<string>()
        validatedLifts = parsed.lifts.filter(l => !seen.has(l.id) && (seen.add(l.id), true))
      }
    }
  }

  let validatedAdds: { dont: string; until: string; by: Hold['by']; key?: string }[] | undefined
  if (hasAdd) {
    const parsed = parseAddHolds(rawAdd)
    if ('why' in parsed) {
      refusals.push(`holds were NOT set: ${parsed.why}`)
    } else {
      const liftedOwnIds = new Set((validatedLifts ?? []).map(l => l.id))
      const afterLifts = (ownThread.holds ?? []).filter(h => !liftedOwnIds.has(h.id))
      const existingKeys = new Set(afterLifts.map(holdIdentityKey))
      const newKeys = new Set<string>()
      for (const a of parsed.adds) {
        const k = holdIdentityKey(a)
        if (!existingKeys.has(k)) newKeys.add(k)
      }
      if (afterLifts.length + newKeys.size > MAX_HOLDS_PER_THREAD) {
        refusals.push(
          `holds were NOT set: thread would have ${afterLifts.length + newKeys.size} active holds (max ${MAX_HOLDS_PER_THREAD}); lift one first — active: ${formatActiveHoldsList(ownThread.holds ?? [])}`,
        )
      } else {
        validatedAdds = parsed.adds
      }
    }
  }

  if (refusals.length) {
    // Atomic batch: if either half failed, neither ran — name both halves that were sent so nothing looks silently applied.
    if (hasAdd && !refusals.some(r => r.startsWith('holds were NOT set'))) refusals.push('holds were NOT set (batch refused)')
    if (hasLift && !refusals.some(r => r.startsWith('holds were NOT lifted'))) refusals.push('holds were NOT lifted (batch refused)')
    return { events: [], notes: [], refused: refusals.join('; ') }
  }

  let dirty = false
  if (validatedLifts) {
    for (const lift of validatedLifts) {
      const hit = findHold(lift.id)
      if (!hit) {
        notes.push(`hold ${lift.id} not found (already lifted or unknown)`)
        continue
      }
      const [removed] = hit.thread.holds!.splice(hit.index, 1)
      if (hit.thread.holds!.length === 0) delete hit.thread.holds
      dirty = true
      const cross = hit.thread.threadId !== info.threadId
      const ofSession = cross ? (registry.get(registry.getByThread(hit.thread.threadId) ?? '')?.tmuxName ?? hit.thread.sessionHistory.at(-1)?.tmuxName) : undefined
      events.push({
        action: 'lift',
        id: removed!.id,
        dont: removed!.dont,
        until: removed!.until,
        by: removed!.by,
        ...(removed!.key ? { key: removed!.key } : {}),
        reason: lift.reason,
        ...(cross ? { ...(ofSession ? { of_session: ofSession } : {}), of_thread: hit.thread.threadId } : {}),
      })
      notes.push(`hold ${removed!.id} lifted`)
    }
  }

  if (validatedAdds) {
    const list = ownThread.holds ? [...ownThread.holds] : []
    for (const a of validatedAdds) {
      const k = holdIdentityKey(a)
      const existing = list.find(h => holdIdentityKey(h) === k)
      if (existing) {
        if (existing.until === a.until && sameBy(existing.by, a.by)) {
          notes.push(`hold ${existing.id} already active`)
          continue
        }
        existing.until = a.until
        existing.by = a.by
        existing.setAt = at
        existing.setBy = info.tmuxName
        dirty = true
        events.push({ action: 'set', id: existing.id, dont: existing.dont, until: existing.until, by: existing.by, ...(existing.key ? { key: existing.key } : {}) })
        notes.push(`hold ${existing.id} updated`)
      } else {
        const id = nextHoldId(list)
        const hold: Hold = { id, dont: a.dont, until: a.until, by: a.by, ...(a.key ? { key: a.key } : {}), setAt: at, setBy: info.tmuxName }
        list.push(hold)
        dirty = true
        events.push({ action: 'set', id, dont: hold.dont, until: hold.until, by: hold.by, ...(hold.key ? { key: hold.key } : {}) })
        notes.push(`hold ${id} set`)
      }
    }
    if (list.length) ownThread.holds = list
  }

  if (dirty) threadRegistry.persist()
  return { events, notes }
}

/** Active holds on `threadId` (empty array when none). */
export const activeHoldsFor = (threadId: string): readonly Hold[] => threadRegistry.get(threadId)?.holds ?? []

/** Note for kill_session / hydra kill when active holds still remain on a killed session's thread. */
export function activeHoldsKillNote(threadId: string): string | undefined {
  const holds = activeHoldsFor(threadId)
  if (!holds.length) return undefined
  return `${holds.length} active hold${holds.length === 1 ? '' : 's'} remain on this thread (${formatActiveHoldsList(holds)})`
}

/** Moves active holds from a gone thread onto the newly spawned replacement thread and logs the move. */
export function moveThreadHolds(fromThread: ThreadMetadata, toThreadId: string, sessionLabel: string): void {
  if (!fromThread.holds?.length) return
  const dest = threadRegistry.get(toThreadId)
  if (!dest) return
  const moved = [...fromThread.holds]
  dest.holds = [...(dest.holds ?? []), ...moved]
  delete fromThread.holds
  threadRegistry.persist()
  process.stderr.write(`daemon: revive ${sessionLabel}: moved ${moved.length} active hold(s) from gone thread ${fromThread.threadId} to new thread ${toThreadId}\n`)
}

/** Active holds on threads with no live occupant (ended threads), linked to their thread for the board's `Holds` block. */
export function endedThreadHolds(scope?: HomeScope | null): BoardHold[] {
  const out: BoardHold[] = []
  for (const thread of threadRegistry.values()) {
    if (!thread.holds?.length) continue
    const occId = registry.getByThread(thread.threadId)
    const occ = occId ? registry.get(occId) : undefined
    if (occ && occupied(occupancy(occ))) continue
    const last = thread.sessionHistory.at(-1)
    if (scope && (!last || !scope.has(last.sessionId))) continue
    const name = last?.tmuxName ?? thread.threadId
    const url = thread.threadUrl ?? ''
    for (const h of thread.holds) {
      out.push({
        id: h.id, dont: h.dont, until: h.until, by: h.by, ...(h.key ? { key: h.key } : {}), setAt: h.setAt,
        ...(last?.tmuxName ? { owner: last.tmuxName } : {}),
        ...(url ? { threadUrl: url } : {}),
        session: { name, url, ended: true },
      })
    }
  }
  return out.sort((a, b) => a.setAt - b.setAt)
}
