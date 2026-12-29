// An ephemeral session ends itself by posting `[done]` (EPHEMERAL_DONE_NOTICE). It ends once its turn is over and it has
// read every message written to it: never on a timer from the post. A message can reach the session while it posts
// [done]: a woken session is sent the resume notice and the message that woke it a moment apart, answers the notice with
// [done], and its engine hands it the message only after that tool call. Killed then, the session never answers it.

import { registry } from '../sessions/registry.js'
import { occupancy } from '../sessions/session-reachability.js'
import { on } from '../infra/event-bus.js'
import { clearIdleLimit, holdIdleLimit, touchIdleLimit } from '../sessions/idle-limit.js'
import { killSession } from './session-lifecycle.js'
import { transport } from '../sessions/bridge-transport.js'
import { landsAsTurn } from './delivery-expectation.js'
import type { Turn } from '../engines/engine-adapter.js'
import { nowMs } from '../shared/clock.js'
import { timed } from '../shared/loop-watch.js'

/** How often an ending session's turn is read. */
export const DONE_POLL_MS = 1_000
/** How long the session must have been idle (or, when its engine cannot say, quiet since the post and the last message) before it ends. */
export const DONE_GRACE_MS = 2_000
/** The bound: a session whose turn never ends (hung, or held on a dialog) ends this long after its [done] all the same. */
export const DONE_CAP_MS = 10 * 60_000

export type DoneChoice = 'end' | 'wait'

/**
 * Whether a session that posted [done] at `doneAt` ends now. It ends once it has been idle for DONE_GRACE_MS, from an idle
 * that began after the post and after the last message written to it (`lastWrittenAt`, 0 for none): a message queued in the
 * [done] turn is read in that turn or the next, so the session is busy again before that grace runs out. An engine that
 * cannot say whether the session is idle (`live` null and no background work), or says idle but not since when, keeps the
 * old rule: DONE_GRACE_MS after the post and the last message. A message queued for it and not yet written (`queued`)
 * holds the end as one written and unread does: it is written once the bridge can take it, and read after that.
 */
export function decideDoneEnd(o: { turn: Pick<Turn, 'live' | 'backgroundWork' | 'liveSince'> | undefined; doneAt: number; lastWrittenAt: number; queued: number; now: number }): DoneChoice {
  if (o.now - o.doneAt >= DONE_CAP_MS) return 'end'
  if (o.queued > 0) return 'wait'
  const after = Math.max(o.doneAt, o.lastWrittenAt)
  const t = o.turn
  const quietForGrace: DoneChoice = o.now - after >= DONE_GRACE_MS ? 'end' : 'wait'
  if (!t || (t.live == null && !t.backgroundWork)) return quietForGrace
  // An engine that says idle but not since when cannot tell an idle before the post from one after it: the old
  // rule, as for one that cannot say at all. One that says it is working waits for its turn to end.
  if (t.liveSince === undefined) return landsAsTurn(t) ? quietForGrace : 'wait'
  return landsAsTurn(t) && t.liveSince > after && o.now - t.liveSince >= DONE_GRACE_MS ? 'end' : 'wait'
}

type Ending = { doneAt: number; lastWrittenAt: number; writtenSince: number; timer: ReturnType<typeof setInterval>; off: () => void }
const ending = new Map<string, Ending>()

/** The sessions waiting to end on their [done] (read by tests). */
export function _endingForTesting(): ReadonlyMap<string, Pick<Ending, 'doneAt' | 'lastWrittenAt'>> { return ending }

/**
 * The session posted [done]: end it once decideDoneEnd says so. A second [done] while it waits changes nothing. Its idle
 * clock stops now, as it did when [done] ended it on a timer, and stays stopped for the whole wait (holdIdleLimit): a
 * bridge re-register in the wait does not restart it. A nudge in the wait would be read as one more message to answer,
 * and a reap would end it under another reason.
 */
export function endOnDone(sessionId: string, now = nowMs()): void {
  if (ending.has(sessionId)) return
  holdIdleLimit(sessionId)
  const e: Ending = {
    doneAt: now, lastWrittenAt: 0, writtenSince: 0,
    timer: setInterval(() => timed('done-poll', () => checkDoneEnd(sessionId)), DONE_POLL_MS),
    off: on('session:notification-written', ({ sessionId: to }) => {
      if (to === sessionId) { e.lastWrittenAt = nowMs(); e.writtenSince++ }
    }, 'ephemeral-done: a message written after [done] is read before the session ends'),
  }
  e.timer.unref?.()
  ending.set(sessionId, e)
}

function stopWatching(sessionId: string): void {
  const e = ending.get(sessionId)
  if (!e) return
  clearInterval(e.timer)
  e.off()
  ending.delete(sessionId)
  clearIdleLimit(sessionId)
}

/** One read of an ending session: kill it when decideDoneEnd says so; forget it if it ended some other way. */
export function checkDoneEnd(sessionId: string, now = nowMs()): void {
  const e = ending.get(sessionId)
  if (!e) return
  const info = registry.get(sessionId)
  if (!info || occupancy(info) === 'dead') { stopWatching(sessionId); return }
  // At the cap the turn is not read: a read that throws on every poll must not keep the session from ending.
  const capped = now - e.doneAt >= DONE_CAP_MS
  const turn = capped ? undefined : info.adapter?.turn(info, 0)
  const queued = transport.messageQueues.get(sessionId)?.length ?? 0
  if (decideDoneEnd({ turn, doneAt: e.doneAt, lastWrittenAt: e.lastWrittenAt, queued, now }) === 'wait') return
  stopWatching(sessionId)
  process.stderr.write(capped
    ? `daemon: ephemeral session ${info.tmuxName} posted [done] ${Math.round(DONE_CAP_MS / 60_000)}m ago and is not done; the cap ends it with ${e.writtenSince} message(s) written to it since [done] and ${queued} held unwritten, which it may not have read, killing\n`
    : `daemon: ephemeral session ${info.tmuxName} is done and has read every message written to it, killing\n`)
  void killSession(info, 'ephemeral [done]', { ended: 'finished' }).catch(err => {
    process.stderr.write(`daemon: ephemeral kill failed: ${err}\n`)
    touchIdleLimit(sessionId)   // the watch is gone: its idle clock ends it instead
  })
}
