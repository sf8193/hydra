// App-layer progress log listener: subscribes to `session:progress-set` and `session:operator-answered`, stamps
// builder turn changes with the live ancestor items following them (`for`), and writes via `infra/progress-log.ts`.
// Bound at daemon boot in `app/bind.ts` (no work at import).

import { on } from '../infra/event-bus.js'
import { standingProgress, turnSeenOf } from '../infra/home-status.js'
import { recordProgressChanges } from '../infra/progress-log.js'
import { authorityId, registry, type SessionInfo } from '../sessions/registry.js'
import { occupied } from '../sessions/occupancy.js'
import { occupancy } from '../sessions/session-reachability.js'
import type { FeedState } from '../shared/feed.js'
import { answeredChange, followedItemsFor, progressChanges, type FollowedRef, type ProgressSessionMeta } from '../shared/progress-log.js'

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
  const changes = progressChanges(info.tmuxName, prior, now).map(c => c.turn && c.holder?.from && heldSince !== undefined ? { ...c, askedAt: heldSince } : c)
  if (!changes.length) return
  const forRefs = changes.some(c => c.turn) ? followersFor({ sessionId: info.sessionId, name: info.tmuxName }) : []
  const stamped = forRefs.length ? changes.map(c => c.turn ? { ...c, for: forRefs } : c) : changes
  const meta: ProgressSessionMeta = { session: info.tmuxName, sessionId: info.sessionId, threadId: info.threadId }
  recordProgressChanges(meta, stamped, now.at)
}

function onOperatorAnswered(ev: { sessionId: string; tmuxName: string; threadId: string; at: number; asks: string[]; message?: string }): void {
  const forRefs = followersFor({ sessionId: ev.sessionId, name: ev.tmuxName })
  const info = registry.get(ev.sessionId), p = info?.progress
  // Not before the session existed: a resume carries its predecessor's progress.
  const askedAt = p && Math.max(turnSeenOf(p), info.createdAt)
  const change = { ...answeredChange(ev.tmuxName, { asks: ev.asks, message: ev.message, askedAt }), ...(forRefs.length ? { for: forRefs } : {}) }
  recordProgressChanges({ session: ev.tmuxName, sessionId: ev.sessionId, threadId: ev.threadId }, [change], ev.at)
}

export function bindProgressLog(): void {
  unsubs.push(
    on('session:progress-set', ({ info, was, items, wasAnswered, heldSince }) => onProgressSet(info, was, items, wasAnswered, heldSince), 'progress-log: record progress changes'),
    on('session:operator-answered', ev => onOperatorAnswered(ev), 'progress-log: record answered operator turn'),
  )
}

export function _unbindProgressLogForTesting(): void {
  for (const off of unsubs) off()
  unsubs = []
}
