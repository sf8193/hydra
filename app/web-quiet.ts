// POST /api/quiet: Later, Mute and Done.

import { cardsOf, markItemsDismissed, markOperatorDismissed } from '../infra/home-status.js'
import { answeredLater, changeQuiet } from '../infra/web-quiet.js'
import { nowMs } from '../shared/clock.js'
import { clearsItem, isQuietTime, LATER_MAX_MS } from '../shared/quiet.js'
import { isWebThread } from '../shared/specialist-name.js'
import { registry, type SessionInfo } from '../sessions/registry.js'
import { routeThreadId } from '../sessions/thread-route.js'
import type { QuietRequest, ShownItem } from '../shared/web-api.js'
import { needsHeld } from './dashboard.js'
import { readCards } from './open-cards.js'
import { waitsOnOperator } from './thread-board.js'
import { chatState } from './web-sessions.js'

/** Outside input: one item, or undefined. */
function shownItem(v: unknown): ShownItem | undefined {
  const { session, key, ask } = (v ?? {}) as { session?: unknown; key?: unknown; ask?: unknown }
  return typeof session === 'string' && session && typeof key === 'string' && key && typeof ask === 'string' && ask ? { session, key, ask } : undefined
}

/** Outside input: a request body as a change, or undefined. */
export function quietRequest(body: unknown, now = nowMs()): QuietRequest | undefined {
  const { kind, thread, asks, until, session, last, items } = (body ?? {}) as { kind?: unknown; thread?: unknown; asks?: unknown; until?: unknown; session?: unknown; last?: unknown; items?: unknown }
  if (typeof thread !== 'string' || !isWebThread(thread)) return undefined
  const time = typeof until === 'number' && Number.isFinite(until) && until <= now + LATER_MAX_MS ? until : undefined
  if (items !== undefined && !Array.isArray(items)) return undefined
  const shown = items?.flatMap(i => shownItem(i) ?? [])
  if (shown?.length !== items?.length) return undefined
  if (kind === 'clear') {
    if (!Array.isArray(asks) || asks.length === 0 || !asks.every(a => typeof a === 'string')) return undefined
    if (typeof session !== 'string' || !session || (last !== undefined && last !== true)) return undefined
    return { kind, thread, session, asks: asks as [string, ...string[]], ...(last && { last }), ...(shown && { items: shown }) }
  }
  if (kind === 'clear-item') { const item = shownItem(body); return item && { kind, thread, ...item } }
  if (kind === 'unmute') return { kind, thread }
  if (kind === 'done') return { kind, thread, ...(shown && { items: shown }) }
  if (kind === 'mute' && (until === null || (typeof until === 'number' && isQuietTime(until, now)))) return { kind, thread, until }
  if (kind === 'later' && time !== undefined && Array.isArray(asks) && asks.every(a => typeof a === 'string')) return { kind, thread, asks, until: time }
  return undefined
}

const sessionsIn = (thread: string, session?: string): SessionInfo[] =>
  [...registry.values()].filter(s => (routeThreadId(s) ?? s.threadId) === thread && (!session || s.sessionId === session))

const asksStill = (thread: string, ask: string): boolean => {
  const ids = new Set(sessionsIn(thread).map(s => s.sessionId))
  return needsHeld().some(n => n.text === ask && ids.has(n.session?.sessionId ?? ''))
}

/** Nothing is sent to any session. */
function dismiss(change: QuietRequest): void {
  const one = change.kind === 'clear-item'
  if (!one && change.kind !== 'done' && !(change.kind === 'clear' && change.last)) return
  const sessions = sessionsIn(change.thread, 'session' in change ? change.session : undefined)
  if (!sessions.length) return
  // The page may be behind: an item it never showed stays, and so does one a card or a child's item has come to.
  const shown = one ? [change] : change.items ?? []
  const lines = shown.length ? needsHeld().filter(n => clearsItem(n, shown)) : []
  if (one && !lines.length) return
  for (const s of sessions) {
    markItemsDismissed(s, lines.filter(n => n.session?.sessionId === s.sessionId))
    // With nothing else waiting, a card included, its turn closes too.
    if (!one || !waitsOnOperator(s, cardsOf(readCards(nowMs()), s))) markOperatorDismissed(s)
  }
  registry.persist()
}

export async function quietRoute(req: Request, changed: () => void): Promise<Response> {
  const change = quietRequest(await req.json().catch(() => undefined))
  if (!change) return Response.json({ error: 'send {"kind": "later" | "mute" | "unmute" | "done" | "clear" | "clear-item", "thread": "..."}' }, { status: 400 })
  dismiss(change)
  if (change.kind === 'done') answeredLater(change.thread, undefined, true)
  // Later is kept by words: while another line of the chat says these, they stay put off.
  else if (change.kind !== 'clear-item' || !asksStill(change.thread, change.ask)) changeQuiet(change, thread => chatState(thread) === 'ended')
  changed()
  return Response.json({})
}
