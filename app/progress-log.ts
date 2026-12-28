// App-layer progress log listener: subscribes to `session:progress-set`, `session:operator-answered`,
// `session:holds-changed`, and `thread:destroyed` (for dropped holds), stamps builder turn changes with the
// live ancestor items following them (`for`), and writes via `infra/progress-log.ts`.
// Bound at daemon boot in `app/bind.ts` (no work at import).

import { drawsChats } from '../infra/config.js'
import { on } from '../infra/event-bus.js'
import { standingProgress, turnSeenOf } from '../infra/home-status.js'
import { recordProgressChanges } from '../infra/progress-log.js'
import { authorityId, registry, type SessionInfo } from '../sessions/registry.js'
import { occupied } from '../sessions/occupancy.js'
import { occupancy } from '../sessions/session-reachability.js'
import type { FeedState } from '../shared/feed.js'
import type { Hold, HoldEvent } from '../shared/holds.js'
import { answeredChange, followedItemsFor, holdChange, progressChanges, type FollowedRef, type ProgressSessionMeta } from '../shared/progress-log.js'
import { nowMs } from '../shared/clock.js'

let unsubs: (() => void)[] = []

/** Live ancestor overview items following `builder`'s turn right now, under the board's authority and first-item rules. */
function followersFor(builder: { sessionId: string; name: string }): FollowedRef[] {
  const live = [...registry.values()].filter(s => s.sessionId === builder.sessionId || occupied(occupancy(s)))
  return followedItemsFor(
    builder,
    live.map(s => ({
      sessionId: s.sessionId,
      name: s.tmuxName,
      ...(authorityId(s) ? { parentId: authorityId(s)! } : {}),
      ...(s.progress?.overview?.items.length ? { items: s.progress.overview.items } : {}),
    })),
  )
}

function onProgressSet(info: SessionInfo, was: FeedState | undefined, items: FeedState['overview'], wasAnswered?: true, heldSince?: number): void {
  const now = standingProgress(info)
  if (!now) return
  // When the operator already answered the previous "you" turn, its holder ended on that answered line: drop it here so
  // the next update compares against the answered state rather than repeating `{ from: "you" }` or hiding a fresh `"you"` turn.
  const priorTurn = wasAnswered && was ? (({ holder: _h, ...rest }) => rest)(was) : was
  const prior = items ? { next: '', ...priorTurn, overview: items } : priorTurn
  const changes = progressChanges(info.tmuxName, prior, now).map(c => c.turn && c.holder?.from && heldSince !== undefined && drawsChats() ? { ...c, askedAt: heldSince } : c)
  if (!changes.length) return
  const forRefs = changes.some(c => c.turn) ? followersFor({ sessionId: info.sessionId, name: info.tmuxName }) : []
  const stamped = forRefs.length ? changes.map(c => c.turn ? { ...c, for: forRefs } : c) : changes
  const meta: ProgressSessionMeta = { session: info.tmuxName, sessionId: info.sessionId, threadId: info.threadId }
  recordProgressChanges(meta, stamped, now.at)
}

function onOperatorAnswered(ev: { sessionId: string; tmuxName: string; threadId: string; at: number; asks: string[]; message?: string; dismissed?: true }): void {
  const forRefs = followersFor({ sessionId: ev.sessionId, name: ev.tmuxName })
  const info = registry.get(ev.sessionId), p = info?.progress
  // Not before the session existed: a resume carries its predecessor's progress.
  const askedAt = p && Math.max(turnSeenOf(p), info.createdAt)
  const change = { ...answeredChange(ev.tmuxName, { dismissed: ev.dismissed, ...(drawsChats() && { asks: ev.dismissed ? undefined : ev.asks, message: ev.message, askedAt }) }), ...(forRefs.length ? { for: forRefs } : {}) }
  recordProgressChanges({ session: ev.tmuxName, sessionId: ev.sessionId, threadId: ev.threadId }, [change], ev.at)
}

function onHoldsChanged(info: SessionInfo, events: readonly HoldEvent[], at: number): void {
  if (!events.length) return
  const ownUnkeyed = events.some(e => !e.key && !e.of_thread)
  const forRefs = ownUnkeyed ? followersFor({ sessionId: info.sessionId, name: info.tmuxName }) : []
  const changes = events.map(ev => {
    if (ev.key) return holdChange(ev.key, false, ev)
    if (!ev.of_thread) return holdChange(info.tmuxName, true, ev, forRefs)
    // Ancestor lifted an unkeyed hold of a child thread: tag with the child's name and any matching `for` item on the caller.
    const childKey = ev.of_session ?? ev.of_thread
    const callerItem = ev.of_session
      ? info.progress?.overview?.items.find(i => i.builder?.toLowerCase() === ev.of_session!.toLowerCase())
      : undefined
    return holdChange(childKey, false, ev, callerItem ? [{ session: info.tmuxName, key: callerItem.key }] : undefined)
  })
  recordProgressChanges({ session: info.tmuxName, sessionId: info.sessionId, threadId: info.threadId }, changes, at)
}

function onThreadDestroyed(threadId: string, droppedHolds?: readonly Hold[], lastSession?: string): void {
  if (!droppedHolds?.length) return
  const at = nowMs()
  const session = lastSession ?? threadId
  const changes = droppedHolds.map(h => holdChange(h.key ?? session, !h.key, {
    action: 'lift', id: h.id, dont: h.dont, until: h.until, by: h.by, ...(h.key ? { key: h.key } : {}), reason: 'thread destroyed',
  }))
  recordProgressChanges({ session, sessionId: 'hydra', threadId }, changes, at)
}

export function bindProgressLog(): void {
  unsubs.push(
    on('session:progress-set', ({ info, was, items, wasAnswered, heldSince }) => onProgressSet(info, was, items, wasAnswered, heldSince), 'progress-log: record progress changes'),
    on('session:operator-answered', ev => onOperatorAnswered(ev), 'progress-log: record answered operator turn'),
    on('session:holds-changed', ({ info, events, at }) => onHoldsChanged(info, events, at), 'progress-log: record hold sets and lifts'),
    on('thread:destroyed', ({ threadId, droppedHolds, lastSession }) => onThreadDestroyed(threadId, droppedHolds, lastSession), 'progress-log: record holds dropped on thread destroy'),
  )
}

export function _unbindProgressLogForTesting(): void {
  for (const off of unsubs) off()
  unsubs = []
}
