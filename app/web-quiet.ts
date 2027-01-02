// POST /api/quiet: Later, Mute and Done. Later and Done name an ask by its id, so its session may reword it meanwhile.

import { answeredAt, cardsOf, dismissSaid, markOperatorDismissed } from '../infra/home-status.js'
import { on } from '../infra/event-bus.js'
import { changeQuiet, unsnooze } from '../infra/web-quiet.js'
import { nowMs } from '../shared/clock.js'
import { isAttentionAsk, isSaidAsk, isTroubleAsk, saidAskId, saidLinePrefix, troubleAskId } from '../shared/home-board.js'
import { isQuietTime, LATER_MAX_MS } from '../shared/quiet.js'
import { isWebThread } from '../shared/specialist-name.js'
import { dismissItems, isItemAsk } from '../sessions/items.js'
import { registry, type SessionInfo } from '../sessions/registry.js'
import type { DoneTarget, QuietRequest } from '../shared/web-api.js'
import { readCards } from './open-cards.js'
import { asksNow, firstAsk, progressAsks } from './thread-board.js'

const isId = (v: unknown): v is string => typeof v === 'string' && v !== ''
const some = <T>(list: unknown, is: (v: unknown) => v is T): list is [T, ...T[]] => Array.isArray(list) && list.length > 0 && list.every(is)
const isTarget = (v: unknown): v is DoneTarget => { const t = (v ?? {}) as Partial<DoneTarget>; return isId(t.askId) && Number.isFinite(t.rev) }

/** Outside input: a request body as a change, or undefined. A session's trouble is never put off. */
export function quietRequest(body: unknown, now = nowMs()): QuietRequest | undefined {
  const { kind, thread, askIds, until, targets } = (body ?? {}) as Partial<Record<string, unknown>>
  if (kind === 'snooze') return some(askIds, isId) && !askIds.some(isTroubleAsk) && typeof until === 'number' && Number.isFinite(until) && until <= now + LATER_MAX_MS ? { kind, askIds, until } : undefined
  if (kind === 'done') return some(targets, isTarget) ? { kind, targets } : undefined
  if (typeof thread !== 'string' || !isWebThread(thread)) return undefined
  if (kind === 'unmute') return { kind, thread }
  return kind === 'mute' && (until === null || (typeof until === 'number' && isQuietTime(until, now))) ? { kind, thread, until } : undefined
}

const CHANGED = 'It changed since you looked', NOT_DONE = 'This item cannot be cleared with Done'

/** Done on every target, or on none: then why not. Nothing is sent to any session. */
export function dismissAsks(targets: readonly DoneTarget[], now = nowMs()): string | undefined {
  const items: DoneTarget[] = [], others: DoneTarget[] = []
  for (const t of targets) (isItemAsk(t.askId) ? items : others).push(t)
  const asks = new Map(asksNow().map(a => [a.askId, a])), called = new Set<SessionInfo>(), said = new Map<SessionInfo, Set<string>>()
  // A merge, a question, or an item whose card is open: each ends where it is answered.
  if (items.some(t => asks.get(t.askId)?.canDone === false)) return NOT_DONE
  for (const { askId, rev } of others) {
    if (isAttentionAsk(askId)) {
      const info = [...registry.values()].find(s => troubleAskId(s.sessionId, 'attention') === askId)
      // Its session ended, or it was answered: gone already.
      if (!info || (info.attentionAt ?? 0) <= answeredAt(info)) continue
      if (info.attentionAt !== rev) return CHANGED
      // Asked since the call, and the page showed the call alone: closing it would close that unread.
      if ((info.progress?.at ?? 0) >= rev && progressAsks(info)) return CHANGED
      called.add(info)
      continue
    }
    const ask = asks.get(askId)
    if (!ask && isSaidAsk(askId)) {
      // A line is named by its words: gone while its session asks others, it may be one of them, reworded. Else it is done already.
      const lines = saidLinePrefix(askId)
      if (lines && [...asks.keys()].some(id => id.startsWith(lines))) return CHANGED
      continue
    }
    if (!ask?.canDone) return NOT_DONE
    if (ask.rev !== rev) return CHANGED
    const asker = registry.get(ask.sessionId!)!
    said.set(asker, (said.get(asker) ?? new Set()).add(askId))
  }
  // Last of the checks and first of the changes: it clears all of its own or none.
  const done = dismissItems(items.map(t => ({ askId: t.askId, expectedRev: t.rev })), now)
  if (done !== 'ok') return done.failed.some(f => f.why === 'not_dismissible') ? NOT_DONE : CHANGED
  const cards = readCards(now)
  for (const [info, ids] of said) dismissSaid(info, ids, s => progressAsks(s) || !!firstAsk(s) || cardsOf(cards, s).length > 0, now)
  const cleared = new Set([...said.values()].flatMap(ids => [...ids]))
  if (cleared.size) unsnooze(id => cleared.has(id))
  for (const info of called) markOperatorDismissed(info, now)
  if (said.size || called.size) registry.persist()
  return undefined
}

export async function quietRoute(req: Request, changed: () => void): Promise<Response> {
  const change = quietRequest(await req.json().catch(() => undefined))
  if (!change) return Response.json({ error: 'send {"kind": "snooze", "askIds": [...], "until": ms}, {"kind": "done", "targets": [{"askId", "rev"}]} or {"kind": "mute" | "unmute", "thread": "..."}' }, { status: 400 })
  const why = change.kind === 'done' ? dismissAsks(change.targets) : changeQuiet(change)
  if (why) return Response.json({ error: why }, { status: 409 })
  changed()
  return Response.json({})
}

/** An ask that ended is put off no more. What a session said with `progress` alone ends as the operator writes to it, and may be asked again in the same words. */
export function bindWebQuiet(): () => void {
  const offs = [
    on('items:closed', ({ items }) => { const ids = new Set(items.flatMap(i => i.on.kind === 'operator' ? i.on.askId : [])); unsnooze(id => ids.has(id)) }, 'web-quiet: an item that ended is put off no more'),
    on('session:need-answered', ({ sessionId }) => unsnooze(id => id.startsWith(saidAskId(sessionId, ''))), 'web-quiet: what a session asked in its progress was answered'),
  ]
  return () => { for (const off of offs) off() }
}
