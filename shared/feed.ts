/**
 * A feed: the changes of sessions' state, posted as lines in one place (`[feeds.<id>]`). This is its pure half: what a feed is, and what changed
 * between two progresses of one session. A gateway draws a change as a line (HomeDrawing.change) in the board's own fields (shared/home-layout.ts).
 */
import type { BoardChip, OverviewHolder, ProgressOverview, SentItem } from './home-board.js'

/** Where a feed's lines go: one channel or thread (`platform` when the place named one), or each covered session's own thread (`place = "own"`). */
export type FeedPlace = { kind: 'channel'; channel: string; platform?: string } | { kind: 'own' }
/** Whose changes a feed posts: every session's; one specialist's sessions and the sessions under them (`specialist:<name>`); or only the sessions under them (`under:<name>`), never its own. */
export type FeedScope = 'all' | { specialist: string } | { under: string }
/** `[feeds.<id>]`: where its lines go, and whose changes they are. */
export type Feed = { id: string; place: FeedPlace; scope: FeedScope }

/** One side of a change of holder: whose move it was or is, or that the item was not there (`new` before it, `removed` after it). */
export type HolderSide = OverviewHolder | 'new' | 'removed'
/** What changed from one value to another. `from` is absent when there was none, `to` when there is none now. */
export type Delta<T> = { from?: T; to?: T }

/** One line of a feed: an item, or a session's own turn (`turn`: its key is the session, so its line has no chip). Only what changed is set, apart from what names it. */
export type FeedChange = {
  key: string
  url?: string
  name?: string
  turn?: true
  holder?: Delta<HolderSide>
  label?: Delta<string>
  move?: Delta<string>
  /** Where the move is done now. */
  moveUrl?: string
  /** The session whose item it is. */
  chip?: BoardChip
}

/** What a feed reads of a session's progress. */
export type FeedState = { holder?: OverviewHolder; next: string; nextUrl?: string; overview?: Pick<ProgressOverview, 'items'> }

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
const delta = <T>(from: T | undefined, to: T | undefined): Delta<T> | undefined => same(from, to) ? undefined : { ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) }
/** Whose an item is. One that names a builder and no holder follows that session, whose own changes are that session's lines. */
const holderOf = (i: SentItem): OverviewHolder => i.holder ?? { external: i.builder! }
/** The board's identity of an item, its key and holder. */
const identity = (i: SentItem): string => JSON.stringify([i.key.toLowerCase(), i.holder ?? null])
/** The items the board draws: the first of any that share an identity. */
const drawn = (o: FeedState['overview']): SentItem[] => (o?.items ?? []).filter((i, n, all) => all.findIndex(x => identity(x) === identity(i)) === n)

/** Two items as one line, or undefined when nothing a feed shows changed. */
function itemChange(was: SentItem | undefined, now: SentItem | undefined): FeedChange | undefined {
  const i = (now ?? was)!
  const holder = delta<HolderSide>(was ? holderOf(was) : 'new', now ? holderOf(now) : 'removed')
  // An item that is gone says only that: its last label and move are no longer true.
  const label = now && delta(was?.label, now.label)
  const move = now && delta(was?.move, now.move)
  if (!holder && !label && !move) return undefined
  return { key: i.key, ...(i.url ? { url: i.url } : {}), ...(i.name ? { name: i.name } : {}), ...(holder ? { holder } : {}), ...(label ? { label } : {}), ...(move ? { move } : {}), ...(move && now?.moveUrl ? { moveUrl: now.moveUrl } : {}) }
}

/**
 * What changed from `was` to `now`, the session's own turn first, then its items in the order it sent them, then those it no longer sends.
 * An item is matched by its key and holder; one left over on each side with the same key is that item changing hands.
 * Undefined `was`: the session had said nothing, so all it says is new. Equal ends give no change, whatever came between.
 */
export function feedChanges(session: { name: string; url: string }, was: FeedState | undefined, now: FeedState): FeedChange[] {
  const holder = delta<HolderSide>(was?.holder, now.holder)
  const next = delta(was?.next || undefined, now.next || undefined)
  const turn: FeedChange[] = holder || next ? [{ key: session.name, url: session.url, turn: true, ...(holder ? { holder } : {}), ...(next ? { move: next } : {}), ...(next && now.nextUrl ? { moveUrl: now.nextUrl } : {}) }] : []
  const after = drawn(now.overview)
  const left = drawn(was?.overview)
  const take = (match: (i: SentItem) => boolean): SentItem | undefined => { const n = left.findIndex(match); return n < 0 ? undefined : left.splice(n, 1)[0] }
  // Exact matches first, so an item that stayed is never read as the one that changed hands.
  const before = new Map(after.flatMap(i => { const w = take(x => identity(x) === identity(i)); return w ? [[i, w] as const] : [] }))
  for (const i of after) if (!before.has(i)) { const w = take(x => x.key.toLowerCase() === i.key.toLowerCase()); if (w) before.set(i, w) }
  return [...turn, ...[...after.map(i => itemChange(before.get(i), i)), ...left.map(i => itemChange(i, undefined))].filter((c): c is FeedChange => !!c)]
}

/** A side of a holder change in words: the board's, or that the item is new or removed. */
export const holderSideWords = (h: HolderSide, words: (h: OverviewHolder) => string): string => h === 'new' || h === 'removed' ? h : words(h)

/** A change as text: `old → new`; the new alone when there was none before; the old and `none` when there is none now. */
export const arrow = <T>(m: Delta<T> | undefined, show: (v: T, side: 'from' | 'to') => string): string | undefined =>
  !m ? undefined : [...(m.from !== undefined ? [show(m.from, 'from')] : []), m.to !== undefined ? show(m.to, 'to') : 'none'].join(' → ')

/** The longest an old move is drawn: enough to know it by, since the new one is what is read. */
export const OLD_MOVE_MAX = 60
