// The items on a thread's record, and a guest's on its own (shared/items.ts says what one is): the one writer of `ThreadMetadata.items`,
// `SessionInfo.guestItems` and `SessionInfo.now`. A thread's items outlive a restart, a crash, a relaunch and a handoff; a kill by someone withdraws them (app/lifecycle/kill.ts endsItems).

import { randomBytes } from 'crypto'
import { emit } from '../infra/event-bus.js'
import { nowMs } from '../shared/clock.js'
import { applyItemDelta, closeItem, isOpen, mergedPr, pruneTombstones, type AppliedItemDelta, type ClosedItem, type CloseReason, type MergeAskRef, type OperatorAskMeta, type ThreadItem, type WithdrawnItem } from '../shared/items.js'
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

/** `ended`: those this write closed or dismissed. `messageId`: the message that answered them. */
function write(store: Store, items: ThreadItem[], ended: ThreadItem[] = [], messageId?: string): void {
  store.save(items)
  emit('items:changed', { ...placeOf(store), was: store.items })
  if (ended.length) emit('items:closed', { ...placeOf(store), items: ended, ...(messageId && { messageId }) })
}

/** Ends the store's open items that `match` in one write, and returns them as `end` left them. */
function endIn<T extends ThreadItem>(store: Store | undefined, match: (i: ThreadItem) => boolean, end: (i: ThreadItem) => T, messageId?: string): T[] {
  const ended = new Map(store?.items.filter(i => isOpen(i) && match(i)).map(i => [i, end(i)]))
  if (store && ended.size) write(store, store.items.map(i => ended.get(i) ?? i), [...ended.values()], messageId)
  return [...ended.values()]
}
const closeIn = (store: Store | undefined, match: (i: ThreadItem) => boolean, how: CloseReason, at: number, messageId?: string): ClosedItem[] => endIn(store, match, i => closeItem(i, how, at), messageId)

/** Whether a PR is known to have merged. The record of it is a connector's, a tier above: app/item-closers.ts hands it in. */
let isMergedPr: (canonicalPrUrl: string) => boolean = () => false
export const setMergedPrLookup = (lookup: (canonicalPrUrl: string) => boolean): void => { isMergedPr = lookup }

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
export function resolveChild(info: SessionInfo, name: string): { threadId: string; name: string } | undefined {
  const word = name.toLowerCase()
  if (word === info.tmuxName.toLowerCase()) return { threadId: info.threadId, name: info.tmuxName }
  const child = [...registry.values()].find(s => s.tmuxName.toLowerCase() === word && occupancy(s) !== 'dead' && s.sessionType !== 'thread_guest' && isAboveThread(info, s.threadId))
  return child && { threadId: child.threadId, name: child.tmuxName }
}

/** It says what it does with `progress` again (app/progress.ts): the older `now` no longer stands before that. */
export function dropNow(info: SessionInfo): void { delete info.now; delete info.nowSeen }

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
  const { mergeAsksToRefresh, ...applied } = applyItemDelta(store.items, deltas, { ...context, now: at, ownThreadId: info.threadId, resolveChild: name => resolveChild(info, name), mintAskId: askMinter(), isMergedPr })
  if (applied.accepted) { info.itemsSaidAt = at; registry.debouncedPersist() }
  if (applied.changed) write(store, applied.items, applied.ended)
  else if (nowChanged) emit('items:changed', { ...placeOf(store), was: store.items })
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

/** What followed a thread whose work goes on in another follows it there; an item of that other thread is then its own. */
function followThere(fromThreadId: string, toThreadId: string): void {
  if (fromThreadId === toThreadId || !threadRegistry.has(toThreadId)) return
  const follows = (i: ThreadItem): i is ThreadItem & { on: { kind: 'session' } } => isOpen(i) && i.on.kind === 'session' && i.on.threadId === fromThreadId
  for (const s of allStores()) if (s.items.some(follows)) write(s, s.items.map((i): ThreadItem => !follows(i) ? i
    : s.threadId === toThreadId ? { ...i, on: { kind: 'me' }, rev: i.rev + 1, updatedAt: nowMs() } : { ...i, on: { ...i.on, threadId: toThreadId } }))
}

/** Items brought from another daemon (`hydra move`) into a thread made for them: an ask gets an id of this daemon's, and an item that followed a thread not here waits on that name. */
export function adoptItems(threadId: string, items: readonly ThreadItem[]): void {
  const store = storeOfThread(threadId)
  if (!store || !items.length) return
  const mint = askMinter()
  const here = items.map(({ on, ...i }): ThreadItem => ({ ...i, on: on.kind === 'operator' ? { ...on, askId: mint() } : on.kind === 'session' && !threadRegistry.has(on.threadId) ? { kind: 'outside', name: on.name } : on }))
  write(store, here)
  const asks = here.flatMap(i => isOpen(i) && i.on.kind === 'operator' && i.on.ask === 'merge' ? [{ askId: i.on.askId, rev: i.rev, prUrl: i.on.prUrl }] : [])
  if (asks.length) emit('items:merge-asked', { ...placeOf(store), asks })
}

/** The work goes on in another thread (app/thread-kept.ts moveKept): its open and dismissed items go along, and the merged ones, whose PR is not asked for again. */
export function moveItems(fromThreadId: string, toThreadId: string): void {
  followThere(fromThreadId, toThreadId)
  const from = threadRegistry.get(fromThreadId), to = threadRegistry.get(toThreadId)
  if (!from?.items?.length || !to || from === to) return
  const moves = (i: ThreadItem): boolean => i.life.state !== 'closed' || !!mergedPr(i)
  if (!from.items.some(moves)) return
  // A PR known to have merged, or that one of the two saw merge, is asked for in neither.
  const merged = new Set([...from.items, ...to.items ?? []].map(mergedPr).filter(pr => pr !== undefined))
  for (const thread of [from, to]) closeIn(threadStore(thread), i => { const ask = askOf(i); return ask?.ask === 'merge' && (merged.has(ask.prUrl) || isMergedPr(ask.prUrl)) }, 'merged', nowMs())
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
  // The same guest goes on, so what it had before is what it has: nothing opened, and nothing ended.
  emit('items:changed', { ...placeOf(guestStore(to)), was: items })
}

const findAsk = (askId: string): { store: Store; item: ThreadItem; ask: OperatorAskMeta } | undefined =>
  allStores().flatMap(store => store.items.flatMap(item => { const ask = askOf(item); return ask?.askId === askId ? [{ store, item, ask }] : [] }))[0]

/** Whether an item, open or ended, has this ask. */
export const isItemAsk = (askId: string): boolean => !!findAsk(askId)

export type OpenMergeAsk = MergeAskRef & { threadId: string; sessionId?: string }
/** The open asks to merge a PR, in any thread or guest. `threadId`: the thread of the session that asked; `sessionId`: the guest that did. */
export const openMergeAsks = (): OpenMergeAsk[] => allStores().flatMap(s => s.items.flatMap(i => {
  const ask = askOf(i)
  return isOpen(i) && ask?.ask === 'merge' ? [{ askId: ask.askId, rev: i.rev, prUrl: ask.prUrl, ...placeOf(s) }] : []
}))

/**
 * Writes the head GitHub gave for a merge ask, unless the ask changed while it was read (moved to another thread, it is the same ask).
 * `observedOnly`: a head seen later, which the ask does not cover. `fetchedAt`: when GitHub was asked, so an answer that took longer than a
 * newer one never takes the newest head back; the ask still covers the head its own read gave.
 */
export function stampMergeSha(askId: string, expectedRev: number, sha: string, observedOnly: boolean, fetchedAt = nowMs()): boolean {
  const at = findAsk(askId)
  if (at?.ask.ask !== 'merge' || !isOpen(at.item) || at.item.rev !== expectedRev) return false
  const { store, item, ask } = at
  const covers = !observedOnly && ask.askedSha === null, newer = ask.headSha !== sha && (fetchedAt > (ask.headShaAt ?? -1) || (observedOnly && fetchedAt === ask.headShaAt))
  if (!covers && !newer) return true
  const on = { kind: 'operator' as const, ...ask, ...(newer && { headSha: sha, headShaAt: fetchedAt }), ...(covers && { askedSha: sha }) }
  write(store, store.items.map(i => i === item ? { ...item, on } : i))
  return true
}

/** The PR ended on GitHub: closes every open ask to merge it, in any thread or guest; one made after a close was seen may be for the PR opened again. `sessionId`: the guest whose own item it is. */
export const closeItemsByPr = (canonicalUrl: string, how: 'merged' | 'pr_closed', at: number): Array<{ item: ClosedItem; threadId: string; sessionId?: string }> =>
  allStores().flatMap(store => closeIn(store, i => { const ask = askOf(i); return ask?.ask === 'merge' && ask.prUrl === canonicalUrl && (how === 'merged' || ask.askedAt <= at) }, how, at)
    .map(item => ({ item, ...placeOf(store) })))

/** The operator wrote to this session at `at`, in `messageId`: answers the questions it had asked by then. */
export const closeAnswerItems = (info: SessionInfo, at: number, messageId?: string): ClosedItem[] =>
  closeIn(storeOf(info), i => { const ask = askOf(i); return ask?.ask === 'answer' && ask.askedAt <= at }, 'answered', at, messageId)

export type DoneRefusal = 'stale_rev' | 'not_dismissible' | 'not_found'
/** Why Done cannot end this ask as the operator saw it (`expectedRev`). A merge ends on GitHub and a question by its answer, never by Done. */
function doneRefusal(found: ReturnType<typeof findAsk>, expectedRev: number): DoneRefusal | 'already_closed' | undefined {
  return !found ? 'not_found' : !isOpen(found.item) ? 'already_closed' : found.ask.ask !== 'do' ? 'not_dismissible' : found.item.rev !== expectedRev ? 'stale_rev' : undefined
}

const dismissedAt = (at: number) => (i: ThreadItem): ThreadItem => ({ ...i, updatedAt: at, life: { state: 'dismissed', at } })

/** The operator's Done on several asks at once: all of them, or none when one is refused. One that has ended already is no refusal. */
export function dismissItems(targets: readonly { askId: string; expectedRev: number }[], at: number): 'ok' | { failed: { askId: string; why: DoneRefusal }[] } {
  const failed = targets.flatMap(({ askId, expectedRev }) => { const why = doneRefusal(findAsk(askId), expectedRev); return why && why !== 'already_closed' ? [{ askId, why }] : [] })
  if (failed.length) return { failed }
  const ids = new Set(targets.map(t => t.askId))
  for (const store of allStores()) endIn(store, i => ids.has(askOf(i)?.askId ?? ''), dismissedAt(at))
  return 'ok'
}

export function dismissItem(askId: string, expectedRev: number, at: number): 'ok' | 'already_closed' | DoneRefusal {
  const found = findAsk(askId), why = doneRefusal(found, expectedRev)
  if (!why) endIn(found?.store, i => i === found?.item, dismissedAt(at))
  return why ?? 'ok'
}
