// Thread-owned holds ("do not do X until Y"): setting, updating in place, lifting (by the thread's own session
// or any session above it by authority, including on ended child threads), and reading ended-thread holds for the board.

import { randomBytes } from 'crypto'
import { emit } from '../infra/event-bus.js'
import { isAboveThread } from '../sessions/lineage.js'
import { protocolChildRequiresPrivate } from '../sessions/protocol-registry.js'
import { registry, threadRegistry, type SessionInfo, type ThreadMetadata } from '../sessions/registry.js'
import { occupied } from '../sessions/occupancy.js'
import { occupancy } from '../sessions/session-reachability.js'
import { nowMs } from '../shared/clock.js'
import {
  formatActiveHoldsList,
  holdIdentityKey,
  HOLD_TOOL,
  holdsText,
  MAX_HOLDS_PER_THREAD,
  parseAddHolds,
  parseLiftHolds,
  readHoldCall,
  dontKey,
  type AddHoldInput,
  type BoardHold,
  type Hold,
  type HoldEvent,
} from '../shared/holds.js'
import type { ToolArgsMap } from '../shared/tool-args.js'
import type { HomeScope } from './home-scope.js'

export { isAboveThread }

const sameBy = (a: Hold['by'], b: Hold['by']): boolean => JSON.stringify(a) === JSON.stringify(b)
const sameHold = (h: Hold, a: AddHoldInput): boolean => holdIdentityKey(h) === holdIdentityKey(a) && h.until === a.until && sameBy(h.by, a.by)

function nextHoldId(existing: readonly Hold[]): string {
  const used = new Set(existing.map(h => h.id))
  for (;;) {
    const id = `h-${randomBytes(3).toString('hex')}`
    if (!used.has(id)) return id
  }
}

type HoldHit = { thread: ThreadMetadata; index: number }

/** The hold `id` if `info` may lift it: on its own thread, or on one it is above. One it may not lift reads the same as one that does not exist. */
function findLiftable(info: SessionInfo, ownThread: ThreadMetadata, id: string): HoldHit | undefined {
  const indexIn = (thread: ThreadMetadata) => thread.holds?.findIndex(h => h.id === id) ?? -1
  const own = indexIn(ownThread)
  if (own >= 0) return { thread: ownThread, index: own }
  for (const thread of threadRegistry.values()) {
    const index = indexIn(thread)
    if (index >= 0 && isAboveThread(info, thread.threadId)) return { thread, index }
  }
  return undefined
}

const unknownHold = (id: string, held: readonly Hold[] = []): string =>
  `unknown or inaccessible hold id ${id}${held.length ? ` — active on this thread: ${formatActiveHoldsList(held)}` : ' — no active holds on this thread'}`

/** Takes a hold off its thread; the caller persists and emits. */
function removeHold(info: SessionInfo, { thread, index }: HoldHit, reason: string): HoldEvent {
  const [{ id, dont, until, by, key }] = thread.holds!.splice(index, 1) as [Hold]
  if (thread.holds!.length === 0) delete thread.holds
  const cross = thread.threadId !== info.threadId
  const ofSession = cross ? (registry.get(registry.getByThread(thread.threadId) ?? '')?.tmuxName ?? thread.sessionHistory.at(-1)?.tmuxName) : undefined
  return {
    action: 'lift', id, dont, until, by, ...(key ? { key } : {}), reason,
    ...(cross ? { ...(ofSession ? { of_session: ofSession } : {}), of_thread: thread.threadId } : {}),
  }
}

/** Adds a hold to `list` under a fresh id; the caller persists and emits. */
function addHold(info: SessionInfo, list: Hold[], { dont, until, by, key }: AddHoldInput, at: number): HoldEvent {
  const said = { id: nextHoldId(list), dont, until, by, ...(key ? { key } : {}) }
  list.push({ ...said, setAt: at, setBy: info.tmuxName })
  return { action: 'set', ...said }
}

/** The tool: set a hold, lift one, or list them, for the caller's own thread (a lift also reaches the threads below it). */
export function holdTool(callerSessionId: string | undefined, args: ToolArgsMap[typeof HOLD_TOOL]): string {
  const info = registry.get(callerSessionId ?? '')
  const ownThread = info && threadRegistry.get(info.threadId)
  if (!info || !ownThread) throw new Error('nothing was changed: this session has no thread record to keep holds on')
  const call = readHoldCall(args)
  if ('refused' in call) throw new Error(`nothing was changed: ${call.refused}`)
  const held = ownThread.holds ?? []
  if (call.kind === 'list') return holdsText(held)
  const at = nowMs()
  const changed = (event: HoldEvent) => {
    threadRegistry.persist()
    emit('session:holds-changed', { info, events: [event], at })
  }
  if (call.kind === 'lift') {
    const hit = findLiftable(info, ownThread, call.id)
    if (!hit) throw new Error(`nothing was changed: ${unknownHold(call.id, held)}`)
    const event = removeHold(info, hit, call.reason)
    changed(event)
    return `Hold ${event.id} lifted.${event.of_thread ? ` It was on ${event.of_session ?? event.of_thread}'s thread.` : ''}`
  }
  const same = held.find(h => sameHold(h, call))
  if (same) return `Hold ${same.id} already active.`
  if (held.length >= MAX_HOLDS_PER_THREAD) throw new Error(`nothing was changed: this thread has ${held.length} active holds (max ${MAX_HOLDS_PER_THREAD}); lift one first — active: ${formatActiveHoldsList(held)}`)
  // A hold is never replaced by a new one with the same words: both stand, and the caller is told.
  const siblings = held.filter(h => dontKey(h.dont) === dontKey(call.dont))
  const list = [...held]
  const event = addHold(info, list, call, at)
  ownThread.holds = list
  changed(event)
  return `Hold ${event.id} set.${siblings.length ? ` Nothing was replaced. Lift what this one replaces.\n${holdsText(siblings, 'Existing holds with the same dont:')}` : ''}`
}

export type HoldMutationResult = {
  events: HoldEvent[]
  notes: string[]
  refused?: string
}

/**
 * Applies `add_holds` and `lift_holds` from a valid progress update.
 * - `thread_guest` is refused (guests share a host's thread and must not mutate its holds), and so is a protocol's private helper, which has no `hold` tool either.
 * - Bad entries or hitting the 12-hold limit refuse that batch cleanly (the rest of progress is still stored) and say NOT set / NOT lifted.
 * - Same `(key, dont)` with identical `until` and `by` is a no-op; with different `until` or `by`, updates in place keeping its id and logs a set, or refuses the batch when several holds match (the hold tool can set those).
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
  const what = hasAdd && hasLift ? 'set or lifted' : hasAdd ? 'set' : 'lifted'
  const refuse = (why: string): HoldMutationResult => ({ events: [], notes: [], refused: `holds were NOT ${what}: ${why}` })
  if (info.sessionType === 'thread_guest') return refuse("a thread guest shares its host's thread and cannot change holds")
  if (protocolChildRequiresPrivate(info.sessionId)) return refuse("a protocol's private helper ends with its phase and keeps no holds")
  const ownThread = threadRegistry.get(info.threadId)
  if (!ownThread) return refuse(`thread record not found for ${info.threadId}`)

  const events: HoldEvent[] = []
  const notes: string[] = []
  const refusals: string[] = []

  // Validate both lift_holds and add_holds completely before mutating either so a bad batch never leaves half-applied holds.
  let validatedLifts: { id: string; reason: string }[] | undefined
  if (hasLift) {
    const parsed = parseLiftHolds(rawLift)
    if ('why' in parsed) {
      refusals.push(`holds were NOT lifted: ${parsed.why}`)
    } else {
      const inaccessible = parsed.lifts.find(l => !findLiftable(info, ownThread, l.id))
      if (inaccessible) {
        refusals.push(`holds were NOT lifted: ${unknownHold(inaccessible.id, ownThread.holds)}`)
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
      const newKeys = new Set<string>()
      let ambiguous: string | undefined
      for (const a of parsed.adds) {
        const k = holdIdentityKey(a)
        const matches = afterLifts.filter(h => holdIdentityKey(h) === k)
        if (!matches.length) newKeys.add(k)
        else if (matches.length > 1 && !matches.some(h => sameHold(h, a))) ambiguous ??= `"${a.dont}" (${matches.map(h => h.id).join(', ')})`
      }
      // A thread that took over another's holds can be past the limit: only a new hold is refused there.
      if (ambiguous) {
        refusals.push(`holds were NOT set: multiple active holds match ${ambiguous}; lift one first or use the ${HOLD_TOOL} tool`)
      } else if (newKeys.size && afterLifts.length + newKeys.size > MAX_HOLDS_PER_THREAD) {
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
      const hit = findLiftable(info, ownThread, lift.id)
      if (!hit) {
        notes.push(`hold ${lift.id} not found (already lifted or unknown)`)
        continue
      }
      events.push(removeHold(info, hit, lift.reason))
      dirty = true
      notes.push(`hold ${lift.id} lifted`)
    }
  }

  if (validatedAdds) {
    const list = ownThread.holds ? [...ownThread.holds] : []
    for (const a of validatedAdds) {
      const k = holdIdentityKey(a)
      const exact = list.find(h => sameHold(h, a))
      if (exact) {
        notes.push(`hold ${exact.id} already active`)
        continue
      }
      const existing = list.find(h => holdIdentityKey(h) === k)
      if (existing) {
        existing.until = a.until
        existing.by = a.by
        existing.setAt = at
        existing.setBy = info.tmuxName
        dirty = true
        events.push({ action: 'set', id: existing.id, dont: existing.dont, until: existing.until, by: existing.by, ...(existing.key ? { key: existing.key } : {}) })
        notes.push(`hold ${existing.id} updated`)
      } else {
        const event = addHold(info, list, a, at)
        dirty = true
        events.push(event)
        notes.push(`hold ${event.id} set`)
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

/** Moves a thread's active holds to the thread its work goes on in, and logs the move. */
export function moveThreadHolds(fromThread: ThreadMetadata, toThreadId: string, sessionLabel: string): void {
  if (!fromThread.holds?.length) return
  const dest = threadRegistry.get(toThreadId)
  if (!dest) return
  const moved = [...fromThread.holds]
  dest.holds = [...(dest.holds ?? []), ...moved]
  delete fromThread.holds
  threadRegistry.persist()
  process.stderr.write(`daemon: ${sessionLabel}: moved ${moved.length} active hold(s) from thread ${fromThread.threadId} to ${toThreadId}\n`)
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
