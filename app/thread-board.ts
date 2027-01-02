// The board of what the stores hold now (shared/project-board.ts), and what one session says of its work, whether it says it with items or with `progress`.

import type { Asked } from '../infra/decision-log.js'
import { answeredAt, homeTroubleLabel, needsOperator, openNeed, standingProgress } from '../infra/home-status.js'
import { transport } from '../sessions/bridge-transport.js'
import { occupied } from '../sessions/occupancy.js'
import { authorityId, registry, sessionItemsOf, threadRegistry, type SessionInfo, type SessionProgress, type ThreadMetadata } from '../sessions/registry.js'
import { occupancy } from '../sessions/session-reachability.js'
import { confirmedStuckState } from './pane-probe.js'
import { saidAsks, saidItems } from './legacy-progress-adapter.js'
import { readCards } from './open-cards.js'
import { nowMs } from '../shared/clock.js'
import type { FeedState } from '../shared/feed.js'
import { isOpen, openItems, type ThreadItem } from '../shared/items.js'
import { ownLines, projectBoard, withLines, type BoardMember, type BoardSnapshot, type ProjectedAsk, type ProjectedBoard, type ProjectedItem } from '../shared/project-board.js'

/** Whether it runs, asking tmux where it is not connected. */
export const runs = (s: SessionInfo): boolean => occupied(occupancy(s))
/** Which sessions run as far as hydra holds in memory (connected, or not closed in thread history), for a board that may not wait on tmux. */
export function heldLive(): (s: SessionInfo) => boolean {
  const ended = new Set([...threadRegistry.values()].flatMap(t => t.sessionHistory.filter(h => h.endedAt != null).map(h => h.sessionId)))
  return s => transport.has(s.sessionId) || !ended.has(s.sessionId)
}

/** What keeps a session from going on, as far as hydra holds without reading its screen, or hydra's own call for the operator. */
function troubleOf(s: SessionInfo): BoardMember['trouble'] {
  const stuck = confirmedStuckState(s.tmuxName), called = s.attentionAt ?? 0
  return stuck ? { kind: stuck.kind, text: homeTroubleLabel(stuck.kind), since: s.lastActive } : called > answeredAt(s) ? { kind: 'attention', text: 'Needs you', since: called } : undefined
}

function choiceOf(a: Asked): NonNullable<BoardSnapshot['decisions']>[number] {
  const asker = [...registry.values()].find(s => s.threadId === a.thread && s.tmuxName === a.session)
  // An ended guest is in no thread's history, and its items went with it: its card is about none of its host's.
  const itsOwn = asker || threadRegistry.get(a.thread)?.sessionHistory.some(h => h.tmuxName === a.session)
  return { id: a.id, threadId: a.thread, sessionId: asker?.sessionId, question: a.question, askedAt: Date.parse(a.at), ...(a.case && itsOwn && { case: a.case }) }
}

/** Every ask of the operator: items, decision cards, what sessions say with `progress` alone, and trouble. What Done, Later, alerts and the merge card go by. */
export const asksNow = (): ProjectedAsk[] => boardNow(undefined, undefined, {
  decisions: [...readCards(nowMs()).values()].flat().map(choiceOf), troubleOf,
}).allAsks

/** `live`: what counts as running, by default what hydra holds in memory. `include`: the sessions a board of one session's tree is of. Only their items are on it, so what one asks is never under an item that board does not draw. `decisions`: the open cards, which asksNow alone passes: without them `allAsks` has a turn that only says its card again. */
export function boardNow(include: (sessionId: string) => boolean = () => true, live = heldLive(), { troubleOf, ...more }: Pick<BoardSnapshot, 'decisions'> & { troubleOf?: (s: SessionInfo) => BoardMember['trouble'] } = {}): ProjectedBoard {
  const ownerOf = (t: ThreadMetadata): string => registry.getByThread(t.threadId) ?? t.sessionHistory.at(-1)?.sessionId ?? ''
  const threads = [...threadRegistry.values()].filter(t => t.items?.some(isOpen) && include(ownerOf(t)))
  // Nothing to place: no session is asked whether it runs. What one asks with `progress` is its row's to draw; asksNow alone lists it.
  if (!troubleOf && !threads.length && ![...registry.values()].some(s => include(s.sessionId) && s.guestItems?.some(isOpen))) return projectBoard({ threads, sessions: [], now: nowMs() })
  // All of them: the chain of parents goes through sessions that left nothing.
  const ended = [...threadRegistry.values()].flatMap(({ threadId, sessionHistory }) => sessionHistory.filter(h => !registry.get(h.sessionId))
    .map((h): BoardMember => ({ sessionId: h.sessionId, threadId, name: h.tmuxName, ...(h.parentId && { parentId: h.parentId }), live: false })))
  const carded = new Set(more.decisions?.flatMap(d => d.sessionId ?? []))
  const said = new Map([...registry.values()].filter(s => s.progress && include(s.sessionId)).map(s => [s.sessionId, saidAsks(s, carded.has(s.sessionId))]))
  const members = [...registry.values()].map((s): BoardMember => {
    const isLive = live(s), guest = s.sessionType === 'thread_guest', asks = said.get(s.sessionId)
    return {
      sessionId: s.sessionId, threadId: s.threadId, name: s.tmuxName, parentId: authorityId(s) ?? undefined, live: isLive,
      ...(isLive && !guest && asks && { saidItems: saidItems(s, asks) }),
      trouble: troubleOf?.(s),
      ...(guest && { guest, guestItems: include(s.sessionId) ? s.guestItems : undefined }),
    }
  })
  return projectBoard({ ...more, said: [...said.values()].flat(), threads, sessions: [...ended, ...members], now: nowMs() })
}

const linesOf = (b: ProjectedBoard): ProjectedItem[] => [...b.onYou, ...b.onMe, ...b.onOthers, ...b.notStarted]

/** Whether the session has said its work the new way: what it is doing now, or items. */
export const speaksItems = (info: SessionInfo): boolean => info.now !== undefined || sessionItemsOf(info).length > 0

/** The oldest thing the session itself asks of the operator in an item, drawn on its own row or on the parent's item that follows it. */
export const firstAsk = (info: SessionInfo, board?: ProjectedBoard): ProjectedAsk | undefined =>
  openItems(sessionItemsOf(info)).some(i => i.on.kind === 'operator') ? (board ?? boardNow()).allAsks.find(a => a.kind === 'item' && a.sessionId === info.sessionId) : undefined

const silent = (at: number): SessionProgress => ({ inFlight: '', next: '', needsYou: [], at })
/** A running child that says its turn with `progress` alone lends it to the item that follows it. */
const lendsTurn = ({ childChip, note }: ProjectedItem): boolean => { const child = !note && childChip && registry.get(registry.getByThread(childChip.threadId) ?? ''); return !!child && !!child.progress && child.now === undefined && !sessionItemsOf(child).some(isOpen) }

/** What it is doing now, and since when. */
export const doingOf = ({ now, nowSeen, progress: p }: SessionInfo): Pick<Partial<SessionProgress>, 'inFlight' | 'inFlightSeen'> =>
  now !== undefined ? { inFlight: now, inFlightSeen: nowSeen } : p ? { inFlight: p.inFlight, inFlightSeen: p.inFlightSeen } : {}

/** What a session says of its work, as the boards and lists read it: its `progress`, with what it is doing now and its items as the board has them over it. */
export function saidOf(info: SessionInfo, board?: ProjectedBoard): SessionProgress | undefined {
  const p = standingProgress(info)
  if (!speaksItems(info)) return p
  const mine = linesOf(board ?? boardNow()).filter(l => info.sessionType === 'thread_guest' ? l.sessionId === info.sessionId : l.threadId === info.threadId && !l.guest)
  const base = p ?? silent(Math.max(info.nowSeen ?? 0, ...sessionItemsOf(info).map(i => i.updatedAt)))
  return withLines({ ...base, ...doingOf(info) }, mine, sessionItemsOf(info), lendsTurn)
}

/** What a session itself sent, no child's word in it: `progress` with its own `items`. */
export const sentBy = (progress: FeedState | undefined, threadId: string, items: readonly ThreadItem[] | undefined): FeedState | undefined => {
  const lines = ownLines(threadId, items)
  return progress || lines.length ? withLines(progress ?? { next: '' }, lines, items ?? []) : undefined
}

/** The session with its `progress` rid of each item its own items ended or took the place of. */
const withoutReplaced = (info: SessionInfo): SessionInfo => ({ ...info, progress: info.progress && withLines(info.progress, [], sessionItemsOf(info)) })
/** Whether its `progress` still asks something of the operator. */
export const progressAsks = (info: SessionInfo): boolean => openNeed(withoutReplaced(info))
/** Whether the session waits on the operator: in its `progress`, its items, its decision cards (`cards`) or by hydra's own call. */
export const waitsOnOperator = (info: SessionInfo, cards: readonly Asked[], board?: ProjectedBoard): boolean => needsOperator(withoutReplaced(info), cards) || !!firstAsk(info, board)

/** What waits on the operator in items nobody running has on a row: each thread's, as the session that ended there asked it. */
export function endedAsks(board: ProjectedBoard, live: (s: SessionInfo) => boolean): { sessionId: string; name: string; url: string; openLines: false; progress: SessionProgress }[] {
  const left = board.onYou.filter(l => { const s = registry.get(l.sessionId ?? ''); return !s || !live(s) })
  return [...Map.groupBy(left, l => l.sessionId ?? l.threadId).values()].flatMap(lines => {
    const { sessionId, threadId } = lines[0]!, thread = threadRegistry.get(threadId), last = registry.get(sessionId ?? registry.getByThread(threadId) ?? '') ?? thread?.sessionHistory.at(-1)
    return last ? [{ sessionId: last.sessionId, name: last.tmuxName, url: thread?.threadUrl ?? '', openLines: false as const, progress: withLines(silent(0), lines, []) }] : []
  })
}
