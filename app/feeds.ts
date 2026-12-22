/**
 * Feeds (`[feeds.<id>]`): when a session's progress moves on, each feed that covers the session posts what changed, a line per item or turn,
 * in the place the operator chose. Off until a feed is declared. What changed is shared/feed.ts; how a line looks is the gateway's (HomeDrawing.change).
 */
import { gateway, PLATFORM } from '../infra/config.js'
import { on } from '../infra/event-bus.js'
import { currentHydraConfig } from '../infra/hydra-config.js'
import { safeSend, tellOnce } from '../infra/util.js'
import { emojiOf, sessionUrl } from '../sessions/anchor-state.js'
import { authorityId, registry, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { actsFor } from '../sessions/specialists.js'
import { feedChanges, type Feed, type FeedChange, type FeedState } from '../shared/feed.js'
import { lineOf } from '../shared/home-layout.js'
import { ticketUrl } from '../shared/tickets.js'
import { descendants, parentsOf } from './home-scope.js'

/** How long a session's changes gather before they are posted: one line then says each item's first and last state, and one that went back says nothing. */
export const FEED_WINDOW_MS = 60_000

/** The sessions whose window is open: the record, and its progress when the window opened. In memory: a daemon that stops inside a window does not post it. */
type Window = { info: SessionInfo; was: FeedState | undefined; timer: ReturnType<typeof setTimeout> }
const open = new Map<string, Window>()

/** Whether `feed` covers the session: every session, or one that acts for the feed's specialist or is under one that does (at any depth, through ended ones too). */
export function covers(feed: Feed, info: SessionInfo): boolean {
  if (feed.scope === 'all') return true
  const { specialist } = feed.scope
  // The session itself last: its window may close after its record is gone.
  const parentOf = parentsOf().set(info.sessionId, authorityId(info))
  const acts = (x: Parameters<typeof actsFor>[0]): boolean => actsFor(x) === specialist
  const roots = new Set([
    ...[...threadRegistry.values()].flatMap(t => t.sessionHistory.filter(h => h.endedAt !== undefined && acts({ ...h, threadId: t.threadId })).map(h => h.sessionId)),
    ...[...registry.values(), info].filter(acts).map(s => s.sessionId),
  ])
  return descendants(roots, parentOf, [info.sessionId]).size > 0
}

/** Where a feed posts on this platform; undefined, said once, when its place is not one here: nothing is then posted anywhere. */
function channelOf(feed: Feed): string | undefined {
  if ((feed.platform === undefined || feed.platform === PLATFORM) && gateway.isThreadId(feed.channel)) return feed.channel
  tellOnce(`feed:${feed.id}:${feed.channel}`, `feeds.${feed.id}: ${feed.channel} is not a channel or thread of ${PLATFORM}; it posts nothing`)
  return undefined
}

/** The changes as the feed's message: a bullet each, the item's fields in the order the board's own line has on this surface. */
function feedText(info: SessionInfo, changes: readonly FeedChange[]): string | undefined {
  const drawing = gateway.homeDrawing
  if (!drawing) return undefined
  const { home, tickets } = currentHydraConfig()
  const line = lineOf(home?.[drawing.surface], 'tree')
  const chip = { name: info.tmuxName, emoji: emojiOf(info), url: sessionUrl(info) }
  // A line leaves out only the label, of the fields a feed shows (REQUIRED_ITEM_FIELDS): a change of nothing else would then say nothing.
  const said = changes.filter(c => c.holder || c.move || line.includes('label'))
  return said.map(c => {
    const url = c.url ?? (c.turn ? undefined : ticketUrl(c.key, tickets))
    return `- ${drawing.change({ ...c, ...(url ? { url } : {}), ...(c.turn ? {} : { chip }) }, line)}`
  }).join('\n')
}

/** Closes a session's window: what changed since it opened goes to each feed that covers it, as the config is now. */
async function post(w: Window): Promise<void> {
  open.delete(w.info.sessionId)
  const feeds = Object.values(currentHydraConfig().feeds ?? {})
  if (!w.info.progress || !feeds.length) return
  const changes = feedChanges({ name: w.info.tmuxName, url: sessionUrl(w.info) }, w.was, w.info.progress)
  const text = changes.length ? feedText(w.info, changes) : undefined
  if (!text) return
  for (const feed of feeds) {
    const channel = covers(feed, w.info) ? channelOf(feed) : undefined
    if (channel) await safeSend(channel, text, { unfurl: false })
  }
}

/** A session's progress was replaced: opens its window, unless one is open (that one keeps its first state). `items`, the ones the thread's last session left, are part of the first state whenever in the window they come. */
function noteProgress(info: SessionInfo, was: FeedState | undefined, items: FeedState['overview']): void {
  if (!Object.keys(currentHydraConfig().feeds ?? {}).length) return
  const w: Window = open.get(info.sessionId) ?? { info, was, timer: setTimeout(() => void post(w), FEED_WINDOW_MS) }
  if (items) w.was = { next: '', ...w.was, overview: items }
  open.set(info.sessionId, w)
}

export function bindFeeds(): void {
  on('session:progress-set', ({ info, was, items }) => noteProgress(info, was, items), 'feeds: gather what changed for the feeds')
}

export function _resetFeedsForTesting(): void {
  for (const w of open.values()) clearTimeout(w.timer)
  open.clear()
}
/** Closes every open window now. */
export const _closeFeedWindowsForTesting = async (): Promise<void> => { for (const w of [...open.values()]) { clearTimeout(w.timer); await post(w) } }
