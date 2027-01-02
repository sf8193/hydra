// Temporary, until every session says its work with items: reads what one says with `progress` as the board reads items, so a parent and a child
// follow each other whichever of the two each speaks. Nothing read here is stored, so what a `progress` drops or changes is so on the next read.

import { emit } from '../infra/event-bus.js'
import { openLines, standingProgress, turnSeenOf, type CardsByThread } from '../infra/home-status.js'
import { readCards } from './open-cards.js'
import { resolveChild } from '../sessions/items.js'
import { registry, sessionItemsOf, type SessionInfo, type SessionProgress } from '../sessions/registry.js'
import { nowMs } from '../shared/clock.js'
import { itemAskKey, lineAskKey, linesAreNeeds, mergePrUrl, needsOf, openItems, saidAskId, turnIsCard, type SentItem } from '../shared/home-board.js'
import { normalizeItemKey, type ItemHolder, type ThreadItem } from '../shared/items.js'
import { prKey } from '../shared/pr-url.js'
import { replacedBy, type BoardSaid } from '../shared/project-board.js'

/** Whether a decision card the session itself asked is open: in its thread, a guest's or its host's is not its own. */
export const hasOwnCard = (info: SessionInfo, cards: CardsByThread): boolean => !!cards.get(info.threadId)?.some(a => a.session === info.tmuxName)

/** Its standing progress, without a turn of "you" that is no ask of its own: one its overview speaks for, or its open card (`hasCard`) said again. */
export function askingTurn(info: SessionInfo, hasCard: boolean): SessionProgress | undefined {
  const p = standingProgress(info)
  return p?.holder === 'you' && (!linesAreNeeds(p) || turnIsCard(p, hasCard)) ? { ...p, holder: undefined } : p
}

/** What a session asks in its `progress` and not in an item: the overview items on the operator, its open `needs_you` lines, and its turn of "you". */
export function saidAsks(info: SessionInfo, hasCard: boolean): BoardSaid[] {
  const p = askingTurn(info, hasCard)
  if (!p) return []
  const own = sessionItemsOf(info), sent = { ...p, askUrls: undefined, ...(p.overview && { overview: { ...p.overview, items: p.overview.items.filter(i => !replacedBy(own, i)) } }) }
  const needs = needsOf({ sessionId: info.sessionId, name: info.tmuxName, url: '', openLines: openLines(info), progress: sent })
  // Behind its lines too: an item of a parent's that follows it asks it by this id.
  const turn = p.holder === 'you' && p.next ? { text: p.next, askId: saidAskId(info.sessionId, p.next), act: p.act, moveUrl: p.nextUrl, since: turnSeenOf(p) } : undefined
  return [...new Map([...needs, ...(turn ? [turn] : [])].map((n): [string, BoardSaid] => {
    const pr = mergePrUrl(n), prUrl = pr && prKey(pr), contextMsgId = p.askIds?.['key' in n && n.key ? itemAskKey(n.key, n.text) : lineAskKey(n.text)]
    return [n.askId!, { threadId: info.threadId, sessionId: info.sessionId, askId: n.askId!, rev: Bun.hash.crc32(n.text), text: n.text, askedAt: n.since, canDone: !prUrl, ...('key' in n && n.key && { key: n.key }), ...(prUrl && { prUrl }), ...(contextMsgId && { contextMsgId }) }]
  })).values()]
}

/** Who holds an overview item's step; undefined for an ask of the operator that is none of `asks`. */
function holderOf(info: SessionInfo, { key, holder, builder, notStarted }: SentItem, asks: readonly BoardSaid[]): ItemHolder | undefined {
  if (notStarted) return { kind: 'queued' }
  const name = typeof holder === 'object' ? holder.external : holder ? undefined : builder
  if (name !== undefined) {
    // Only a builder is followed: someone else's name is theirs, whoever runs under it.
    const child = name.toLowerCase() === builder?.toLowerCase() ? resolveChild(info, name) : undefined
    return !child ? { kind: 'outside', name } : child.threadId === info.threadId ? { kind: 'me' } : { kind: 'session', ...child }
  }
  if (holder !== 'you') return { kind: 'me' }
  const ask = asks.find(a => a.key === key)
  return ask && { kind: 'operator', ...(ask.prUrl ? { ask: 'merge', prUrl: ask.prUrl, askedSha: null } : { ask: 'do' }), askId: ask.askId, askedAt: ask.askedAt, ...(ask.contextMsgId && { contextMsgId: ask.contextMsgId }) }
}

/** The open overview items of a session's `progress`, as items. Its lines and its turn have no key, so they are none: an item that follows the session takes its turn. */
export function saidItems(info: SessionInfo, asks: readonly BoardSaid[]): ThreadItem[] {
  const own = sessionItemsOf(info)
  return openItems(info.progress?.overview).filter(i => !replacedBy(own, i)).flatMap(i => {
    const on = holderOf(info, i, asks), url = on?.kind === 'operator' && on.ask === 'merge' ? undefined : i.moveUrl ?? i.url
    return on ? [{ key: i.key, normKey: normalizeItemKey(i.key), on, text: i.move, ...(i.phase && { phase: i.phase }), ...(url && { url }), rev: 1, createdAt: i.since ?? i.seen, updatedAt: i.seen, life: { state: 'open' as const } }] : []
  })
}

/** Ends what a session said with `progress`, now that it has said its work with items, and tells it what that asked of the operator: it alone knows what still stands. '' with nothing asked. */
export function clearSaid(info: SessionInfo): string {
  if (!info.progress) return ''
  const asks = saidAsks(info, hasOwnCard(info, readCards(nowMs()))).map(a => `"${a.key ? `${a.key}: ` : ''}${a.text}"`)
  // What an item has the key of goes on in that item.
  const { overview, ...said } = standingProgress(info)!, own = sessionItemsOf(info)
  const was = { ...said, ...(overview && { overview: { ...overview, items: openItems(overview).filter(i => !replacedBy(own, i)) } }) }
  const heldSince = Math.max(turnSeenOf(info.progress), info.createdAt)
  delete info.progress
  registry.debouncedPersist()
  emit('session:progress-set', { info, was, heldSince })
  return asks.length ? `your earlier progress is cleared, and with it what it asked the operator: ${asks.join(', ')}. Send again, as an item on "you", each that still stands` : ''
}
