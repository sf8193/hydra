// The board, worked out from plain snapshots: every ask once, and each open item under whoever holds its next step, where a parent's item
// that follows a child's thread says what the child says. Pure: app/thread-board.ts takes the snapshots, and every surface reads the answer.

import type { FeedState } from './feed.js'
import { itemAskKey, troubleAskId, type HomeStatus, type ProgressOverview, type SentItem } from './home-board.js'
import { isOpen, isPushedSince, linkOf, normalizeItemKey, openItems, type ItemHolder, type OperatorAskMeta, type ThreadItem } from './items.js'
import type { Phase } from './phases.js'

/** `live`: it runs. An ended session is passed for its name and parent. `guest`: it keeps its own items, and no item can follow it. */
export type BoardMember = {
  sessionId: string; threadId: string; name: string; parentId?: string; live: boolean; guest?: boolean; guestItems?: readonly ThreadItem[]
  /** The items of its `progress`: they follow and are followed, and its own row draws them as `progress` has them. */
  saidItems?: readonly ThreadItem[]
  /** What keeps it from going on, or hydra's own call for attention (`attention`), and since when, ms. */
  trouble?: { kind: HomeStatus | 'attention'; text: string; since: number }
}
/** An open decision card. `case`: the key of the item it is about. `sessionId`: who asked. */
export type BoardChoice = { id: string; threadId: string; sessionId?: string; case?: string; question: string; askedAt: number; url?: string }
/** What a session asks in its `progress`, which has no ids of its own (`saidAskId`). `rev` changes with its words. */
export type BoardSaid = Pick<AskBase, 'askId' | 'rev' | 'text' | 'askedAt' | 'threadId' | 'sessionId' | 'canDone'> & { key?: string; prUrl?: string; contextMsgId?: string }
export type BoardSnapshot = {
  said?: readonly BoardSaid[]
  threads: readonly { threadId: string; items?: readonly ThreadItem[] }[]; sessions: readonly BoardMember[]; decisions?: readonly BoardChoice[]
  /** When each snoozed ask wakes, ms. */
  snoozedUntil?: Readonly<Record<string, number>>; now: number
}

type AskBase = {
  askId: string; rev: number; text: string; askedAt: number
  /** Where it was asked, and by whom; no session when nobody runs there. */
  threadId: string; sessionId?: string; guest?: true
  /** The topmost item it belongs to, when that is not its own. */
  under?: { threadId: string; normKey: string }
  canDone: boolean; canSnooze: boolean
}
type Context = Pick<OperatorAskMeta, 'contextMsgId' | 'contextMsgUrl'>
export type ProjectedAsk = AskBase & (
  | { kind: 'item'; key: string; normKey: string; ask: 'answer' | 'do' } & Context
  | { kind: 'item'; key: string; normKey: string; ask: 'merge'; prUrl: string; askedSha?: string; pushedSince: boolean } & Context
  | { kind: 'said'; key?: string; prUrl?: string; contextMsgId?: string }
  | { kind: 'choice'; key?: string; normKey?: string; url?: string }
  | { kind: 'trouble'; troubleKind: HomeStatus | 'attention' })

/** An open item as drawn. `on`: who has the next step, read down the children it follows. */
export type ProjectedItem = {
  threadId: string; sessionId?: string; guest?: true; key: string; normKey: string; text: string; on: ItemHolder; url?: string; phase?: Phase[]; since: number
  /** The session that has the step, at the end of the chain of those it follows. */
  childChip?: { name: string; threadId: string }
  note?: 'ended'
}
export type ProjectedBoard = {
  /** Oldest first; `activeAsks` leaves out the snoozed. */
  allAsks: ProjectedAsk[]; activeAsks: ProjectedAsk[]
  onYou: ProjectedItem[]; onMe: ProjectedItem[]; onOthers: ProjectedItem[]; notStarted: ProjectedItem[]
  /** The sessions something they asked waits on the operator for. */
  askers: ReadonlySet<string>
}

type Entry = { threadId: string; sessionId?: string; guest?: true; /** One of `saidItems`. */ said?: true; item: ThreadItem }
type Follower = Entry & { item: ThreadItem & { on: Extract<ItemHolder, { kind: 'session' }> } }

const older = (a: Entry, b: Entry): number => a.item.createdAt - b.item.createdAt || a.threadId.localeCompare(b.threadId)
const isFollower = (e: Entry): e is Follower => !e.guest && e.item.on.kind === 'session' && e.item.on.threadId !== e.threadId

/** Which item above each one it belongs to. */
function rollup(entries: readonly Entry[], sessions: readonly BoardMember[]) {
  const byId = new Map(sessions.map(s => [s.sessionId, s]))
  // A live session speaks for its thread over the one that ended there.
  const inThread = new Map([...sessions].filter(s => !s.guest).sort((a, b) => Number(a.live) - Number(b.live)).map(s => [s.threadId, s]))
  const followers = Map.groupBy(entries.filter(isFollower), f => f.item.on.threadId)
  /** The threads above one by authority, nearest first. */
  const above = (threadId: string): string[] => {
    const up = new Set<string>()
    for (let s = byId.get(inThread.get(threadId)?.parentId ?? ''); s && !up.has(s.threadId); s = byId.get(s.parentId ?? '')) up.add(s.threadId)
    return [...up]
  }
  /** Of the items that follow a thread: each parent's first that `fits`, then the topmost parent's, then the oldest. */
  const claimant = (threadId: string, fits: (f: Follower) => boolean): Entry | undefined => {
    const firsts = [...Map.groupBy((followers.get(threadId) ?? []).filter(fits), f => f.threadId).values()].map(fs => fs[0]!)
    if (firsts.length < 2) return firsts[0]
    const order = above(threadId)
    return firsts.sort((a, b) => order.indexOf(b.threadId) - order.indexOf(a.threadId) || older(a, b))[0]
  }
  /** A child's item with the key of the item that follows it is that item. */
  const sameAs = new Map<Entry, Entry>()
  for (const e of entries) { const up = !e.guest && claimant(e.threadId, f => f.item.normKey === e.item.normKey); if (up) sameAs.set(e, up) }
  // Threads that follow each other on one key have no top: the oldest item stands for them all, so none vanishes.
  for (const e of [...sameAs.keys()].sort(older)) {
    const seen = new Set([e])
    let up = sameAs.get(e)
    while (up && !seen.has(up)) { seen.add(up); up = sameAs.get(up) }
    if (up === e) sameAs.delete(e)
  }
  /** The topmost item that what `threadId` asks is under: by key where one matches, else the first that follows the thread. */
  const topOf = (threadId: string, own?: Entry): Entry | undefined => {
    const visited = new Set([threadId])
    let at = own
    for (let t = threadId; ;) {
      const up = (at && sameAs.get(at)) ?? claimant(t, () => true)
      if (!up || visited.has(up.threadId)) break
      visited.add(t = up.threadId); at = up
    }
    while (at && sameAs.has(at)) at = sameAs.get(at)
    return at
  }
  return { sameAs, topOf }
}

/** One PR is asked to be merged once: as a running session's `progress` asks it, whose row draws that whatever else does, else the ask an item above says as its own (`saidAbove`, ask ids), else one under an item above, else the oldest. */
function oncePerPr(asks: readonly ProjectedAsk[], saidAbove: ReadonlySet<string>, running: ReadonlySet<string | undefined>): ProjectedAsk[] {
  const first = new Map<string, ProjectedAsk>(), rank = (a: ProjectedAsk): number => saidAbove.has(a.askId) ? 2 : a.under ? 1 : 0
  for (const a of asks) if (a.kind === 'said' && a.prUrl && running.has(a.sessionId)) first.set(a.prUrl, a)
  for (const a of [...asks].sort((a, b) => rank(b) - rank(a))) if (a.kind === 'item' && a.ask === 'merge' && !first.has(a.prUrl)) first.set(a.prUrl, a)
  return asks.filter(a => a.kind !== 'item' || a.ask !== 'merge' || first.get(a.prUrl) === a)
}

export function projectBoard({ threads, sessions, said = [], decisions = [], snoozedUntil = {}, now }: BoardSnapshot): ProjectedBoard {
  const running = sessions.filter(s => s.live)
  const liveIn = new Map(running.filter(s => !s.guest).map(s => [s.threadId, s])), byName = new Map(running.map(s => [s.name.toLowerCase(), s]))
  const guests = new Set(sessions.filter(s => s.guest).map(s => s.sessionId))
  const entries: Entry[] = [
    ...threads.flatMap(({ threadId, items }) => openItems(items).map(item => ({ threadId, sessionId: liveIn.get(threadId)?.sessionId, item }))),
    ...sessions.flatMap(({ guest, threadId, sessionId, guestItems }) => guest ? openItems(guestItems).map(item => ({ threadId, sessionId, guest, item })) : []),
    ...running.flatMap(({ guest, threadId, sessionId, saidItems = [] }) => guest ? [] : saidItems.map(item => ({ threadId, sessionId, said: true as const, item }))),
  ]
  const saidEntry = new Map(entries.flatMap((e): [string, Entry][] => e.said && e.item.on.kind === 'operator' ? [[e.item.on.askId, e]] : []))
  const { sameAs, topOf } = rollup(entries, sessions)
  const placed = (threadId: string, sessionId: string | undefined, own?: Entry): Pick<AskBase, 'threadId' | 'sessionId' | 'guest' | 'under'> => {
    const top = sessionId && guests.has(sessionId) ? undefined : topOf(threadId, own)
    return { threadId, ...(sessionId && { sessionId }), ...(sessionId && guests.has(sessionId) && { guest: true as const }), ...(top && top !== own && { under: { threadId: top.threadId, normKey: top.item.normKey } }) }
  }

  /** Whether an item above draws this one; one of `saidItems` draws only itself. */
  const drawnAbove = (e: Entry): boolean => { const up = sameAs.get(e); return !!up && (!up.said || drawnAbove(up)) }
  const saidAbove = new Set([...sameAs.keys()].filter(drawnAbove).flatMap(({ item: { on } }) => on.kind === 'operator' ? [on.askId] : []))
  // An item whose card is open is that card's to answer: a guest's card its own, never its host's.
  const caseOf = (by: { threadId: string; sessionId?: string }, key: string): string => `${guests.has(by.sessionId ?? '') ? by.sessionId : by.threadId}\n${normalizeItemKey(key)}`
  const carded = new Set(decisions.flatMap(d => d.case ? caseOf(d, d.case) : []))
  const isCarded = (by: { threadId: string; sessionId?: string }, key: string | undefined): boolean => key !== undefined && carded.has(caseOf(by, key))
  const allAsks = oncePerPr([
    ...entries.flatMap((e): ProjectedAsk[] => {
      const { key, normKey, rev, text, on } = e.item
      if (on.kind !== 'operator' || e.said) return []
      const base = { kind: 'item' as const, key, normKey, rev, text: text || key, askId: on.askId, askedAt: on.askedAt, ...placed(e.threadId, e.sessionId, e), ...(on.contextMsgId && { contextMsgId: on.contextMsgId }), ...(on.contextMsgUrl && { contextMsgUrl: on.contextMsgUrl }), canSnooze: true }
      return [on.ask === 'merge' ? { ...base, ask: on.ask, prUrl: on.prUrl, ...(on.askedSha && { askedSha: on.askedSha }), pushedSince: isPushedSince(e.item), canDone: false } : { ...base, ask: on.ask, canDone: on.ask === 'do' && !isCarded(e, key) }]
    }),
    ...said.map((s): ProjectedAsk => ({ ...s, kind: 'said', ...placed(s.threadId, s.sessionId, saidEntry.get(s.askId)), canDone: s.canDone && !isCarded(s, s.key), canSnooze: true })),
    ...decisions.map((d): ProjectedAsk => {
      const normKey = d.case && normalizeItemKey(d.case)
      const about = entries.find(e => !e.guest && e.threadId === d.threadId && e.item.normKey === normKey)
      return { kind: 'choice', askId: d.id, rev: 1, text: d.question, askedAt: d.askedAt, ...placed(d.threadId, d.sessionId, about), ...(d.case && { key: d.case, normKey }), ...(d.url && { url: d.url }), canDone: false, canSnooze: true }
    }),
    ...sessions.flatMap(({ sessionId, threadId, trouble: t }): ProjectedAsk[] => t ? [{ kind: 'trouble', troubleKind: t.kind, askId: troubleAskId(sessionId, t.kind), rev: t.since, text: t.text, askedAt: t.since, ...placed(threadId, sessionId), canDone: t.kind === 'attention', canSnooze: false }] : []),
  ].sort((a, b) => a.askedAt - b.askedAt || a.askId.localeCompare(b.askId)), saidAbove, new Set(running.map(s => s.sessionId)))

  const asked = new Set(allAsks.map(a => a.askId)), childOf = new Map([...sameAs].map(([child, parent]) => [parent, child]))
  const groups: Pick<ProjectedBoard, 'onYou' | 'onMe' | 'onOthers' | 'notStarted'> = { onYou: [], onMe: [], onOthers: [], notStarted: [] }
  for (const e of entries) {
    if (e.said || drawnAbove(e)) continue
    let said = e, via = e.item.on
    for (let down = childOf.get(e); down; down = childOf.get(down)) {
      const to = down.item.on.kind === 'session' ? down.item.on : undefined
      if (to?.threadId === e.threadId) break   // round a cycle, back to itself
      said = down; via = to ?? via
    }
    // Another ask for the same PR stands for this one: an item that only follows it stays, on the child.
    const unasked = said.item.on.kind === 'operator' && !asked.has(said.item.on.askId)
    if (unasked && said === e) continue
    if (unasked) said = e
    const on = unasked ? via : said.item.on, holder = on.kind === 'outside' ? byName.get(on.name.toLowerCase()) : undefined
    const chip = holder ? { name: holder.name, threadId: holder.threadId } : via.kind === 'session' ? { name: liveIn.get(via.threadId)?.name ?? via.name, threadId: via.threadId } : undefined
    const url = linkOf(said.item) ?? linkOf(e.item), phase = said.item.phase ?? e.item.phase
    groups[on.kind === 'operator' ? 'onYou' : on.kind === 'queued' ? 'notStarted' : on.kind === 'outside' && !holder ? 'onOthers' : 'onMe'].push({
      threadId: e.threadId, ...(e.sessionId && { sessionId: e.sessionId }), ...(e.guest && { guest: e.guest }), key: e.item.key, normKey: e.item.normKey, text: said.item.text || e.item.text,
      on, ...(url && { url }), ...(phase && { phase }), since: on.kind === 'operator' ? on.askedAt : said.item.createdAt, ...(chip && { childChip: chip }),
      ...(on.kind !== 'outside' && via.kind === 'session' && !liveIn.has(via.threadId) && { note: 'ended' }),
    })
  }
  for (const g of Object.values(groups)) g.sort((a, b) => a.since - b.since)
  return { allAsks, activeAsks: allAsks.filter(a => !a.canSnooze || (snoozedUntil[a.askId] ?? 0) <= now), ...groups, askers: new Set(allAsks.flatMap(a => a.sessionId ?? [])) }
}

/** A session's own open items, with no child's word in them: what a feed and the progress log compare. */
export const ownLines = (threadId: string, items: readonly ThreadItem[] | undefined): ProjectedItem[] => openItems(items).map(i => {
  const url = linkOf(i)
  return { threadId, key: i.key, normKey: i.normKey, text: i.text, on: i.on, ...(url && { url }), ...(i.phase && { phase: i.phase }), since: i.on.kind === 'operator' ? i.on.askedAt : i.createdAt }
})

/** A line as an overview item, which the boards, lists, feeds and log that also read `progress` draw. `follows`: its child speaks by `progress`, so the item takes that turn. */
function sentItem({ key, text, on, url, phase, since, childChip, note }: ProjectedItem, follows: boolean): SentItem {
  // A step held by a live session is given that session's chip where it is drawn (itemsOf).
  const builder = on.kind === 'outside' ? undefined : childChip?.name ?? (on.kind === 'session' ? on.name : undefined)
  const holder = on.kind === 'operator' ? 'you' : on.kind === 'outside' ? { external: on.name } : on.kind === 'session' && follows ? undefined : 'me'
  return {
    key, move: text || key, since, seen: since, ...(on.kind === 'operator' && { askId: on.askId }), ...(phase && { phase }), ...(url && (on.kind === 'operator' ? { moveUrl: url } : { url })), ...(note && { label: note }),
    ...(on.kind === 'queued' ? { notStarted: true as const } : { ...(builder && { builder }), ...(holder && { holder }) }),
  }
}

/** Whether one of a session's own items stands in place of what its `progress` has by that key: unless it ended before `progress` had that one. */
export const replacedBy = (own: readonly ThreadItem[], i: SentItem): boolean => own.some(o => o.normKey === normalizeItemKey(i.key) && (isOpen(o) || o.updatedAt >= i.seen))

/** `p` with these lines among its overview's items. `own`: the session's items, each in place of the one `p` has by that key (replacedBy). */
export function withLines<P extends FeedState>(p: P, lines: readonly ProjectedItem[], own: readonly ThreadItem[], follows: (line: ProjectedItem) => boolean = () => true): P & { overview?: ProgressOverview } {
  const was: Partial<ProgressOverview> | undefined = p.overview
  if (!lines.length && !was) return p as P & { overview?: ProgressOverview }
  const sent = lines.map(l => ({ l, item: sentItem(l, follows(l)) }))
  const askUrls = Object.fromEntries(sent.flatMap(({ l, item }) => l.on.kind === 'operator' && l.on.contextMsgUrl ? [[itemAskKey(item.key, item.move), l.on.contextMsgUrl]] : []))
  // `at`: as old as can be, so a `needs_you` line sent with no overview still stands beside these.
  return { ...p, askUrls: { ...p.askUrls, ...askUrls }, overview: { at: 0, ...was, items: [...sent.map(s => s.item), ...(was?.items ?? []).filter(i => !replacedBy(own, i))] } }
}
