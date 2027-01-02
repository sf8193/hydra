// Waits: a thread's session asks to be woken at a time; hydra keeps the wait on the thread's record (sessions/waits.ts) and wakes whoever is in the
// thread then. A wait leaves the record when its delivery is accepted, when it may have landed (it is not repeated), when it is cancelled, or when its
// session is ended on purpose or its thread deleted.
// Not a schedule: a schedule is the operator's word and carries that authority; a wait is a session's own reminder and carries none.
// States: diagrams/wait-states.mmd.

import { randomBytes } from 'crypto'
import { checkIdempotency, registerIdempotency } from '../infra/idempotency.js'
import { gateway } from '../infra/config.js'
import { on } from '../infra/event-bus.js'
import { activeBackoff, clearBackoff, recordFailure } from '../infra/recovery-backoff.js'
import { safeSend } from '../infra/util.js'
import { recordDeliveredWaits } from '../infra/wait-log.js'
import { occupancy } from '../sessions/session-reachability.js'
import { transport } from '../sessions/bridge-transport.js'
import { sessionLiveAsync } from '../sessions/session-activity.js'
import { registry, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { DELIVER_MAX_MESSAGE_BYTES } from '../shared/constants.js'
import { nowMs } from '../shared/clock.js'
import type { ToolArgsMap } from '../shared/tool-args.js'
import { readWaitCall, waitCancelledForOperator, waitsForOperator, waitSetText, waitStuckForOperator, waitsText, waitsUncertainForOperator, wakeText, WAIT_SOURCE, WAITS_PAUSE_MS, WAITS_PAUSED, type Wait, type WAIT_TOOL } from '../shared/waits.js'
import { dropWaits, removeWaits, storeWaits, threadHolding, threadWaits, waitsOn } from '../sessions/waits.js'
import { deliverFailureExit, deliverToTarget, isUncertainDeliverFailure, type DeliverFailure } from './targets.js'

/** How long a delivered wait's key is kept: past any retry of a delivery that landed while the record still held the wait (a crash between the two). */
const KEY_TTL_MS = 7 * 86_400_000
const CLOCK_MS = 20_000
const keyOf = (w: Wait): string => `wait:${w.id}`

/** The tool: set a wait, cancel one, or list them, for the caller's own thread. */
export function waitTool(callerSessionId: string | undefined, args: ToolArgsMap[typeof WAIT_TOOL]): string {
  const info = registry.get(callerSessionId ?? '')
  if (!info || !threadRegistry.get(info.threadId)) throw new Error('nothing was changed: this session has no thread record to keep one on')
  const now = nowMs()
  const held = waitsOn(info.threadId)
  const call = readWaitCall(args, held.length, now)
  if ('refused' in call) throw new Error(`nothing was changed: ${call.refused}`)
  if (call.kind === 'list') return waitsText(held, now)
  if (isPaused(info.threadId)) throw new Error(`nothing was changed: this session is ${WAITS_PAUSED}.`)
  if (call.kind === 'cancel') {
    const id = call.id.toLowerCase()
    const wait = held.find(w => w.id === id)
    if (!wait) throw new Error(`nothing was changed: this thread has no wait ${call.id}.\n${waitsText(held, now)}`)
    removeWaits(info.threadId, [wait])
    return `Wait ${id} cancelled.`
  }
  const wait: Wait = { id: `w-${randomBytes(4).toString('hex')}`, at: call.at, why: call.why, ...(call.note ? { note: call.note } : {}), setAt: now, setBy: info.tmuxName }
  storeWaits(info.threadId, [...held, wait])
  return waitSetText(wait, now)
}

/** Who is in the thread, or was last: a dead session's waits still stand. */
const nameIn = (threadId: string): string =>
  registry.get(registry.getByThread(threadId) ?? '')?.tmuxName ?? threadRegistry.get(threadId)?.sessionHistory.at(-1)?.tmuxName ?? 'this session'

/** The operator's `waits` in a session's thread. */
export const operatorWaits = (threadId: string): string => waitsForOperator(nameIn(threadId), waitsOn(threadId), nowMs())

/** The operator's `cancel wait <id>` in a session's thread. The session is not told: a message would wake it, which is what was cancelled. */
export function operatorCancelsWait(threadId: string, id: string): string {
  const name = nameIn(threadId)
  const wait = waitsOn(threadId).find(w => w.id === id.toLowerCase())
  if (!wait) return `⏰ **Nothing cancelled: ${name} has no wait \`${id}\`.**\n${waitsText(waitsOn(threadId), nowMs())}`
  if (isPaused(threadId)) return `⏰ **Nothing cancelled: ${name} is ${WAITS_PAUSED}.**`
  removeWaits(threadId, [wait])
  return waitCancelledForOperator(name, wait, nowMs())
}

/** The due waits that go in one message, the soonest first: all of them, or as many as fit; the rest go at the next step. */
function fitting(due: readonly Wait[], now: number): Wait[] {
  const batch: Wait[] = []
  for (const w of [...due].sort((a, b) => a.at - b.at)) {
    if (batch.length && Buffer.byteLength(wakeText([...batch, w], now)) > DELIVER_MAX_MESSAGE_BYTES) break
    batch.push(w)
  }
  return batch
}

/** When each thread's session was last found starting: one dead a step or two later never connected. */
const starting = new Map<string, number>()
const backoffOf = (threadId: string): string => `wait:${threadId}`
/** Its sessions' failed starts are history: one was woken, or the thread waits for nothing any more. */
function forgetStarts(threadId: string): void { starting.delete(threadId); clearBackoff(backoffOf(threadId)) }

/** Says once in the thread that these waits are due and cannot be delivered. */
function tellStuck(threadId: string, batch: readonly Wait[], reason: string, now: number): void {
  const untold = batch.filter(b => waitsOn(threadId).some(w => w.id === b.id && w.toldAt === undefined))
  if (!untold.length) return
  process.stderr.write(`daemon: waits: ${untold.map(w => w.id).join(', ')} not delivered to thread ${threadId} (${reason}); kept, tried again\n`)
  storeWaits(threadId, waitsOn(threadId).map(w => untold.some(u => u.id === w.id) ? { ...w, toldAt: now } : w))
  void safeSend(threadId, waitStuckForOperator(nameIn(threadId), untold, reason, now))
}

/** Why a due wait did not reach its session, for the operator: a delivery's own `reason` speaks to a script that sends again. */
function whyStuck(info: SessionInfo | undefined, failure: DeliverFailure): string {
  switch (info && occupancy(info)) {
    case 'unreachable': return 'its host is not answering'
    case 'orphaned': return 'it runs but is not connected to hydra (type `resume` here to reconnect it)'
  }
  const cause = 'cause' in failure ? failure.cause : undefined
  return cause ?? (deliverFailureExit(failure) === 5 ? 'it is busy starting or ending' : failure.reason)
}

/** The waits a step is delivering: a revive can outlast the clock's step. By wait, not by thread: a revive in a new thread takes its waits there. */
const delivering = new Set<string>()

/** The sessions just woken, and until when that counts: an engine may take a moment to show the turn. */
const justWoken = new Map<string, number>()
/** The sessions whose waits `hydra move` holds still, and until when. By session, so one that starts in the thread later is not held. */
const pausedUntil = new Map<string, number>()
const within = (until: ReadonlyMap<string, number>, sessionId: string | undefined): boolean => (until.get(sessionId ?? '') ?? 0) > nowMs()
const isPaused = (threadId: string): boolean => within(pausedUntil, registry.getByThread(threadId))
export const _resetPausesForTesting = (): void => { justWoken.clear(); pausedUntil.clear() }

/** Holds the waits of a session's thread still while `hydra move` takes them to another hydra: they stay on the record, and none is delivered, set or
 *  cancelled until the session is stopped (which ends them here), `resumeWaits`, or WAITS_PAUSE_MS. Answers the waits held, or why none is. */
export async function pauseWaits(info: SessionInfo): Promise<{ waits: readonly Wait[] } | { refused: string }> {
  const { sessionId, threadId, tmuxName } = info
  if (waitsOn(threadId).some(w => delivering.has(w.id)) || within(justWoken, sessionId)) return { refused: `${tmuxName} is being woken for a wait right now; try again once it is idle` }
  dropLanded(threadId)
  // Held before the look at its turn, so nothing is delivered in between.
  pausedUntil.set(sessionId, nowMs() + WAITS_PAUSE_MS)
  if ((await sessionLiveAsync(info)).working) { resumeWaits(info); return { refused: `${tmuxName} is in a turn; try again once it is idle` } }
  return { waits: waitsOn(threadId) }
}
export const resumeWaits = (info: SessionInfo): void => { pausedUntil.delete(info.sessionId) }

/** A crash between a delivery and the record's change leaves a wait that already landed: its key says so. */
function dropLanded(threadId: string): void {
  const landed = waitsOn(threadId).filter(w => { const c = checkIdempotency(keyOf(w)); return c.blocked && c.entry.status === 'completed' })
  if (landed.length) removeWaits(threadId, landed)
}

/** Wakes one thread for its due waits: one message. A wait leaves the record only once its delivery is accepted. */
async function wake(fromThreadId: string): Promise<void> {
  let threadId = fromThreadId
  dropLanded(threadId)

  const now = nowMs()
  const due = waitsOn(threadId).filter(w => w.at <= now)
  if (!due.length) return
  const info = registry.get(registry.getByThread(threadId) ?? '')
  // Mid-turn: it waits for the turn's end, so it is never read inside other work.
  if (info && occupancy(info) === 'connected') {
    starting.delete(threadId)
    if ((await sessionLiveAsync(info)).working) return
  }

  const batch = fitting(due, now)
  // A session started for this that ended before it connected: told once, and each next start waits longer (a revive counts it as a success).
  const backoffKey = backoffOf(threadId)
  if (!info || occupancy(info) === 'dead') {
    const seen = starting.get(threadId)
    starting.delete(threadId)
    if (seen !== undefined && nowMs() - seen <= 3 * CLOCK_MS) {
      const reason = 'a session was started for it and ended before it connected'
      recordFailure(backoffKey, reason)
      tellStuck(threadId, batch, reason, now)
    }
    if (activeBackoff(backoffKey)) return
  }
  // One cancelled, or its session killed, while the delivery was on its way (a revive takes a while): nobody is started and nothing lands for a wait
  // that is gone. The rest of the message goes at the next step. Asked wherever the waits are by then: a specialist whose thread was deleted is filled in
  // a new one, and they move there with it.
  const standing = () => { const there = waitsOn(threadHolding(batch, threadId)); return batch.filter(b => there.some(w => w.id === b.id)) }
  // Its last call is just before the message lands: the moment these waits end and the turn they start may begin.
  let landingAt = now
  const wanted = () => { landingAt = nowMs(); return standing().length === batch.length }
  if (!wanted()) return
  const r = await deliverToTarget({ to: `thread:${threadId}`, revive: true }, wakeText(batch, now), {
    initiator: 'wait', source: WAIT_SOURCE, idempotencyKey: keyOf(batch[0]!), idempotencyTtlMs: KEY_TTL_MS, wanted, whenConnected: true,
  })
  threadId = threadHolding(batch, threadId)
  if (!r.ok) {
    const f = r.failure
    // Before a cancelled one ends the step: the others were in the same message, so they may have landed too.
    if (isUncertainDeliverFailure(f)) {
      const left = standing()
      if (!left.length) return
      const text = waitsUncertainForOperator(nameIn(threadId), left, ('cause' in f ? f.cause : undefined) ?? f.reason, now)
      dropWaits(threadId, 'its delivery may have landed, so it is not repeated', left)
      void safeSend(threadId, text)
      return
    }
    if (!wanted()) return
    const there = registry.get(registry.getByThread(threadId) ?? '')
    // Brought back for it, or starting anyway: the wait lands once it is connected.
    if (there && (occupancy(there) === 'starting' || transport.isSettling(there.sessionId))) { starting.set(threadId, nowMs()); return }
    // Deleted while hydra was not there to hear of it: its waits end, as they do when it is (onThreadDeleted).
    if (deliverFailureExit(f) === 3 && gateway.isThreadId(threadId) && !(await gateway.threadExists(threadId))) return dropWaits(threadId, 'the thread was deleted')
    return tellStuck(threadId, batch, whyStuck(there, f), now)
  }
  for (const id of new Set([fromThreadId, threadId])) forgetStarts(id)
  // Every wait in the message has landed, so each gets its key before the record forgets it.
  for (const w of batch) registerIdempotency(keyOf(w), r.sessionId, KEY_TTL_MS, 'completed')
  removeWaits(threadId, batch, landingAt)
  justWoken.set(r.sessionId, nowMs() + CLOCK_MS)
  const deliveredAt = nowMs()
  recordDeliveredWaits(batch.map(w => ({
    id: w.id, thread_id: threadId, session: r.sessionName, session_id: r.sessionId, set_by: w.setBy, why: w.why,
    set_at: new Date(w.setAt).toISOString(), due_at: new Date(w.at).toISOString(), delivered_at: new Date(deliveredAt).toISOString(),
  })), deliveredAt)
}

/** One step of the clock: every thread with a due wait is woken, each on its own, so a slow revive holds up no other. */
export async function wakeDueThreads(): Promise<void> {
  const now = nowMs()
  for (const until of [justWoken, pausedUntil]) for (const [id, t] of until) if (t <= now) until.delete(id)
  const threads = [...threadRegistry.values()].filter(t => t.waits?.some(w => w.at <= now) && !t.waits.some(w => delivering.has(w.id)) && !isPaused(t.threadId)).map(t => t.threadId)
  await Promise.all(threads.map(async threadId => {
    const due = waitsOn(threadId).filter(w => w.at <= now).map(w => w.id)
    for (const id of due) delivering.add(id)
    try { await wake(threadId) } catch (err) { process.stderr.write(`daemon: waits: thread ${threadId}: ${err}\n`) } finally { for (const id of due) delivering.delete(id) }
  }))
}

/** Starts the clock. Called once boot recovery is over, so a due wait does not race it for the same session. */
export function startWaitsClock(): void {
  on('waits:changed', ({ threadId }) => { if (!threadWaits(threadId)) forgetStarts(threadId) }, 'waits: a thread with none has no starts to remember')
  void wakeDueThreads()
  setInterval(() => void wakeDueThreads(), CLOCK_MS)
}
