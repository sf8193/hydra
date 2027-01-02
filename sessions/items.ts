// The items on a thread's record, and a guest's on its own (shared/items.ts says what one is): the one writer of `ThreadMetadata.items`,
// `SessionInfo.guestItems` and `SessionInfo.now`. A thread's items outlive a restart, a crash, a relaunch and a handoff; a kill by someone withdraws them (app/lifecycle/kill.ts endsItems).

import { randomBytes } from 'crypto'
import { emit } from '../infra/event-bus.js'
import { nowMs } from '../shared/clock.js'
import { applyItemDelta, closeItem, isOpen, mergedPr, pruneTombstones, type AppliedItemDelta, type ClosedItem, type CloseReason, type OperatorAskMeta, type ThreadItem, type WithdrawnItem } from '../shared/items.js'
import { progressField } from '../shared/text.js'
import { killsInProgress } from './kills.js'
import { isAboveThread } from './lineage.js'
import { registry, threadRegistry, type SessionInfo, type ThreadMetadata } from './registry.js'
import { occupancy } from './session-reachability.js'

/** One place items are kept, and who is told of a change there. `sessionId`: the guest whose own they are. */
type Store = { threadId: string; sessionId?: string; items: readonly ThreadItem[]; save: (items: ThreadItem[]) => void }

const guestStore = (info: SessionInfo): Store => ({
  threadId: info.threadId, sessionId: info.sessionId, items: info.guestItems ?? [],
  save: items => { if (items.length) info.guestItems = items; else delete info.guestItems; registry.persist() },
})
const threadStore = (thread: ThreadMetadata): Store => ({
  threadId: thread.threadId, items: thread.items ?? [],
  save: items => { if (items.length) thread.items = items; else delete thread.items; threadRegistry.persist() },
})
const storeOfThread = (threadId: string): Store | undefined => { const thread = threadRegistry.get(threadId); return thread && threadStore(thread) }
const storeOf = (info: SessionInfo): Store | undefined => info.sessionType === 'thread_guest' ? guestStore(info) : storeOfThread(info.threadId)
const allStores = (): Store[] => [...[...threadRegistry.values()].map(threadStore), ...[...registry.values()].filter(s => s.sessionType === 'thread_guest').map(guestStore)]

const placeOf = (s: Store) => ({ threadId: s.threadId, ...(s.sessionId && { sessionId: s.sessionId }) })

/** `ended`: those this write closed or dismissed. */
function write(store: Store, items: ThreadItem[], ended: ThreadItem[] = []): void {
  store.save(items)
  emit('items:changed', placeOf(store))
  if (ended.length) emit('items:closed', { ...placeOf(store), items: ended })
}

/** Closes the store's open items that `match`, and returns them closed. */
function closeIn(store: Store | undefined, match: (i: ThreadItem) => boolean, how: CloseReason, at: number): ClosedItem[] {
  const closed = new Map(store?.items.filter(i => isOpen(i) && match(i)).map(i => [i, closeItem(i, how, at)]))
  if (store && closed.size) write(store, store.items.map(i => closed.get(i) ?? i), [...closed.values()])
  return [...closed.values()]
}

const askOf = (i: ThreadItem): OperatorAskMeta | undefined => i.on.kind === 'operator' ? i.on : undefined

function askMinter(): () => string {
  const used = new Set(allStores().flatMap(s => s.items.map(i => askOf(i)?.askId)))
  return () => {
    let id: string
    do id = `a-${randomBytes(3).toString('hex')}`; while (used.has(id))
    used.add(id)
    return id
  }
}

/** The live session `name` means to `info`: itself, or one under its authority. A guest is nobody's to follow: it has no thread. */
function resolveChild(info: SessionInfo, name: string): { threadId: string; name: string } | undefined {
  const word = name.toLowerCase()
  if (word === info.tmuxName.toLowerCase()) return { threadId: info.threadId, name: info.tmuxName }
  const child = [...registry.values()].find(s => s.tmuxName.toLowerCase() === word && occupancy(s) !== 'dead' && s.sessionType !== 'thread_guest' && isAboveThread(info, s.threadId))
  return child && { threadId: child.threadId, name: child.tmuxName }
}

/** What a session says of its work: `nowText`, what it is doing (null: nothing), and the changes to its items. Refused while it is being killed, whose withdrawal must be the last word. */
export function applySessionItems(
  info: SessionInfo, nowText: string | null, deltas: readonly unknown[], context: { contextMsgId?: string; contextMsgUrl?: string } = {},
): Omit<AppliedItemDelta, 'mergeAsksToRefresh'> | { refused: string } {
  if (killsInProgress.has(info.sessionId)) return { refused: 'the session is being ended' }
  const store = storeOf(info)
  if (!store) return { refused: `thread record not found for ${info.threadId}` }
  const at = nowMs()
  const now = progressField(nowText) || undefined
  const nowChanged = now !== info.now
  if (nowChanged) { info.now = now; info.nowSeen = now ? at : undefined; registry.debouncedPersist() }
  const { mergeAsksToRefresh, ...applied } = applyItemDelta(store.items, deltas, { ...context, now: at, ownThreadId: info.threadId, resolveChild: name => resolveChild(info, name), mintAskId: askMinter() })
  if (applied.changed) write(store, applied.items, applied.ended)
  else if (nowChanged) emit('items:changed', placeOf(store))
  if (mergeAsksToRefresh.length) emit('items:merge-asked', { ...placeOf(store), asks: mergeAsksToRefresh })
  return applied
}

/** An intentional end takes the session's open items with it: a guest's own, never its host's. */
export const withdrawItems = (info: SessionInfo, at: number): WithdrawnItem[] => closeIn(storeOf(info), () => true, 'withdrawn', at)
/** A deleted thread takes the open items in it along, its guests' too, whether or not a session is in it. */
export const withdrawThreadItems = (threadId: string, at: number): WithdrawnItem[] =>
  allStores().filter(s => s.threadId === threadId).flatMap(s => closeIn(s, () => true, 'withdrawn', at))

/** Which of two items with one key a merge of threads keeps: an open ask, then an open item, a dismissed one, a merged one. */
const standing = (i: ThreadItem): number => isOpen(i) ? (askOf(i) ? 4 : 3) : i.life.state === 'dismissed' ? 2 : mergedPr(i) ? 1 : 0

/** The work goes on in another thread (app/thread-kept.ts moveKept): its open and dismissed items go along, and the merged ones, whose PR is not asked for again. */
export function moveItems(fromThreadId: string, toThreadId: string): void {
  const from = threadRegistry.get(fromThreadId), to = threadRegistry.get(toThreadId)
  if (!from?.items?.length || !to || from === to) return
  const moves = (i: ThreadItem): boolean => i.life.state !== 'closed' || !!mergedPr(i)
  if (!from.items.some(moves)) return
  // A PR one of the two saw merged is asked for in neither.
  const merged = new Set([...from.items, ...to.items ?? []].map(mergedPr).filter(pr => pr !== undefined))
  if (merged.size) for (const thread of [from, to]) closeIn(threadStore(thread), i => { const ask = askOf(i); return ask?.ask === 'merge' && merged.has(ask.prUrl) }, 'merged', nowMs())
  const moving = from.items.filter(moves), byKey = new Map((to.items ?? []).map(i => [i.normKey, i]))
  const lostHere: ClosedItem[] = [], lostThere: ClosedItem[] = []
  for (const item of moving) {
    // What followed the thread it now lives in would follow itself.
    const moved: ThreadItem = item.on.kind === 'session' && item.on.threadId === toThreadId ? { ...item, on: { kind: 'me' }, rev: item.rev + 1, updatedAt: nowMs() } : item
    const there = byKey.get(item.normKey)
    const [kept, dropped] = there && standing(there) >= standing(moved) ? [there, moved] : [moved, there]
    byKey.set(item.normKey, kept)
    if (dropped && isOpen(dropped)) (dropped === there ? lostThere : lostHere).push(closeItem(dropped, 'withdrawn', nowMs()))
  }
  process.stderr.write(`daemon: items: moved ${moving.length} from thread ${fromThreadId} to ${toThreadId}\n`)
  write(threadStore(to), pruneTombstones([...byKey.values()], nowMs()), lostThere)
  write(threadStore(from), [], lostHere)
}

/** A crashed guest goes on as `to`: its items go along as they are now, and leave the dead record, where an ask would be open twice. */
export function moveGuestItems(from: SessionInfo, to: SessionInfo): void {
  const items = from.guestItems
  if (!items) return
  delete from.guestItems
  to.guestItems = items
  registry.persist()
  for (const s of [from, to]) emit('items:changed', placeOf(guestStore(s)))
}

const findAsk = (askId: string): { store: Store; item: ThreadItem; ask: OperatorAskMeta } | undefined =>
  allStores().flatMap(store => store.items.flatMap(item => { const ask = askOf(item); return ask?.askId === askId ? [{ store, item, ask }] : [] }))[0]
const replaceIn = ({ store, item }: { store: Store; item: ThreadItem }, next: ThreadItem, ended?: ThreadItem[]): void => write(store, store.items.map(i => i === item ? next : i), ended)

/** Writes the head GitHub gave for a merge ask, unless the ask changed while it was read (moved to another thread, it is the same ask). `observedOnly`: a head seen later, which the ask does not cover. */
export function stampMergeSha(askId: string, expectedRev: number, sha: string, observedOnly: boolean): boolean {
  const at = findAsk(askId)
  if (at?.ask.ask !== 'merge' || !isOpen(at.item) || at.item.rev !== expectedRev) return false
  if (at.ask.headSha === sha && (observedOnly || at.ask.askedSha === sha)) return true
  replaceIn(at, { ...at.item, on: { kind: 'operator', ...at.ask, headSha: sha, ...(!observedOnly && { askedSha: sha }) } })
  return true
}

/** The PR ended on GitHub: closes every open ask to merge it, in any thread or guest. `sessionId`: the guest whose own item it is. */
export const closeItemsByPr = (canonicalUrl: string, how: 'merged' | 'pr_closed', at: number): Array<{ item: ClosedItem; threadId: string; sessionId?: string }> =>
  allStores().flatMap(store => closeIn(store, i => { const ask = askOf(i); return ask?.ask === 'merge' && ask.prUrl === canonicalUrl }, how, at)
    .map(item => ({ item, ...placeOf(store) })))

/** The operator wrote to this session at `at`: answers the questions it had asked by then. */
export const closeAnswerItems = (info: SessionInfo, at: number): ClosedItem[] =>
  closeIn(storeOf(info), i => { const ask = askOf(i); return ask?.ask === 'answer' && ask.askedAt <= at }, 'answered', at)

/** The operator's Done on an ask as they saw it (`expectedRev`). A merge ends on GitHub, never by Done. */
export function dismissItem(askId: string, expectedRev: number, at: number): 'ok' | 'already_closed' | 'stale_rev' | 'not_dismissible' | 'not_found' {
  const found = findAsk(askId)
  if (!found) return 'not_found'
  if (!isOpen(found.item)) return 'already_closed'
  if (found.ask.ask === 'merge') return 'not_dismissible'
  if (found.item.rev !== expectedRev) return 'stale_rev'
  const dismissed: ThreadItem = { ...found.item, updatedAt: at, life: { state: 'dismissed', at } }
  replaceIn(found, dismissed, [dismissed])
  return 'ok'
}
