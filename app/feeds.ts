/**
 * Feeds (`[feeds.<id>]`): when a session's progress moves on, each feed that covers the session posts what changed, a line per item or turn,
 * in the place the operator chose: one channel or thread, or the session's own thread, in the feed's style: every change, or only hand-offs. Off until a feed is declared.
 * What changed is shared/feed.ts; how a line looks is the gateway's (HomeDrawing.change, HomeDrawing.handoff).
 */
import { gateway, PLATFORM } from '../infra/config.js'
import { on } from '../infra/event-bus.js'
import { currentHydraConfig } from '../infra/hydra-config.js'
import { safeSend, tellOnce } from '../infra/util.js'
import { emojiOf, sessionUrl } from '../sessions/anchor-state.js'
import { authorityId, registry, sessionItemsOf, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { actsFor } from '../sessions/specialists.js'
import type { SentItem } from '../shared/home-board.js'
import { isRestricted } from '../shared/policy-record.js'
import { feedChanges, feedHandoffs, type Feed, type FeedChange, type FeedState, type Handoff, type HandoffStyle } from '../shared/feed.js'
import { lineOf } from '../shared/home-layout.js'
import { isOpen, normalizeItemKey } from '../shared/items.js'
import { withLines } from '../shared/project-board.js'
import { ticketUrl } from '../shared/tickets.js'
import { descendants, parentsOf } from './home-scope.js'
import { sentBy } from './thread-board.js'

/** How long a session's changes gather before they are posted: one line then says each item's first and last state, and one that went back says nothing. */
export const FEED_WINDOW_MS = 60_000

/** The sessions whose window is open: the record, and its progress when the window opened. In memory: a daemon that stops inside a window does not post it. */
type Window = { info: SessionInfo; was: FeedState | undefined; timer: ReturnType<typeof setTimeout>; /** Its items that left with no work done, as they last were: withdrawn, or moved to another thread. */ left: SentItem[] }
const open = new Map<string, Window>()
/** The items still on the record, open or with how they ended: none of these has left. */
const onRecord = (info: SessionInfo): Set<string> => new Set(sessionItemsOf(info).filter(i => i.life.state !== 'closed' || i.life.how !== 'withdrawn').map(i => i.normKey))

/**
 * Whether `feed` covers the session: every session; or one that acts for the feed's specialist or is under one that does (at any depth, through ended ones too);
 * or, for `under`, only one under it that does not act for it itself.
 */
export function covers(feed: Feed, info: SessionInfo): boolean {
  if (feed.scope === 'all') return true
  const specialist = 'under' in feed.scope ? feed.scope.under : feed.scope.specialist
  // The session itself last: its window may close after its record is gone.
  const parentOf = parentsOf().set(info.sessionId, authorityId(info))
  const acts = (x: Parameters<typeof actsFor>[0]): boolean => actsFor(x) === specialist
  const roots = new Set([
    ...[...threadRegistry.values()].flatMap(t => t.sessionHistory.filter(h => h.endedAt !== undefined && acts({ ...h, threadId: t.threadId })).map(h => h.sessionId)),
    ...[...registry.values(), info].filter(acts).map(s => s.sessionId),
  ])
  if ('under' in feed.scope && acts(info)) return false
  return descendants(roots, parentOf, [info.sessionId]).size > 0
}

/** Where a feed posts a session's lines on this platform; undefined, said once, when there is no such place here: nothing is then posted for it. */
function addressOf(feed: Feed, info: SessionInfo): string | undefined {
  const { place } = feed
  if (place.kind === 'own') {
    // A session that ended inside its window posts in its thread only while the thread goes on (it, or a successor, is there):
    // a kill that ends the thread archives it, and a post would open it again.
    const holder = registry.getByThread(info.threadId)
    if (!registry.get(info.sessionId) && !(holder && registry.get(holder))) return undefined
    const not = (why: string): undefined => { tellOnce(`feed:${feed.id}:own:${info.sessionId}`, `feeds.${feed.id}: ${info.tmuxName} ${why}; its lines are not posted for this feed`); return undefined }
    // The two refusals below are isPlainWorker (shared/policy-record.ts), split so the log says which.
    // Only a thread's owner has a thread of its own: main has none, and a guest's is its host's.
    if (info.sessionType !== 'thread_owner' || !gateway.isThreadId(info.threadId)) return not(`has no thread of its own on ${PLATFORM}`)
    // A restricted specialist's thread is a conversation with other people: the operator's lines (whose move, the tracker's links) are not theirs to read.
    if (isRestricted(info)) return not('is a restricted specialist, whose thread other people read')
    return info.threadId
  }
  if ((place.platform === undefined || place.platform === PLATFORM) && gateway.isThreadId(place.channel)) return place.channel
  tellOnce(`feed:${feed.id}:${place.channel}`, `feeds.${feed.id}: ${place.channel} is not a channel or thread of ${PLATFORM}; it posts nothing`)
  return undefined
}

/**
 * The changes as the feed's message: a bullet each, the item's fields in the order the board's own line has on this surface.
 * `withChip`: whether an item's line ends with the session's chip; in the session's own thread it says nothing, so it is left out.
 */
function feedText(info: SessionInfo, changes: readonly FeedChange[], withChip: boolean): string | undefined {
  const drawing = gateway.homeDrawing
  if (!drawing) return undefined
  const { home, tickets } = currentHydraConfig()
  const line = lineOf(home?.[drawing.surface], 'tree')
  const chip = { name: info.tmuxName, emoji: emojiOf(info), url: sessionUrl(info) }
  // A line leaves out only the label, of the fields a feed shows (REQUIRED_ITEM_FIELDS): a change of nothing else would then say nothing.
  const said = changes.filter(c => c.holder || c.move || line.includes('label'))
  return said.map(c => {
    const url = c.url ?? (c.turn ? undefined : ticketUrl(c.key, tickets))
    return `- ${drawing.change({ ...c, ...(url ? { url } : {}), ...(c.turn || !withChip ? {} : { chip }) }, line)}`
  }).join('\n')
}

/** The hand-offs as the feed's message: each case a nested list under the session's emoji, its key linking as on the board. */
function handoffText(info: SessionInfo, handoffs: readonly Handoff[], style: HandoffStyle): string | undefined {
  const drawing = gateway.homeDrawing
  if (!drawing || !handoffs.length) return undefined
  const { tickets } = currentHydraConfig()
  return handoffs.map(h => {
    const url = h.url ?? ticketUrl(h.key, tickets)
    return drawing.handoff({ ...h, ...(url ? { url } : {}) }, emojiOf(info), style)
  }).join('\n')
}

/** Closes a session's window: what changed since it opened goes to each feed that covers it, as the config is now, in the feed's style. */
async function post(w: Window): Promise<void> {
  open.delete(w.info.sessionId)
  const feeds = Object.values(currentHydraConfig().feeds ?? {})
  if (!feeds.length) return
  // With nothing left to say, what it had is what changed.
  const said: FeedState = sentBy(w.info.progress, w.info.threadId, sessionItemsOf(w.info)) ?? { next: '' }, items = said.overview?.items ?? []
  const kept = onRecord(w.info)   // one that came back and ended, in this session or the next one of its thread, is told as it ended
  const now = { ...said, overview: { items: [...items, ...w.left.filter(l => !kept.has(normalizeItemKey(l.key)) && !items.some(i => i.key.toLowerCase() === l.key.toLowerCase()))] } }
  // Each is worked out once, and only when a feed of its style needs it. A holder hydra knows as a session is named as one; any other is outside hydra.
  let changes: FeedChange[] | undefined, handoffs: Handoff[] | undefined
  const changesNow = () => changes ??= feedChanges({ name: w.info.tmuxName, url: sessionUrl(w.info) }, w.was, now)
  const handoffsNow = () => handoffs ??= feedHandoffs(w.info.tmuxName, w.was, now, name => !!registry.findByName(name))
  for (const feed of feeds) {
    const at = covers(feed, w.info) ? addressOf(feed, w.info) : undefined
    if (!at) continue
    const text = feed.style.kind === 'handoffs' ? handoffText(w.info, handoffsNow(), feed.style) : changesNow().length ? feedText(w.info, changesNow(), feed.place.kind !== 'own') : undefined
    if (text) await safeSend(at, text, { unfurl: false })
  }
}

/** A session's progress was replaced: opens its window, unless one is open (that one keeps its first state). `items`, the ones the thread's last session left, are part of the first state whenever in the window they come. */
function noteProgress(info: SessionInfo, was: FeedState | undefined, items: FeedState['overview']): void {
  if (!Object.keys(currentHydraConfig().feeds ?? {}).length) return
  const w: Window = open.get(info.sessionId) ?? { info, was, left: [], timer: setTimeout(() => void post(w), FEED_WINDOW_MS) }
  if (items) {
    const had = w.was?.overview?.items ?? [], keys = new Set(had.map(i => normalizeItemKey(i.key)))
    const left = withLines({ next: '', overview: items }, [], sessionItemsOf(info).filter(i => !isOpen(i))).overview?.items ?? []   // not what closed or was dismissed since
    w.was = { next: '', ...w.was, overview: { items: [...had, ...left.filter(i => !keys.has(normalizeItemKey(i.key)))] } }
  }
  open.set(info.sessionId, w)
}

export function bindFeeds(): void {
  on('session:progress-set', ({ info, was, items }) => noteProgress(info, sentBy(was, info.threadId, sessionItemsOf(info)), items), 'feeds: gather what changed for the feeds')
  on('items:changed', ({ threadId, sessionId, was }) => {
    const info = registry.get(sessionId ?? registry.getByThread(threadId) ?? '')
    if (info) noteProgress(info, sentBy(info.progress, threadId, was), undefined)
    // Each open window on these items, one of a session that ended there too. One that comes back leaves the list, and is there as it last was if it leaves once more.
    for (const w of open.values()) {
      if (w.info.threadId !== threadId || (w.info.sessionType === 'thread_guest' ? w.info.sessionId : undefined) !== sessionId) continue
      const kept = onRecord(w.info)
      w.left = [...w.left.filter(i => !kept.has(normalizeItemKey(i.key))), ...sentBy(undefined, threadId, was?.filter(i => !kept.has(i.normKey)))?.overview?.items ?? []]
    }
  }, 'feeds: gather what changed in the items')
}

export function _resetFeedsForTesting(): void {
  for (const w of open.values()) clearTimeout(w.timer)
  open.clear()
}
/** Closes every open window now. */
export const _closeFeedWindowsForTesting = async (): Promise<void> => { for (const w of [...open.values()]) { clearTimeout(w.timer); await post(w) } }
