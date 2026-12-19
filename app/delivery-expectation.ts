import { registry, type SessionInfo } from '../sessions/registry.js'
import { transport } from '../sessions/bridge-transport.js'
import { occupancy } from '../sessions/session-reachability.js'
import { deliverable, type Occupancy } from '../sessions/occupancy.js'
import { safeSend } from '../infra/util.js'
import { oneLine } from '../infra/quiet-send.js'
import { on } from '../infra/event-bus.js'
import { FRESH_START_MS } from '../infra/config.js'
import { engineProfile } from '../shared/engines/index.js'
import type { Turn } from '../engines/engine-adapter.js'

export const EXPECT_WINDOW_MS = 60_000

export type ExpectationChoice = 'wait' | 'clear' | 'redeliver' | 'tell'

export function decideExpectation(o: { turnStarted: boolean | undefined; idle: boolean; ageMs: number; attempts: number; occupancy: Occupancy }): ExpectationChoice {
  if (o.turnStarted !== false) return 'clear'
  if (o.occupancy === 'unreachable') return 'wait'
  if (!deliverable(o.occupancy).ok) return 'clear'
  if (o.occupancy !== 'connected' || !o.idle || o.ageMs < EXPECT_WINDOW_MS) return 'wait'
  return o.attempts === 0 ? 'redeliver' : 'tell'
}

type Expectation = { pending: { msg: Record<string, unknown>; at: number }[]; attempts: number }
const expected = new Map<string, Expectation>()

export function dropsNotificationsNow(info: SessionInfo | undefined): boolean {
  return !!info && engineProfile(info.engine).dropsNotificationsAtStart && Date.now() - info.createdAt < FRESH_START_MS
}

export function landsAsTurn(turn: Pick<Turn, 'live' | 'backgroundWork'> | undefined): boolean {
  return turn?.live === 'idle' || turn?.backgroundWork === true
}

export function bindDeliveryExpectations(): void {
  on('session:notification-written', ({ sessionId, msg }) => {
    if (msg.again === true) return
    if (dropsNotificationsNow(registry.get(sessionId))) expectTurn(sessionId, msg)
  }, 'delivery-expectation: watch a message written to a session as it starts')
}

export function _expectationsForTesting(): ReadonlyMap<string, Expectation> { return expected }

export function expectTurn(sessionId: string, msg: Record<string, unknown>, now = Date.now()): void {
  const e = expected.get(sessionId)
  if (!e) expected.set(sessionId, { pending: [{ msg, at: now }], attempts: 0 })
  else if (e.attempts === 0) e.pending.push({ msg, at: now })
}

export function unconfirmedText(msgs: Record<string, unknown>[]): string {
  const senders = msgs.map(m => (m.meta ?? {}) as Record<string, string>).map(meta => oneLine(meta.user ?? meta.initiator ?? ''))
  const from = [...new Set(senders.filter(Boolean))].join(', ')
  return `delivery unconfirmed: ${msgs.length === 1 ? 'a message' : `${msgs.length} messages`}${from ? ` from ${from}` : ''}`
}

export function checkExpectations(now = Date.now()): void {
  for (const [sessionId, e] of expected) {
    const info = registry.get(sessionId)
    const turn = info?.adapter?.turn(info, 0)
    const since = turn?.liveSince
    if (since !== undefined) e.pending = e.pending.filter(p => p.at >= since)
    const choice = decideExpectation({
      turnStarted: since === undefined ? undefined : e.pending.length === 0,
      idle: landsAsTurn(turn),
      ageMs: now - Math.max(...e.pending.map(p => p.at)), attempts: e.attempts, occupancy: occupancy(info, now),
    })
    if (choice === 'wait') continue
    if (choice === 'redeliver') {
      e.attempts++
      process.stderr.write(`daemon: ${sessionId} started no turn ${EXPECT_WINDOW_MS / 1000}s after ${e.pending.length} message(s), pushing again\n`)
      for (const p of e.pending) { p.at = now; void transport.deliver(sessionId, { ...p.msg, again: true }) }
      continue
    }
    expected.delete(sessionId)
    if (choice === 'tell') {
      process.stderr.write(`daemon: ${sessionId} started no turn after a second push\n`)
      void safeSend(info!.threadId, unconfirmedText(e.pending.map(p => p.msg)))
    }
  }
}
