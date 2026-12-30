// POST /api/quiet: Later, Mute and Done.

import { markOperatorDismissed } from '../infra/home-status.js'
import { answeredLater, changeQuiet } from '../infra/web-quiet.js'
import { nowMs } from '../shared/clock.js'
import { isWebThread } from '../shared/specialist-name.js'
import { registry } from '../sessions/registry.js'
import { routeThreadId } from '../sessions/thread-route.js'
import type { QuietRequest } from '../shared/web-api.js'
import { chatState } from './web-sessions.js'

/** The furthest ahead a time may be; past it a question would be as good as gone. */
const AHEAD_MS = 7 * 24 * 3600_000

/** Outside input: a request body as a change, or undefined. */
export function quietRequest(body: unknown, now = nowMs()): QuietRequest | undefined {
  const { kind, thread, asks, until, session, last } = (body ?? {}) as { kind?: unknown; thread?: unknown; asks?: unknown; until?: unknown; session?: unknown; last?: unknown }
  if (typeof thread !== 'string' || !isWebThread(thread)) return undefined
  const time = typeof until === 'number' && Number.isFinite(until) && until <= now + AHEAD_MS ? until : undefined
  if (kind === 'clear') {
    if (!Array.isArray(asks) || asks.length === 0 || !asks.every(a => typeof a === 'string')) return undefined
    if (typeof session !== 'string' || !session || (last !== undefined && last !== true)) return undefined
    return { kind, thread, session, asks: asks as [string, ...string[]], ...(last && { last }) }
  }
  if (kind === 'unmute') return { kind, thread }
  if (kind === 'done') return { kind, thread }
  if (kind === 'mute' && (until === null || (time !== undefined && time > now))) return { kind, thread, until: until === null ? null : time! }
  if (kind === 'later' && time !== undefined && Array.isArray(asks) && asks.every(a => typeof a === 'string')) return { kind, thread, asks, until: time }
  return undefined
}

/** What waits on the operator in a chat is cleared, and no session is sent anything. */
function dismiss(thread: string, session?: string): void {
  const sessions = [...registry.values()].filter(s => (routeThreadId(s) ?? s.threadId) === thread && (!session || s.sessionId === session))
  for (const s of sessions) markOperatorDismissed(s, nowMs())
  if (sessions.length) registry.persist()
}

export async function quietRoute(req: Request, changed: () => void): Promise<Response> {
  const change = quietRequest(await req.json().catch(() => undefined))
  if (!change) return Response.json({ error: 'send {"kind": "later" | "mute" | "unmute" | "done" | "clear", "thread": "..."}' }, { status: 400 })
  if (change.kind === 'done') {
    dismiss(change.thread)
    answeredLater(change.thread, undefined, true)
  } else {
    if (change.kind === 'clear' && change.last) dismiss(change.thread, change.session)
    changeQuiet(change, thread => chatState(thread) === 'ended')
  }
  changed()
  return Response.json({})
}
