// POST /api/quiet: Later and Mute.

import { changeQuiet } from '../infra/web-quiet.js'
import { nowMs } from '../shared/clock.js'
import { isWebThread } from '../shared/specialist-name.js'
import type { QuietRequest } from '../shared/web-api.js'
import { chatState } from './web-sessions.js'

/** The furthest ahead a time may be; past it a question would be as good as gone. */
const AHEAD_MS = 7 * 24 * 3600_000

/** Outside input: a request body as a change, or undefined. */
export function quietRequest(body: unknown, now = nowMs()): QuietRequest | undefined {
  const { kind, thread, asks, until } = (body ?? {}) as { kind?: unknown; thread?: unknown; asks?: unknown; until?: unknown }
  if (typeof thread !== 'string' || !isWebThread(thread)) return undefined
  const time = typeof until === 'number' && Number.isFinite(until) && until <= now + AHEAD_MS ? until : undefined
  if (kind === 'unmute') return { kind, thread }
  if (kind === 'mute' && (until === null || (time !== undefined && time > now))) return { kind, thread, until: until === null ? null : time! }
  if (kind === 'later' && time !== undefined && Array.isArray(asks) && asks.every(a => typeof a === 'string')) return { kind, thread, asks, until: time }
  return undefined
}

export async function quietRoute(req: Request, changed: () => void): Promise<Response> {
  const change = quietRequest(await req.json().catch(() => undefined))
  if (!change) return Response.json({ error: 'send {"kind": "later" | "mute" | "unmute", "thread": "..."}' }, { status: 400 })
  changeQuiet(change, thread => chatState(thread) === 'ended')
  changed()
  return Response.json({})
}
