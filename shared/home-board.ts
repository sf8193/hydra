/**
 * The Home board as data: what app/dashboard.ts knows about each session, in plain text, for a gateway to draw. Discord draws it as
 * embeds (gateways/discord-home.ts), escaping the text for its markup. Slack's Home tab does not use it (shared/home-board-classic.ts).
 */

import { PR, prKey } from './pr-url.js'
import type { BoardGroup } from './session-group.js'
import type { Phase } from './phases.js'; import { boardHoldsForItem, type BoardHold } from './holds.js'
import { isCardAct, type Act } from './acts.js'
import type { BoardWho } from './home-who.js'
import { cutAtWord } from './text.js'
import { waitStatusText } from './wait-text.js'
import type { HolderGroup, HomeModule, ItemField, LineModule } from './home-layout.js'
import { ticketUrl, type TicketLinks } from './tickets.js'
import { type CheckStatusType, ciKey, ciMark, dropRepeats, linkLabel, sameLink } from './board-links.js'
export { ciMark, dropRepeats, LINK_KINDS, LINK_WORD, linkKey, linkKind, linkLabel, prMentions, sameLink, type LinkKind } from './board-links.js'

/**
 * What a session's status button says: connected or not, working, stuck on a dialog (one per blocking kind), waiting on the operator
 * (its Progress names a need they have not answered), or idle at its prompt with nothing asked.
 */
export const HOME_STATUSES = [
  'disconnected', 'working', 'blocked',
  'login_required', 'usage_limit', 'out_of_usage', 'plan_mode', 'resume_prompt', 'unknown_dialog',
  'needs_you', 'idle',
] as const
export type HomeStatus = typeof HOME_STATUSES[number]

/** A session is in trouble at any status but Working and Idle: Needs you, Blocked, a login, a usage limit, a dialog, gone. The one place that says so: what a layout can never hide, what a fold can never take and what Slack names first all read it. */
export const inTrouble = (state: HomeStatus): boolean => state !== 'working' && state !== 'idle'

/** How long a session sits idle, nothing asked, before the board stops giving it a row and names it in one line instead. */
export const LONG_IDLE_MS = 24 * 60 * 60 * 1000
/** That line's title. */
export const LONG_IDLE_TITLE = 'Idle over a day'

export type HomeBoard = {
  /** What the board is of: every session, or one session's tree ("lead's board"). */
  title: string
  /** A board of one session's tree, not of every session: its title carries no count. */
  scoped: boolean
  /** The agent the board belongs to (the bot's name on the platform), named in On me so that "me" is never read as the operator. */
  agent?: string
  sessions: BoardSession[]
  /** The web app's groups, in the order drawn. Absent: nothing is grouped. */
  groups?: BoardGroup[]
  /** Live sessions past the rows read: counted, not read. */
  more: number
  /** Sessions idle past LONG_IDLE_MS with nothing asked: named, without a row. */
  longIdle: { name: string; url: string }[]
  recent: BoardRecent[]
  /** Everything on the board waiting on the operator, oldest first; null when the board's own row draws it all (onYouOf). */
  onYou: BoardOnYou | null
  /** The modules the board draws, in order: the surface's layout (shared/home-layout.ts), A gateway draws these and no others. */
  layout: readonly HomeModule[]
  /** The holder groups draw small (the layout's `size`): each case a block, its steps numbered under it, as a small hand-off feed draws it. A gateway that cannot draws its lines. */
  size?: 'small'
  /** The order of the fields of an item's line, for each module whose items are lines (the layout's `line`, else the default): what a gateway draws them in. */
  line: Readonly<Record<LineModule, readonly ItemField[]>>
  /** The tree is rooted at one session (`tree_root`): how many live sessions are outside it and not drawn (those in trouble or holding a need are drawn anyway). */
  outside?: { root: string; count: number }
  /** `tree_root` names no live session (ended, renamed or past the rows read): the whole tree is drawn, and the board says so. */
  rootMissing?: string
  /** Everything on the board held by me, by others, and not started: gathered like On you; null when the board's own row draws it all. */
  onMe: BoardHeld | null
  onOthers: BoardHeld | null
  notStarted?: BoardHeld | null; holds?: BoardHold[]
  /** The board nests its sessions (a layout with a tree, on a gateway that nests): a session's children are under it, and a builder an item names is a link. */
  nested: boolean
  /** What the layout draws nowhere, counted so a session or a finished thread is never gone uncounted: sessions not drawn as a row, named or rolled into one (idle over a day when the layout has no `idle`; working or idle when it has no `tree`), and finished threads when it has no `recent`. */
  notListed?: { sessions: number; /** Those sessions are idle (else working or idle). */ idle: boolean; recent: number }
  /** Where a ticket key opens (`[tickets] url`), for a gateway to link the keys in a session's line; absent: none is linked. */
  tickets?: TicketLinks
  /** Set when `/action_items` was filtered by a holder (`who` option): the gateway draws only this match (or no-match line). */
  who?: BoardWho
  /** When it was built, ms. */
  at: number
}

/** What a layout draws nowhere, as the one counted line that says so (HomeBoard.notListed), or undefined when it left nothing out. */
export const notListedText = (n: HomeBoard['notListed']): string | undefined => {
  const parts = n ? [...(n.sessions ? [`+${n.sessions} ${n.idle ? 'idle' : 'working or idle'}`] : []), ...(n.recent ? [`+${n.recent} recent`] : [])] : []
  return parts.length ? `${parts.join(' · ')} (not in this layout)` : undefined
}

/** The closing line of what the board did not draw as the config says: what the layout leaves out (notListedText) and a `tree_root` that is not live. Undefined when there is nothing to say. */
export const footnoteText = (b: Pick<HomeBoard, 'notListed' | 'rootMissing'>, escape: (s: string) => string = s => s): string | undefined => [...(b.rootMissing ? [`tree_root ${escape(b.rootMissing)} is not live: every session is drawn`] : []), ...(notListedText(b.notListed) ? [notListedText(b.notListed)!] : [])].join(' · ') || undefined

/** One thing waiting on the operator: a `needs_you` line, an overview item held by "you" or a decision card, with the session it is in (absent on that session's own board, where every line is its). */
export type BoardNeed = { session?: { sessionId: string; name: string; url: string }; /** Who holds it, when it is someone else's (On others). */ holder?: string; /** That holder is a live session, not someone outside hydra. */ holderSession?: true; text: string; /** What Done, Later, an alert and an answer name it by, however it is worded (shared/project-board.ts AskBase). On each of On you. */ askId?: string; /** Hydra's own line on the session's state, not a question the session asked: it goes when the state clears. */ state?: true; /** The item's act, when it has one (OverviewItem.act). */ act?: Act; /** Where the move is done, when the item has it: the text is drawn as a link. */ moveUrl?: string; /** The item's key, when it is one. */ key?: string; /** The decision card's id, when it is one. */ decision?: string; /** The cards folded into it, by id. */ cards?: string[]; /** The card's case: onYouOf folds the card into an item with that key; a card it does not fold keeps it, and a small board draws the card under that case. */ case?: string; /** Where the move is done, when `moveUrl` is the message that explains it (OverviewItem.direct), with its name and CI mark: drawn after the move. */ direct?: BoardItemLink; url?: string; /** The item's short name, its label, its phase and the builder working on it, when it has them. */ name?: string; label?: string; phase?: Phase[]; chip?: BoardChip; /** It is its builder's own step (OverviewItem.follows). */ follows?: true; /** When it began waiting, ms. */ since: number; /** How long it has waited, when that is long (waitMark). */ wait?: string; /** Wait status line ("⏰ checks again 5:23 PM · woken 4:46 PM"), absent once wait_until has passed or when none is set. */ waitLine?: string; /** What the session or item is doing meanwhile (≤200 chars), drawn on its own line. */ meanwhile?: string; /** Active holds attached to this item or turn (shared/holds.ts). */ holds?: BoardHold[]; /** Queued item with no holder and no builder yet (Not started group). */ notStarted?: true; /** The emoji of the session whose chip ends its line (chipOfNeed), when it is live: what heads its case on a small board. */ emoji?: string; /** Its builder's own items of the same key, which onYouOf lists as this one: a small board draws them where the builder's other steps say the parent's in the builder's words. */ folded?: BoardNeed[] }
/** The PR a "merge PR" act asks the operator to merge: of its links, the first to one. Its own `url` counts, since a `move_url` equal to it is not kept. It gets a merge card. */
export const mergePrUrl = ({ act, direct, moveUrl, url }: Pick<BoardNeed, 'act' | 'direct' | 'moveUrl' | 'url'>): string | undefined =>
  act?.verb === 'merge' && act.via === 'pr' ? [direct?.url, moveUrl, url].find(u => u && PR.test(u)) : undefined

export type BoardOnYou = { needs: BoardNeed[]; /** Past the lines kept: counted, not listed. */ more: number; /** Of those counted in `more`, how many have waited a day or more. */ pastDay: number }
/** The board-wide On me or On others: the items held by me or by someone else, oldest first, as many as the gateway has room for; the rest counted in `more`. Each item names its holder (`holder`) when it is someone else. */
export type BoardHeld = { items: BoardNeed[]; /** Past the lines kept: counted, not listed. */ more: number; /** Of those counted in `more`, how many have waited a day or more. */ pastDay: number }
/** How long a need or item waits before it carries the wait mark and counts as "past a day". */
export const OLD_NEED_MS = 24 * 60 * 60 * 1000
/** Whether a need or item has waited a day or more: the one test of the mark (waitMark) and of a group's "past a day" count. A missing time is not long. */
export const isLongWait = (since: number, now: number): boolean => now - since >= OLD_NEED_MS
/**
 * How long a need or item has waited, drawn only when long: nothing under OLD_NEED_MS, then "⚠ 2d" in whole days. The one age style of
 * the board's needs, so a short wait is quiet and a long one is the only thing that carries a mark. A session row's own last activity
 * is another fact and keeps its own age.
 */
export const waitMark = (since: number, now: number): string | undefined => isLongWait(since, now) ? `⚠ ${Math.floor((now - since) / OLD_NEED_MS)}d` : undefined

/** A decision card waiting on the operator (infra/decision-log.ts openDecisions): its id, its question, and when it was asked, ms. */
export type BoardDecision = { id: string; /** A guest asked it: a host's row holds its guests' cards too. */ guest?: true; question: string; since: number; /** The card's message, where its buttons are: the act that answers it. */ url?: string; /** The matter it belongs to (decision-log `case`): when an item held by "you" has this as its key, the item is the line and the card folds into it (onYouOf). */ case?: string }
/** The most lines the board-wide On you lists. */
export const ON_YOU_LINES = 10
/** Whether a gateway has room to draw a group with these `needs` listed and `more` counted past them, `pastDay` of those past a day. */
export type OnYouFits = (needs: BoardNeed[], more: number, pastDay: number) => boolean
/** What a group counts past the lines it lists (`rest`, oldest first listed): how many, and how many of those have waited a day or more. One rule for On you, On me and On others. */
const overflow = (rest: BoardNeed[], now: number): { more: number; pastDay: number } => ({ more: rest.length, pastDay: rest.filter(n => isLongWait(n.since, now)).length })
/** The line a group draws for what it counts past its lines: "+5 more", or "+5 more, 2 past a day" when some have waited that long. */
export const moreText = (more: number, pastDay: number): string => `+${more} more${pastDay ? `, ${pastDay} past a day` : ''}`
/** The group's lines: the oldest first (so a wait past a day is listed before a fresh one), as many as `max` and `fits` allow; the rest are counted (overflow). An item leaves a group only into a count, never into a row that may not be drawn. */
function listOldest(sorted: BoardNeed[], max: number, fits: OnYouFits, now: number): { drawn: BoardNeed[]; more: number; pastDay: number } {
  const drawn = sorted.slice(0, max)
  while (drawn.length && !fits(drawn, sorted.length - drawn.length, overflow(sorted.slice(drawn.length), now).pastDay)) drawn.pop()
  return { drawn, ...overflow(sorted.slice(drawn.length), now) }
}

/**
 * Whether a session's `needs_you` lines are needs of the operator: with no overview they are; with one, only the lines sent after it
 * (a reply that omits the overview keeps the last one, so a newer line is the session's latest word and must not vanish). The one rule
 * of it: the overview says what it holds for the operator, a newer line adds to that, and an older line never does, so a case is drawn once.
 */
export const linesAreNeeds = (p: { at: number; overview?: ProgressOverview }): boolean => !p.overview || p.at > p.overview.at

/**
 * What a session lends the overview item that names it as `builder` and follows it (itemsOf): its effective turn (`holder`, absent when it has none), its
 * where that is done and when hydra first saw the turn (`since`, ms), and its own last next step (`lastNext`).
 */
export type BuilderTurn = { sessionId: string; holder?: OverviewHolder; /** What decided it, when not its own word. */ fact?: TurnFact; next?: string; nextUrl?: string; /** What kind of act `next` is (the session's own word). */ act?: Act; /** Where the case stands (shared/phases.ts). */ phase?: Phase[]; waitUntil?: number; meanwhile?: string; wokenAt?: number; since?: number; /** Active holds on this builder's thread, inherited by an item following it. */ holds?: BoardHold[]; /** Its own last next step, as it said it, whatever a fact makes the turn. */ lastNext?: string }
/** A session as a lender of its turn: what turnsUnder reads (the board's rows, and the list's sessions). */
export type TurnLender = { sessionId: string; name: string; parentId?: string; turn?: Omit<BuilderTurn, 'sessionId' | 'lastNext'>; /** Its own last next step, as it said it. */ lastNext?: string }
/** The turns `root` is lent: those of the sessions under it by authority (parentId, at any depth), by lowercase name. A session lends only upward, so an item is the same on every board it is on; one that is not in `all` (ended, not on the board, disowned) lends nothing. */
export function turnsUnder(root: string, all: readonly TurnLender[]): ReadonlyMap<string, BuilderTurn> {
  const parentOf = new Map(all.map(l => [l.sessionId, l.parentId]))
  const under = (id: string): boolean => { for (let p = parentOf.get(id), n = 0; p && n <= all.length; p = parentOf.get(p), n++) if (p === root) return true; return false }
  return new Map(all.flatMap(l => l.sessionId !== root && under(l.sessionId) ? [[l.name.toLowerCase(), { ...l.turn, ...(l.lastNext ? { lastNext: l.lastNext } : {}), sessionId: l.sessionId }] as const] : []))
}

type OnYouRow = { sessionId: string; name: string; url: string; /** Its emoji: what a need whose chip names it is headed by on a small board. */ emoji?: string; openLines: boolean; /** Active holds on this session's thread (shared/holds.ts). */ ownHolds?: BoardHold[]; /** Where a ticket key opens (`[tickets] url`): an item whose key is one and that has no page of its own takes it. */ tickets?: TicketLinks; /** The turn of every live session by lowercase name: an item that names one as its `builder` takes its holder, next and next_url from it (itemsOf). */ turns?: ReadonlyMap<string, BuilderTurn>; /** An item takes this session's turn (itemsOf of some row): its own status and declared turn then count once, as that item (onYouOf), and not in its own row's headline. */ turnCarried?: true; /** The sessions folded into this row's overview, which its items' `builder` names. */ kids?: readonly BoardKid[]; /** Where each live session's thread is, by lowercase name, on a board that nests: an item's `builder` is then a link to it, never a chip. */ names?: ReadonlyMap<string, string>; /** Set (ms: its last activity) for a folded session whose status is Needs you with no line to say it: the top On you gives it one, so it counts there as in the headline. */ silentSince?: number; /** What its status holds it on the operator for (a dialog, a login, ...), when it does, and since when hydra first read it (ms): a need of its own, whatever its progress says or lacks. */ statusNeed?: { move: string; moveUrl?: string; since: number; kind: HomeStatus | 'crashed'; label?: string }; progress?: { inFlight?: string; next?: string; needsYou: string[]; at: number; needsSeen?: Record<string, number>; holder?: OverviewHolder; nextUrl?: string; /** What kind of act `next` is (SessionProgress.act). */ act?: Act; /** Where the case stands (SessionProgress.phase). */ phase?: Phase[]; waitUntil?: number; meanwhile?: string; wokenAt?: number; /** The reply that first carried each line or item (SessionProgress.askUrls). */ askUrls?: Record<string, string>; /** Set when the turn is hydra's reading of a fact, not the session's word (effectiveTurn): the holder, next and nextUrl are then that fact's. */ by?: TurnFact; overview?: ProgressOverview }; /** Its thread's decision cards waiting on the operator, oldest first. */ decisions?: BoardDecision[] }

/** How a progress names the reply that asked a `needs_you` line (or the next step of a turn of "you"), and one that first carried an overview item (SessionProgress.askUrls): the one spelling both the store (app/progress.ts) and the board read by. */
export const lineAskKey = (text: string): string => text.toLowerCase()
export const itemAskKey = (key: string, move: string): string => `item\n${key}\n${move.toLowerCase()}`
/** What names an ask that has no item: a line of a session's `progress` by its words, an overview item by its key. Apart, as a reply ends the lines and not the items. */
export const saidAskId = (sessionId: string, line: string): string => `said:${sessionId}\n${lineAskKey(line)}`
export const saidItemId = (sessionId: string, key: string): string => `said-item:${sessionId}\n${key.toLowerCase()}`
/** What the ids of a session's lines begin with, from the id of one; undefined for any other ask. */
export const saidLinePrefix = (askId: string): string | undefined => /^said:[^\n]*\n/.exec(askId)?.[0]
export const isSaidAsk = (askId: string): boolean => /^said(-item)?:/.test(askId)
/** What names a session's trouble, which nobody asked: `attention` is hydra's own call, the one Done clears. */
export const troubleAskId = (sessionId: string, kind: HomeStatus | 'attention' | 'crashed'): string => `tr:${sessionId}:${kind}`
export const isTroubleAsk = (askId: string): boolean => askId.startsWith('tr:')
export const isAttentionAsk = (askId: string): boolean => isTroubleAsk(askId) && askId.endsWith(':attention')
/** Words as compared: case and spacing apart. */
export const plain = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ').trim()

/** The longest a session's own item says of its work, each of in flight and next, at a word. */
const OWN_FIELD_MAX = 140

/**
 * Every session's progress as items, the one adapter the default board and a session's own overview share. `stated`: the overview the
 * session sent, when it did (it speaks for itself: its board has a headline). `items`: its items, then each `needs_you` line that counts
 * (linesAreNeeds, and open) and each decision card as an item held by "you", marked `derived`. `self`: the session's own item, held by "me": what it is on
 * (in flight, then next), kept out of the groups and the counts; absent when the overview has an item keyed as the session. When the
 * session declared its turn (`holder`), or a fact hydra holds decided it (`by`: effectiveTurn), `self` is that turn: held by the holder, its move the `next`, linked to `nextUrl` (a turn of "you"
 * with none links the session's thread, where the operator answers) and `declared`, so a row names the holder.
 */
export function itemsOf(r: Pick<OnYouRow, 'name' | 'url' | 'openLines' | 'progress' | 'decisions' | 'tickets' | 'names' | 'ownHolds'> & Partial<Pick<OnYouRow, 'sessionId' | 'turns'>>): { stated?: ProgressOverview; items: OverviewItem[]; self?: OwnItem } {
  // A card is the session's whatever its progress says: only an answer, a void or its expiry closes it.
  const cards = (r.decisions ?? []).map((d): OverviewItem => ({ key: `${r.name}\n${d.question}`, move: d.question, holder: 'you', since: d.since, seen: d.since, derived: true, decision: d.id, ...(d.case ? { case: d.case } : {}), ...(d.url ? { moveUrl: d.url } : {}) }))
  const p = r.progress
  if (!p) return { items: cards }
  const needs = linesAreNeeds(p) && r.openLines ? p.needsYou.map((text): OverviewItem => { const since = p.needsSeen?.[text.toLowerCase()] ?? p.at; return { key: `${r.name}\n${text}`, move: text, holder: 'you', since, seen: since, derived: true, ...(p.askUrls?.[lineAskKey(text)] ? { moveUrl: p.askUrls[lineAskKey(text)] } : {}) } }) : []
  const work = [p.inFlight, p.next && `next: ${p.next}`].filter((x): x is string => !!x).map(t => cutAtWord(t, OWN_FIELD_MAX)).join(' · ')
  const open = openItems(p.overview)
  const named = open.some(i => i.key.toLowerCase() === r.name.toLowerCase())
  // A step held by a live session is hydra's own: it is "me" whoever sent it, and On others is for people and systems outside hydra.
  const live = (i: OverviewItem): OverviewItem => typeof i.holder === 'object' && r.names?.has(i.holder.external.toLowerCase()) ? { ...i, holder: 'me', heldBy: i.holder.external } : i
  return { ...(p.overview ? { stated: p.overview } : {}), items: [...itemsFollowing(open, r).map(f => live(withPage(askedIn(p, f), r.tickets))), ...needs, ...cards], ...(work && !named ? { self: ownItem(r, p, work) } : {}) }
}

/**
 * An overview's items as drawn, each with the builder whose turn it took, when it did. An item that sends a holder is exactly as sent, unless that holder is its own
 * `builder` and it has a turn: then, like one that names a `builder` and sends none, it follows that session's effective turn entirely: its holder, its next step as the move, its link, and the wait from when
 * hydra first saw that turn (`since`, else the item's own first sight); a turn of the owner itself (the builder waits on its spawner) is "me". With no turn to follow it waits on the builder, with the builder's own last next
 * step, or "no turn yet" (an ended or unknown builder, a session not under the owner, or one with no turn). One turn is followed once: the first following item
 * to name a builder takes it, a later one is with the first ("with <key>"), so the ask is one item's. The owner opts in; nothing is guessed.
 */
export function itemsFollowing(items: readonly SentItem[], r: Partial<Pick<OnYouRow, 'sessionId' | 'name' | 'turns' | 'ownHolds'>>): { item: OverviewItem; took?: BuilderTurn }[] {
  const followed = new Map<string, string>()
  // The owner's own move is "me", not someone else's: a builder waiting on its spawner says { external: <the owner's name> }.
  const holderOf = (h: OverviewHolder): OverviewHolder => typeof h === 'object' && r.name && h.external.toLowerCase() === r.name.toLowerCase() ? 'me' : h
  const withHolds = (key: string, bHolds?: readonly BoardHold[]) => { const hs = boardHoldsForItem(r.ownHolds, bHolds, key); return hs.length ? { holds: hs } : {} }
  return items.map(i => {
    const k = i.builder?.toLowerCase()
    const t = k ? r.turns?.get(k) : undefined
    // "It is the builder's" typed by the owner goes stale the moment the builder moves on; the builder's own turn says it.
    const onBuilder = typeof i.holder === 'object' && i.holder.external.toLowerCase() === k && !!t?.holder
    if (!k || (i.holder && !onBuilder)) return { item: { ...(i as OverviewItem), ...withHolds(i.key) } }
    // The act, wait_until, meanwhile and woken_at belong to the step it follows: an item whose move becomes the builder's next takes them from the turn; `with <key>` or "no turn yet" has none. Phase belongs to the case: the builder's wins when sent, otherwise the item keeps its own across all three branches.
    const { moveUrl: _own, act, waitUntil: _wu, meanwhile: _mw, wokenAt: _wa, ...rest } = i
    const first = followed.get(k)
    if (t?.holder && first === undefined) {
      followed.set(k, i.key)
      return {
        item: {
          ...rest, ...withHolds(i.key, t.holds),
          // A typed item keeps its own wait and meanwhile where the turn has none.
          ...(i.holder && i.waitUntil !== undefined ? { waitUntil: i.waitUntil } : {}),
          ...(i.holder && i.meanwhile ? { meanwhile: i.meanwhile } : {}),
          ...(t.next ? (t.act ? { act: t.act } : {}) : act ? { act } : {}),
          ...(t.phase ? { phase: t.phase } : {}),
          ...(t.waitUntil !== undefined ? { waitUntil: t.waitUntil } : {}),
          ...(t.meanwhile ? { meanwhile: t.meanwhile } : {}),
          ...(t.wokenAt !== undefined ? { wokenAt: t.wokenAt } : {}),
          holder: holderOf(t.holder),
          follows: true as const, ...(t.next && t.fact !== 'status' && { askId: saidAskId(t.sessionId, t.next) }),
          move: t.next || i.move, ...(t.fact === 'status' ? { state: true as const } : {}),
          ...(t.nextUrl ? { moveUrl: t.nextUrl } : {}),
          since: t.since ?? i.seen,
        } as OverviewItem,
        took: t,
      }
    }
    // A second item on a builder says it is with the first, not the ask again: one ask is one item's.
    return { item: { ...rest, ...withHolds(i.key), holder: { external: i.builder! }, move: first !== undefined ? `with ${first}` : t?.lastNext || NO_TURN_YET, since: i.seen } as OverviewItem }
  })
}
/** What an item that follows a builder says when it has no turn to follow and no next step known. */
export const NO_TURN_YET = 'no turn yet'

/**
 * An item whose act links to a message where it is explained: its move_url, if any, becomes its direct link, drawn after the move as a second link. The one
 * rule for an item with both a message and a move_url (the decision card folded into an item takes it too, onYouOf).
 */
export const actAt = (i: OverviewItem, message: string): OverviewItem => {
  const { moveUrl, ...rest } = i
  const directUrl = i.directUrl ?? (moveUrl && !sameLink(moveUrl, message) ? moveUrl : undefined)
  return { ...rest, moveUrl: message, ...(directUrl ? { directUrl } : {}) }
}
/** An overview item as the session sent it, its act linked to the reply that first carried it, when hydra has it. An item that takes a builder's turn is that builder's step: it keeps the builder's link. */
const askedIn = (p: NonNullable<OnYouRow['progress']>, f: { item: OverviewItem; took?: BuilderTurn }): OverviewItem => {
  const url = f.took ? undefined : p.askUrls?.[itemAskKey(f.item.key, f.item.move)]
  return url ? actAt(f.item, url) : f.item
}

/** An item whose key is a ticket's and that has no page of its own, on that ticket's page. */
const withPage = (i: OverviewItem, tickets: TicketLinks | undefined): OverviewItem => { const url = i.url ? undefined : ticketUrl(i.key, tickets); return url ? { ...i, url } : i }

/** The session's own item (itemsOf's `self`). */
function ownItem(r: Pick<OnYouRow, 'name' | 'url' | 'ownHolds'>, p: NonNullable<OnYouRow['progress']>, work: string): OwnItem {
  const unkeyed = (r.ownHolds ?? []).filter(h => !h.key)
  const base = { key: r.name, seen: p.at, derived: true as const, ...(p.phase ? { phase: p.phase } : {}), ...(p.waitUntil !== undefined ? { waitUntil: p.waitUntil } : {}), ...(p.meanwhile ? { meanwhile: p.meanwhile } : {}), ...(p.wokenAt !== undefined ? { wokenAt: p.wokenAt } : {}), ...(unkeyed.length ? { holds: unkeyed } : {}) }
  // A turn is of a next step: with none to name, the row says the work as it did, not that work as the holder's turn.
  if (!p.holder || !p.next) return { ...base, move: work, holder: 'me' }
  const moveUrl = p.nextUrl ?? (p.holder === 'you' ? p.askUrls?.[lineAskKey(p.next)] ?? r.url : undefined)
  return { ...base, move: cutAtWord(p.next, OWN_FIELD_MAX), holder: p.holder, ...(p.by === 'status' ? { state: true as const } : {}), ...(p.act ? { act: p.act } : {}), ...(moveUrl ? { moveUrl } : {}), declared: true }
}

/**
 * The need a declared turn of "you" is: the `next` step, the session's one line to the operator, unless `needs_you` already lists
 * something (those lines are the needs) or an overview speaks for them (linesAreNeeds). Read from the standing progress: a turn the
 * operator has answered is no longer "you" there (standingProgress).
 */
export const holderNeed = (p: { holder?: OverviewHolder; next?: string; needsYou: string[]; at: number; by?: TurnFact; overview?: ProgressOverview } | undefined): string | undefined =>
  p && p.holder === 'you' && p.next && !p.by && !p.needsYou.length && linesAreNeeds(p) ? p.next : undefined

/** An overview item as a line of a group: the one reading of it, whoever holds it (needsOf for On you, heldOf for On me, On others and Not started). */
function keyedNeed(r: Pick<OnYouRow, 'kids' | 'names'>, i: OverviewItem, now?: number): Omit<BoardNeed, 'session'> {
  const kid = i.builder ? r.kids?.find(k => k.name.toLowerCase() === i.builder!.toLowerCase()) : undefined
  // The holding session is the one acting: its chip, unless it is the builder, whose chip says more.
  const holderChip = i.heldBy && i.heldBy.toLowerCase() !== i.builder?.toLowerCase() ? { chip: { name: i.heldBy, ...(r.names?.get(i.heldBy.toLowerCase()) ? { url: r.names.get(i.heldBy.toLowerCase())! } : {}) } } : undefined
  const wl = waitStatusText(i.waitUntil, i.wokenAt, now)
  return { text: i.move, ...(i.state ? { state: true as const } : {}), ...(i.follows ? { follows: true as const } : {}), ...(i.act ? { act: i.act } : {}), ...(i.moveUrl ? { moveUrl: i.moveUrl } : {}), ...(i.directUrl ? { direct: directLink(i.directUrl) } : {}), key: i.key, ...(i.url ? { url: i.url } : {}), ...(i.name ? { name: i.name } : {}), ...(i.label ? { label: i.label } : {}), ...(i.phase ? { phase: i.phase } : {}), ...(wl ? { waitLine: wl } : {}), ...(i.meanwhile ? { meanwhile: i.meanwhile } : {}), ...(i.holds?.length ? { holds: i.holds } : {}), ...(i.notStarted ? { notStarted: true as const } : {}), ...(holderChip ?? (i.builder ? { chip: kid || !r.names ? chipOf(i.builder, kid) : { name: i.builder, ...(r.names.get(i.builder.toLowerCase()) ? { url: r.names.get(i.builder.toLowerCase())! } : {}) } } : {})), since: i.since ?? i.seen }
}

/** Hydra's call for a session with no line to say what it needs. */
const ATTENTION_NEED = { text: 'needs you', state: true as const, label: '⚠ Needs you' }
/** A turn that says "decide by card" beside an open card of its session's is that card, said twice. */
export const turnIsCard = (p: { act?: Act } | undefined, ownCard: boolean): boolean => ownCard && !!p?.act && isCardAct(p.act)
/** What one session puts on the operator: its items held by "you" (itemsOf), a derived one keyless (it is the session's line or card, not a keyed case). */
export function needsOf(r: OnYouRow, now?: number): Omit<BoardNeed, 'session'>[] {
  const ownPhase = r.progress?.phase ? { phase: r.progress.phase } : {}
  const status: Omit<BoardNeed, 'session'>[] = r.statusNeed ? [{ text: r.statusNeed.move, askId: troubleAskId(r.sessionId, r.statusNeed.kind), state: true, moveUrl: r.statusNeed.moveUrl ?? r.url, since: r.statusNeed.since, ...(r.statusNeed.label ? { label: r.statusNeed.label } : {}), ...ownPhase }] : []
  const items = itemsOf(r).items.filter(i => i.holder === 'you').map(i => {
    if (i.derived) return { text: i.move, askId: i.decision ?? saidAskId(r.sessionId, i.move), ...(i.decision ? { decision: i.decision } : ownPhase), ...(i.case ? { case: i.case } : {}), ...(i.moveUrl ? { moveUrl: i.moveUrl } : {}), since: i.since ?? i.seen }
    return { ...keyedNeed(r, i, now), askId: i.askId ?? saidItemId(r.sessionId, i.key) }
  })
  const turn = turnIsCard(r.progress, !!r.decisions?.some(d => !d.guest)) ? undefined : holderNeed(r.progress)
  const turnWait = turn ? waitStatusText(r.progress!.waitUntil, r.progress!.wokenAt, now) : undefined
  const unkeyed = (r.ownHolds ?? []).filter(h => !h.key)
  const asked: Omit<BoardNeed, 'session'>[] = turn ? [{ text: turn, askId: saidAskId(r.sessionId, turn), ...ownPhase, ...(r.progress!.act ? { act: r.progress!.act } : {}), ...(turnWait ? { waitLine: turnWait } : {}), ...(r.progress!.meanwhile ? { meanwhile: r.progress!.meanwhile } : {}), ...(unkeyed.length ? { holds: unkeyed } : {}), moveUrl: r.progress!.nextUrl ?? r.progress!.askUrls?.[lineAskKey(turn)] ?? r.url, since: r.progress!.needsSeen?.[turn.toLowerCase()] ?? r.progress!.at }] : []
  return [...items, ...asked, ...status, ...(r.silentSince !== undefined && !items.length && !asked.length && !status.length ? [{ ...ATTENTION_NEED, askId: troubleAskId(r.sessionId, 'attention'), since: r.silentSince }] : [])]
}

/** How a row names one of its needs in `shown` and `listed`: an item by its key (with `not_started:` prefix for not_started items so they never collide with held items of the same key), a card by its id, a line by its text. */
export const needMark = (sessionId: string, n: { key?: string; decision?: string; notStarted?: true; text: string }): string =>
  `${sessionId}\n${n.key ? (n.notStarted ? `not_started:${n.key}` : n.key) : (n.decision ? `decision:${n.decision}` : n.text)}`
/** The need an overview item is, as needMark names it: a derived one by its card or its words (needsOf drops its key), a sent one by its key (prefixed when not_started). */
export const itemMark = (sessionId: string, i: OverviewItem): string => needMark(sessionId, i.derived ? { ...(i.decision ? { decision: i.decision } : {}), text: i.move } : { key: i.key, ...(i.notStarted ? { notStarted: true as const } : {}), text: i.move })

/**
 * Whether a need of a session an item took the turn of (turnCarried) is the very need that item says: the session's status or its declared turn of "you",
 * (or the same words as a `needs_you` line, case apart), which the item draws as its own move. That need is counted and listed once, under the item. Every other need of the session (its other `needs_you` lines)
 * is its own, listed as ever: nothing an item does hides one. Only keyless needs: a keyed one is an item.
 */
export const carriedText = (r: Pick<OnYouRow, 'turnCarried' | 'statusNeed' | 'progress'>, n: Omit<BoardNeed, 'session'>): string | undefined => {
  if (!r.turnCarried || n.key) return undefined
  if (n.text === r.statusNeed?.move || n.text === holderNeed(r.progress)) return n.text
  // A `needs_you` line that is the declared turn's own next step (case apart) is the same ask: the session says it twice, the item once.
  const p = r.progress
  return p && p.holder === 'you' && !p.by && p.next && p.next.toLowerCase() === n.text.toLowerCase() ? p.next : undefined
}

/** A board scoped to one session: `own`, and whether the layout draws that session's row (`ownRow`; absent: it does). */
export type GroupScope = { own?: string; ownRow?: boolean }
/** Whether the board is of one session (`scope.own`), that session states an overview and the layout draws its row: the row then draws every item of it, in full, and the groups leave them to it. */
const ownStates = (rows: OnYouRow[], scope?: GroupScope): boolean => !!scope?.own && scope.ownRow !== false && rows.some(r => r.sessionId === scope.own && itemsOf(r).stated)

/**
 * The On you at the top of the board: what `rows` put on the operator (needsOf), one entry per item (its session and key: two sessions with the same key are two
 * items, as in heldOf; a parent's item that names a builder, and the same key on that builder's own overview, are one: the parent's) or per decision card (its id) or per `needs_you` line (its session and text), oldest first. `scope` is set on
 * a board of one session's tree, `own` being that session: its lines do not name it, and when it sends an overview its own row draws
 * every item, so there is no block (null). The first
 * ON_YOU_LINES that `fits` the gateway's room are listed, oldest first, the rest counted in `more` and `pastDay` (listOldest: the rule of all three groups); `shown` and `listed` tell a row which of its
 * own lines and items are there, so it does not repeat them. The gateway draws exactly the lines returned, and cuts none.
 */
export function onYouOf(rows: OnYouRow[], fits: OnYouFits, now: number, scope?: GroupScope, uncut?: true, keepExtraCards?: true): { onYou: BoardOnYou | null; shown: Set<string>; listed: Set<string> } {
  if (ownStates(rows, scope) && !needsOf(rows.find(r => r.sessionId === scope!.own)!).some(n => !n.key)) return { onYou: null, shown: new Set(), listed: new Set() }
  const all = new Map<string, BoardNeed>()
  const wait = (since: number) => { const w = waitMark(since, now); return w ? { wait: w } : {} }
  const add = (k: string, n: BoardNeed) => { const old = all.get(k); if (!old || n.since < old.since) all.set(k, n) }
  // A parent's item that names a builder, by that builder's name and the key: the builder's own item of that key is the parent's, listed once.
  const followedBy = new Map<string, string>()
  for (const r of rows) for (const n of needsOf(r, now)) if (n.key && n.chip) followedBy.set(`${n.chip.name.toLowerCase()}\n${n.key.toLowerCase()}`, r.sessionId)
  // Followed up a chain (a grandparent names a parent, which names the builder, all on one key): the entry is the top one's, so a builder is never listed under an entry that was itself folded.
  const byId = new Map(rows.map(r => [r.sessionId, r]))
  const parentOf = (r: OnYouRow, n: Omit<BoardNeed, 'session'>): string | undefined => {
    let top: string | undefined
    for (let cur = r, seen = new Set([r.sessionId]); n.key; ) {
      const p = followedBy.get(`${cur.name.toLowerCase()}\n${n.key.toLowerCase()}`)
      if (!p || seen.has(p)) break
      seen.add(p); top = p; cur = byId.get(p)!
    }
    return top
  }
  const keyOf = (r: OnYouRow, n: Omit<BoardNeed, 'session'>) => n.key ? `k:${parentOf(r, n) ?? r.sessionId}\n${n.key.toLowerCase()}` : n.decision ? `d:${n.decision}` : `t:${r.sessionId}\n${n.text.toLowerCase()}`
  const entry = (r: OnYouRow, n: Omit<BoardNeed, 'session'>): BoardNeed => withEmoji({ ...n, ...wait(n.since), ...(r.sessionId === scope?.own ? {} : { session: { sessionId: r.sessionId, name: r.name, url: r.url } }) }, rows, r)
  // A status or declared turn of "you" that an item took (turnCarried) is that item's need: listed under the item, and under the session only when no listed item stands for it.
  const standsFor = new Map<string, BoardNeed>()
  // A card whose case is the key of an item held by "you" (on any session) is that item's ask: the item is the line, and the card is not one of its own.
  const itemKeys = new Set<string>()
  for (const r of rows) for (const n of needsOf(r, now)) if (n.key) itemKeys.add(n.key.toLowerCase())
  const folded: { r: OnYouRow; n: Omit<BoardNeed, 'session'> }[] = []
  for (const r of rows) for (const n of needsOf(r, now)) {
    if (n.decision && n.case && itemKeys.has(n.case.toLowerCase())) { folded.push({ r, n }); continue }
    if (carriedText(r, n) === undefined && !parentOf(r, n)) add(keyOf(r, n), entry(r, n))
  }
  for (const r of rows) for (const n of needsOf(r, now)) { const e = carriedText(r, n) === undefined && parentOf(r, n) && all.get(keyOf(r, n)); if (e) (e.folded ??= []).push(entry(r, n)) }
  for (const r of rows) for (const n of needsOf(r, now)) {
    const text = carriedText(r, n)
    if (text === undefined) continue
    const item = [...all.values()].find(a => a.key && a.chip?.name.toLowerCase() === r.name.toLowerCase() && a.text === text)
    // The item stands for the session's need, so it carries its trouble tag too: every trouble yields one ⚠ item. The item's own label (where it stands) follows the tag.
    if (item) {
      if (n.label && !item.label?.startsWith(n.label)) item.label = item.label ? `${n.label} · ${item.label}` : n.label
      standsFor.set(`${r.sessionId}\n${n.text}`, item)
    }
    else if (!parentOf(r, n)) add(keyOf(r, n), entry(r, n))
  }
  // The item stands for the card (so the card's row does not draw it again) and links where the card is when it has no link of its own.
  const acted = new Set<BoardNeed>()
  for (const { r, n } of folded.sort((a, b) => a.n.since - b.n.since)) {
    // Its own session's item first: another's may have the same key.
    const item = all.get(keyOf(r, { ...n, key: n.case! })) ?? [...all.values()].find(a => a.key?.toLowerCase() === n.case!.toLowerCase())
    if (!item) continue
    standsFor.set(`${r.sessionId}\n${n.text}`, item)
    ;(item.cards ??= []).push(n.decision!)
    // The act links the oldest card folded in, where its buttons are; the item's own move_url is its direct link, after the move (actAt's rule). With `keepExtraCards` (the `who` filter), later cards on the same case stay listed instead of being dropped.
    if (acted.has(item)) {
      if (keepExtraCards) add(keyOf(r, n), entry(r, n))
      continue
    }
    acted.add(item)
    const card = n.moveUrl ?? r.url
    const direct = item.direct ?? (item.moveUrl && !sameLink(item.moveUrl, card) ? directLink(item.moveUrl) : undefined)
    item.moveUrl = card
    if (direct) item.direct = direct
  }
  const sorted = [...all.values()].sort((a, b) => a.since - b.since)
  const { drawn, more, pastDay } = listOldest(sorted, uncut ? Infinity : ON_YOU_LINES, fits, now)
  const kept = new Set(drawn)
  const shown = new Set<string>()
  const listed = new Set<string>()
  for (const r of rows) for (const n of needsOf(r)) if (kept.has(standsFor.get(`${r.sessionId}\n${n.text}`) ?? all.get(keyOf(r, n))!)) (n.key ? listed : shown).add(needMark(r.sessionId, n))
  return { onYou: { needs: drawn, more, pastDay }, shown, listed }
}

/** The most lines the board-wide On me and On others list each: a full board keeps room for its rows, and the rest is counted. */
export const HELD_LINES = 5
/** What a row's `listed` set holds for a session's own declared turn that On others lists (itemsOf's `self`): the row does not draw it again. */
export const selfListedKey = (sessionId: string): string => `${sessionId}\n\0self`

/**
 * The On me or On others at the board's top: the overview items of every row held by me (`kind` "me") or by someone else ("others"), gathered
 * across sessions as onYouOf gathers On you, oldest first, the first HELD_LINES that `fits` listed and the rest counted in `more`. An item is
 * its session's and its key: two sessions with the same key are two items. They are one only when a parent's item follows a builder
 * (`builder`) and that builder carries the same key, held the same way: the parent's is kept. On others also holds a session's own declared
 * turn when its holder is someone else (itemsOf's `self`), unless an item took it (`turnCarried`); a session's own "me" is not gathered, or
 * every working session would be there. `listed` tells a row which of its items are listed (`sessionId\nkey`, `selfListedKey`), so it does not
 * draw them again. Null on the board the board's own overview draws in full (as onYouOf).
 */
export function heldOf(rows: OnYouRow[], kind: 'me' | 'others' | 'not_started', fits: OnYouFits, now: number, scope?: GroupScope, uncut?: true, keepDistinctHolders?: true): { held: BoardHeld | null; listed: Set<string> } {
  if (ownStates(rows, scope)) return { held: null, listed: new Set() }
  const heldBy = (i: OverviewItem) => !i.derived && (kind === 'not_started' ? !!i.notStarted : kind === 'me' ? i.holder === 'me' : typeof i.holder === 'object')
  const id = (r: Pick<OnYouRow, 'sessionId'>, key: string) => `${r.sessionId}\n${kind === 'not_started' ? 'not_started:' : ''}${key.toLowerCase()}`
  const byName = new Map(rows.map(r => [r.name.toLowerCase(), r]))
  const entryOf = (r: OnYouRow, n: Omit<BoardNeed, 'session'>, holder?: OverviewHolder): BoardNeed => {
    const w = waitMark(n.since, now)
    return withEmoji({ ...n, ...(typeof holder === 'object' ? { holder: holder.external, ...(byName.has(holder.external.toLowerCase()) ? { holderSession: true as const } : {}) } : {}), ...(w ? { wait: w } : {}), ...(r.sessionId === scope?.own ? {} : { session: { sessionId: r.sessionId, name: r.name, url: r.url } }) }, rows, r)
  }
  const all = new Map<string, BoardNeed>()
  for (const r of rows) for (const i of itemsOf(r).items.filter(heldBy)) all.set(id(r, i.key), entryOf(r, keyedNeed(r, i, now), i.holder))
  // A parent's item that follows a builder, and the same key on that builder's own overview: the parent's is the one.
  // With `keepDistinctHolders` (`who`), keep both when parent and builder name different external holders so neither holder reads as empty.
  const collapsed = new Map<string, string>()
  for (const r of rows) for (const i of itemsOf(r).items.filter(heldBy)) {
    const child = i.builder ? byName.get(i.builder.toLowerCase()) : undefined
    const childEntry = child && child !== r ? all.get(id(child, i.key)) : undefined
    const sameHolder = !keepDistinctHolders || kind !== 'others' || childEntry?.holder?.toLowerCase() === (typeof i.holder === 'object' ? i.holder.external.toLowerCase() : undefined)
    if (child && childEntry && sameHolder) { all.delete(id(child, i.key)); collapsed.set(id(child, i.key), id(r, i.key)) }
  }
  // A chain of builders on one key: each was folded into the next one up, so the entry is the top one's.
  const topOf = (k: string): string => { for (let n = 0; collapsed.has(k) && n < collapsed.size; n++) k = collapsed.get(k)!; return k }
  if (kind === 'others') for (const r of rows) {
    const own = itemsOf(r).self
    // The turn is one ask with an item that says the same move held the same way, when the item is the session's own or a parent's naming it: that item is its line.
    const said = own && typeof own.holder === 'object' && rows.some(q => itemsOf(q).items.some(i => heldBy(i) && i.move === own.move && typeof i.holder === 'object' && i.holder.external === (own.holder as { external: string }).external && (q === r || i.builder?.toLowerCase() === r.name.toLowerCase())))
    const selfWait = own ? waitStatusText(own.waitUntil, own.wokenAt, now) : undefined
    if (own?.declared && typeof own.holder === 'object' && !r.turnCarried && !said) all.set(`${r.sessionId}\n\0self`, entryOf(r, { text: own.move, ...(own.phase ? { phase: own.phase } : {}), ...(own.moveUrl ? { moveUrl: own.moveUrl } : {}), ...(selfWait ? { waitLine: selfWait } : {}), ...(own.meanwhile ? { meanwhile: own.meanwhile } : {}), ...(own.holds?.length ? { holds: own.holds } : {}), since: r.progress!.at }, own.holder))
  }
  const sorted = [...all.values()].sort((a, b) => a.since - b.since)
  const { drawn, more, pastDay } = listOldest(sorted, uncut ? Infinity : HELD_LINES, fits, now)
  const kept = new Set(drawn)
  const listed = new Set<string>()
  for (const r of rows) {
    for (const i of itemsOf(r).items.filter(heldBy)) if (kept.has(all.get(topOf(id(r, i.key)))!)) listed.add(itemMark(r.sessionId, i))
    if (kept.has(all.get(`${r.sessionId}\n\0self`)!)) listed.add(selfListedKey(r.sessionId))
  }
  return { held: { items: drawn, more, pastDay }, listed }
}

/** The board's own session with an overview: the title names it, so its row opens with the overview and has no header line. */
export const ownOverview = (s: BoardSession): boolean => !!s.own && !!s.progress?.overview?.stated
/** The statuses a row or chip says nothing of: working and idle are not trouble, and a need is its lines (marked ❗). Any other (a dialog, a login, gone) is said: by a folded session's chip, by the header-less own row's status line. */
export const QUIET_STATUSES: readonly HomeStatus[] = HOME_STATUSES.filter(s => !inTrouble(s) || s === 'needs_you')
/** Whether a header-less own row says its status (it is blocked, disconnected, at a login, ...): the one thing the dropped header carried that nothing else shows. */
export const ownStatusShown = (s: BoardSession): boolean => ownOverview(s) && !QUIET_STATUSES.includes(s.status.state)

/** A need with the emoji of the session whose chip ends its line, when that session is one of `rows` (a need of the board's own session: `own`'s). */
function withEmoji(n: BoardNeed, rows: readonly Pick<OnYouRow, 'name' | 'emoji'>[], own: Pick<OnYouRow, 'name' | 'emoji'>): BoardNeed {
  const name = (chipOfNeed(n)?.name ?? own.name).toLowerCase()
  const emoji = rows.find(r => r.name.toLowerCase() === name)?.emoji
  return emoji ? { ...n, emoji } : n
}

/** The chip that ends a need's line: the builder it names, else the session that sent it. A need of the board's own session (`session` absent) has none. One line per ask, oldest first, and the chip says whose it is. */
export const chipOfNeed = (n: BoardNeed): BoardChip | undefined => n.chip ?? (n.session ? { name: n.session.name, url: n.session.url } : undefined)

/** The needs oldest first, one line each (a stable order for equal waits). */
export const oldestFirst = (needs: readonly BoardNeed[]): BoardNeed[] => [...needs].sort((a, b) => a.since - b.since)

export type BoardSession = {
  sessionId: string
  /** The board is of this session (its own thread's). */
  own?: true
  name: string
  emoji: string
  url: string
  parent?: { name: string; url: string }
  description: string
  /** Since its last activity, as hydra sees it: a chat message the router gives it in its thread, a call it makes to hydra's tools (a reply, a send) or, for Codex, its streamed output. A delivery by `hydra deliver`, the Slack connector or a PR watch does not count, nor work in its own shell or files. "2h ago". */
  age: string
  /** The status the button shows, whether pressing it acts, and where it links when it does not. */
  status: { state: HomeStatus; actionable: boolean; url: string }
  progress?: BoardProgress; /** Its checklist, "3 of 6", and when it was sent (ms): the web page's board alone. */ plan?: { count: string; at: number }
  /** Shown when there is no progress. */
  links: BoardLink[]
  /** Whether it holds a need on the operator (needsOf): decided once on the row, read by what may fold and what sits outside a tree_root. */
  holds: boolean
  /** Its last activity, epoch ms: what orders the rows a gateway folds into a count. */
  activeAt: number
  /** The sessions it spawned that are live, nested under it and each drawn once, when the board nests (a layout with a tree, on a gateway that nests). */
  children?: BoardSession[]
  /** Its group's id (`HomeBoard.groups`): a root session's only, as the ones under it follow it. */
  group?: string
}

/** The longest short name an item may carry. */
export const ITEM_NAME_MAX = 28
/** The most characters an item's `label` (where it stands: "cause fixed · impact restoring") may have. */
export const ITEM_LABEL_MAX = 40

/** Who an item waits on: the operator, the session itself, or someone else by name. */
export type OverviewHolder = 'you' | 'me' | { external: string }
/** The fact that overrides a session's declared turn (effectiveTurn): its status needs the operator, it owes the operator an answer, or it waits on a session it asked. */
export type TurnFact = 'status' | 'reply' | 'ask'
/** What a chip says of a folded session that owes its parent a report and holds no other turn. */
export const OWES_REPORT = 'Owes a report'
/** One thing the session is carrying: `key` names it (a case, a ticket), `url` is where it lives, `move` the next step in plain words, `since` (epoch ms) when it began waiting, `links` the threads and pages around it. */
export type OverviewItem = { key: string; /** The ask it is, when it is an item's (shared/items.ts). Written by hydra, never sent. */ askId?: string; url?: string; /** Where the act links: the board draws the move text as a link to it (the key keeps linking to `url`). The item's `move_url`, or the message that explains the move when hydra has one (actAt). */ moveUrl?: string; /** Where the move is done, when `moveUrl` is the message that explains it: the item's `move_url`, drawn after the move as a second link. Written by hydra (actAt), never sent. */ directUrl?: string; /** A short name for it (2–4 words, at most ITEM_NAME_MAX characters), drawn after the key. */ name?: string; /** Where it stands, in a few words (at most ITEM_LABEL_MAX characters), drawn as a tag after the name; the name says what it is, the label how it is going. */ label?: string; /** Where the case stands, one phase or one per track (shared/phases.ts): drawn as its dot and tag after the name. */ phase?: Phase[]; /** The session working on it, by name: drawn as a chip linking to its thread. */ builder?: string; move: string; /** The move is hydra's line on a session's state (BoardNeed.state). Written by hydra, never sent. */ state?: true; /** What kind of act the move is, and where it is done (shared/acts.ts): drawn as a bold label before the move, its icon on the direct link. */ act?: Act; /** Who it waits on; absent when `notStarted` is true. */ holder?: OverviewHolder; /** Queued item with neither holder nor builder yet: draws in the Not started group. */ notStarted?: true; /** When this item will be checked again (ISO 8601 parsed to epoch ms). */ waitUntil?: number; /** What is happening meanwhile while waiting (≤200 chars). */ meanwhile?: string; /** When hydra last delivered an inbound message to the builder after waitUntil was set (epoch ms, copied when following). */ wokenAt?: number; /** Active holds attached to this item (shared/holds.ts). */ holds?: BoardHold[]; since?: number; /** When hydra first saw this key with this holder, ms: an item with no `since` is as old as this, however often the session sends it again. */ seen: number; links?: string[]; /** The move is its builder's own next step, not the sender's words. Written by hydra (itemsFollowing), never sent. */ follows?: true; /** When the operator cleared it (Done), ms: it is off every board until the session sends it with another move, act or link, or a newer `since`. Written by hydra, never sent. */ dismissed?: number; /** Written by hydra from the session's own fields (itemsOf), not sent: its key names the session and is not drawn, since the row or run already does. */ derived?: true; /** The decision card it is, when derived from one (itemsOf), and that card's case. */ decision?: string; case?: string; /** The live session that holds the step (rule: a step held by a live session is hydra's): its chip, being the one acting, ends the line (keyedNeed). */ heldBy?: string }
/**
 * An item as the session sent it, and as it is stored: an item that names a `builder` may leave `holder` out, which follows that session's turn (itemsOf);
 * an item with `notStarted: true` leaves both `holder` and `builder` out.
 */
export type SentItem = Omit<OverviewItem, 'holder'> & { holder?: OverviewHolder }
/** The session's own item: `declared` when its holder is the session's own word (`progress.holder`), so a row says "On <holder> · " before its move. */
export type OwnItem = OverviewItem & { holder: OverviewHolder; declared?: true; waitLine?: string }
/**
 * What a session says about the work it carries: an optional lead line and its items, nothing else. The groups, their order and the
 * counts are not the session's to say; hydra derives them (overviewGroups). Parsed by app/progress.ts, stored on the session's progress.
 */
export type ProgressOverview = { lead?: string; items: SentItem[]; /** When the session last sent this overview, ms: kept by a reply that leaves it out. */ at: number }

/** A session folded into an overview-sending session's row (rollUp): drawn as the chip of the item that names it, or in the line of the builders no item names. `needs`: what it holds open for the operator (needsOf), each with what names it (needMark). */
export type BoardKid = { sessionId: string; name: string; emoji: string; url: string; needs: Pick<BoardNeed, 'text' | 'key' | 'decision'>[]; /** Whose turn it says its own next step is, when that is not "me" (its chip names it). */ holder?: OverviewHolder; /** It owes its parent a report (the report guard): the parent's turn waits on it, which its chip says when it holds no other turn. */ owesReport?: true; /** Its status is Needs you, whether or not it holds lines. */ asks: boolean; /** Its status when that is trouble (anything but Working, Idle or Needs you: a dialog, a login, gone), in the words of its row. */ trouble?: string; /** An item took its turn (turnCarried): that item says its status. */ carried?: true }
/** A builder as an item draws it. `url` and `emoji` are absent for a name no live session answers to. `needs`: it holds a need open (the chip is marked); `lines`: the ones the top On you does not list, drawn under the chip. */
export type BoardChip = { name: string; emoji?: string; url?: string; /** Its holder's words (holderWords), when it is not "me". */ holderWords?: string; needs?: true; trouble?: string; lines?: string[] }
/** The words of a folded session's needs the top On you does not list (`shown`, by needMark): what its chip or its entry in the other builders' line draws. */
const unshown = (k: BoardKid, shown: ReadonlySet<string>): string[] => k.needs.filter(n => !shown.has(needMark(k.sessionId, n))).map(n => n.text)
/** The chip of `name`, the kid it names when there is one. */
export const chipOf = (name: string, kid?: BoardKid): BoardChip => kid ? { name: kid.name, emoji: kid.emoji, url: kid.url, ...(kid.holder ? { holderWords: holderWords(kid.holder) } : kid.owesReport ? { holderWords: OWES_REPORT } : {}), ...(kid.needs.length || kid.asks ? { needs: true as const } : {}), ...(kid.trouble ? { trouble: kid.trouble } : {}) } : { name }
/** A link an item draws: `mark` is the CI state hydra knows of the PR it is (ciMark). */
export type BoardItemLink = { url: string; label: string; mark?: string }
/** An item as the board draws it: its `wait` is its waitMark, when long; its links carry their CI mark, with the builder's thread left to its chip. */
export type BoardItem = Omit<OverviewItem, 'links' | 'builder' | 'directUrl' | 'waitUntil' | 'wokenAt'> & { wait?: string; waitLine?: string; /** Where the move is done, after the move (OverviewItem.directUrl), with its name and CI mark. */ direct?: BoardItemLink; /** The CI mark of the PR `moveUrl` is, when the session watches it (a link equal to `moveUrl` is not drawn, so the mark moves here). */ moveMark?: string; links?: BoardItemLink[]; chip?: BoardChip }
export type OverviewGroup = { kind: 'you' | 'me' | 'others' | 'not_started'; title: string; items: BoardItem[]; /** Shown when there are no items. */ empty?: string; /** Items held back because the board's top On you already lists them: counted, not drawn again. */ above?: number }

/** A group as the session sent it, before the board draws its items. */
type PlainGroup = Omit<OverviewGroup, 'items'> & { items: OverviewItem[] }

/** The mark of each holder group, on every surface: the operator, the agent the board belongs to (a hydra session), anyone else. */
export const HOLDER_MARKS = { you: '🫵', me: '🤖', others: '🤼' } as const
const GROUP_TITLES = { you: `${HOLDER_MARKS.you} On you`, me: `${HOLDER_MARKS.me} On me`, others: `${HOLDER_MARKS.others} On others` } as const
/** A holder group's title, the one word on every surface; On me names the agent the board belongs to, so "me" is never read as the operator. */
export const holderTitle = (kind: keyof typeof GROUP_TITLES, agent?: string): string => kind === 'me' && agent ? `${GROUP_TITLES.me} (${agent})` : GROUP_TITLES[kind]

/**
 * The overview's groups, fixed and in this order: On you (always there, saying so when empty), On me, On others (each only when it has
 * items). Items are oldest first (`since ?? seen`), equal times as sent. The headline (drawn by the Slack gateway; Discord's groups carry their own counts) counts them, and only them: "1 on you · 1 on me · 2 on others", a zero left out except on you; a builder's need is its item's, never a count of its own.
 */
export function overviewGroups(o: { items: OverviewItem[] }, own = 0, agent?: string): { headline: string; groups: PlainGroup[] } {
  const kindOf = (i: OverviewItem): OverviewGroup['kind'] => i.notStarted ? 'not_started' : i.holder === 'you' ? 'you' : i.holder === 'me' ? 'me' : 'others'
  // Oldest first by when it began waiting; equal times keep the order sent (the sort is stable).
  const of = (kind: OverviewGroup['kind']) => o.items.filter(i => kindOf(i) === kind).sort((a, b) => (a.since ?? a.seen) - (b.since ?? b.seen))
  const [you, me, others, notStarted] = [of('you'), of('me'), of('others'), of('not_started')]
  const headline = [`${you.length + own} on you`, ...(me.length ? [`${me.length} on me`] : []), ...(others.length ? [`${others.length} on others`] : []), ...(notStarted.length ? [`${notStarted.length} not started`] : [])].join(' · ')
  const groups: PlainGroup[] = [
    { kind: 'you', title: GROUP_TITLES.you, items: you, empty: 'nothing on you' },
    ...(me.length ? [{ kind: 'me' as const, title: holderTitle('me', agent), items: me }] : []),
    ...(others.length ? [{ kind: 'others' as const, title: GROUP_TITLES.others, items: others }] : []),
    ...(notStarted.length ? [{ kind: 'not_started' as const, title: 'Not started', items: notStarted }] : []),
  ]
  return { headline, groups }
}

/** Whose turn it is, as a row says it: "On you", "On <name>". On a session's row "me" is that session, not the bot: `session` names it ("On <session>"); a surface that has no such row passes none and keeps "On me". */
export const holderWords = (h: OverviewHolder, session?: string): string => `On ${typeof h === 'string' ? (h === 'me' && session ? session : h) : h.external}`

/** An overview's items but those the operator cleared: what a board, a list or the progress log's builder lookup shows. The feeds read what the session sent. */
export const openItems = (o: ProgressOverview | undefined): SentItem[] => o?.items.filter(i => !i.dismissed) ?? []

/** The items waiting on the operator, by key. */
export const youKeys = (o: ProgressOverview | undefined): string[] => openItems(o).filter(i => i.holder === 'you').map(i => i.key)

/**
 * `groups` cut so `fits` them: items come off the end of the last groups, and `hidden` counts them for the "+N more" a gateway draws.
 * A group left without items goes with its title; one that had none to begin with (On you, "nothing on you") stays, as does one that says
 * how many of its items are listed above. An item `pinned` is never cut (one that carries a folded session's need, which has no row to
 * fall back to): when only pinned items remain the groups come back as they are, over `fits` if need be.
 */
export function cutGroups<G extends { kind: OverviewGroup['kind']; items: unknown[]; above?: number }>(groups: G[], fits: (groups: G[], hidden: number) => boolean, pinned: (item: G['items'][number]) => boolean = () => false): { groups: G[]; hidden: number } {
  const work = groups.map(g => ({ ...g, items: [...g.items] }))
  const wasEmpty = new Set(groups.filter(g => !g.items.length).map(g => g.kind))
  const kept = () => work.filter(g => g.items.length || g.above || wasEmpty.has(g.kind))
  let hidden = 0
  for (;;) {
    if (fits(kept(), hidden)) return { groups: kept(), hidden }
    const last = work.findLast(g => g.items.some(i => !pinned(i)))
    if (!last) return { groups: kept(), hidden }
    last.items.splice(last.items.findLastIndex(i => !pinned(i)), 1)
    hidden++
  }
}

/** An overview as the board draws it. `compact` (a row in a list of sessions): the headline, the On you items and the items that have a builder. `others`: the folded sessions no drawn item names. */
export type BoardOverview = { /** What the Slack gateway draws over the groups; Discord's groups carry their own counts and draw none. Absent unless the session stated its overview (`stated`): a derived one has nothing of its own to count. */ headline?: string; stated: boolean; lead?: string; groups: OverviewGroup[]; compact: boolean; others?: BoardChip[] }

/** What a row's overview draws from the sessions folded into it: `kids` (rollUp), `shown` the needs the top On you lists (needMark), `ci` the CI state of the PRs it knows, by prKey. */
export type OverviewContext = { /** The row's own status holds it on the operator (OnYouRow.statusNeed): one more on you, which the row's headline counts. */ statusNeed?: true; kids: readonly BoardKid[]; /** Other sessions on the board, which keep their own rows: a builder naming one is a chip to its thread too. */ known?: readonly BoardKid[]; shown: ReadonlySet<string>; ci: ReadonlyMap<string, string> }
const NO_CONTEXT: OverviewContext = { kids: [], shown: new Set(), ci: new Map() }

/** The overview as a board row shows it, `now` being the board's time: in full on a session's own board, compact elsewhere. */
/**
 * How a layout changes what an overview draws. `order`: a specialist's `home_layout`, the holder groups in the order it sets (all three).
 * `plain`: the board nests its sessions, so a builder an item names is a link
 * to its thread, in a row as in On you, and never a chip.
 */
export type OverviewDraw = { order?: readonly HolderGroup[]; plain?: true; /** The agent the board belongs to: named in On me. */ agent?: string }
export function boardOverview(o: { lead?: string; items: OverviewItem[] }, stated: boolean, compact: boolean, now: number, listed: (item: OverviewItem) => boolean = () => false, ctx: OverviewContext = NO_CONTEXT, draw: OverviewDraw = {}): BoardOverview {
  const asking = ctx.kids.filter(k => k.needs.length || k.asks).length + (ctx.statusNeed ? 1 : 0)
  // The headline counts items, and the row's own status need: never a builder's chip (an item that names it already carries its turn).
  const { headline, groups: plain } = overviewGroups(o, ctx.statusNeed ? 1 : 0, draw.agent)
  const kids = new Map(ctx.kids.map(k => [k.name.toLowerCase(), k]))
  const known = new Map((ctx.known ?? []).map(k => [k.name.toLowerCase(), k]))
  const placed = new Set<BoardKid>()
  // The item as drawn: its wait, its links with their CI mark, the builder as a chip. A builder's thread is its chip, not also a link; a folded session's open lines are drawn under the first chip that names it.
  const drawn = (i: OverviewItem): BoardItem => {
    const { links, builder, directUrl: direct, waitUntil, wokenAt, ...rest } = i
    const kid = builder ? kids.get(builder.toLowerCase()) : undefined
    const live = kid ?? (builder ? known.get(builder.toLowerCase()) : undefined)
    const chip = builder ? (draw.plain ? (live ? { name: live.name, url: live.url } : { name: builder }) : chipOf(builder, live)) : undefined
    if (!kid && chip) delete chip.trouble   // a session with a row of its own says its status there
    if (kid && chip && !placed.has(kid)) {
      placed.add(kid)
      const lines = unshown(kid, ctx.shown)
      if (lines.length) chip.lines = lines
    }
    const w = waitMark(i.since ?? i.seen, now)
    const wl = waitStatusText(waitUntil, wokenAt, now)
    // A line draws each URL once: a link equal to the key's, the move's, the direct link's or the chip's (a thread the chip already opens) is not drawn again, nor is one sent twice.
    const markOf = (url: string): string => ciMark(ctx.ci.get(ciKey(url)) ?? '')
    const marked = (url: string): BoardItemLink => ({ url, label: linkLabel(url), ...(markOf(url) ? { mark: markOf(url) } : {}) })
    const shownLinks = dropRepeats(links ?? [], [i.url, i.moveUrl, direct, chip?.url, live?.url]).map(marked)
    const moveMark = i.moveUrl ? markOf(i.moveUrl) : ''
    return { ...rest, ...(moveMark ? { moveMark } : {}), ...(direct ? { direct: marked(direct) } : {}), ...(w ? { wait: w } : {}), ...(wl ? { waitLine: wl } : {}), ...(shownLinks.length ? { links: shownLinks } : {}), ...(chip ? { chip } : {}) }
  }
  // The top On you lists an item held by you: its row says how many, and keeps only the ones the top could not list.
  const [you, ...held] = plain
  const above = you!.items.filter(listed).length
  const own = { ...you!, items: you!.items.filter(i => !listed(i)), ...(above ? { above, empty: undefined } : {}) }
  // The top On me and On others list theirs the same way: a row says how many, and keeps only the ones the top could not list.
  const others = held.map(g => ({ ...g, items: g.items.filter(i => !listed(i)), ...(g.items.some(listed) ? { above: g.items.filter(listed).length } : {}) }))
  // A compact row (in a list of sessions) draws the On you items and the items that have a builder, so each builder is seen on the item it works.
  // A you group with nothing in it is left out when a builder is asking: the headline counts it, and the builder's chip says so where it sits.
  // A you group whose items the top block lists all is left out of a row: the headline counts them, and the group would say them twice. A derived overview has no group saying "nothing on you".
  const youGroup = own.items.length || (!compact && !you!.items.length && !asking && stated) ? [own] : []
  const visible = compact ? [...youGroup, ...others.map(g => ({ ...g, items: g.items.filter(i => i.builder) })).filter(g => g.items.length)] : [...youGroup, ...others]
  // A specialist's `home_layout` picks the holder groups its overview draws, and their order (the loader keeps On you in it).
  const kindOf: Record<HolderGroup, OverviewGroup['kind']> = { on_you: 'you', on_me: 'me', on_others: 'others' }
  const ordered = draw.order ? [...draw.order.flatMap(h => visible.filter(g => g.kind === kindOf[h])), ...visible.filter(g => g.kind === 'not_started')] : visible
  const groups = ordered.map(g => ({ ...g, items: g.items.map(drawn) }))
  // A folded session no drawn item names is in the line of the other builders: one that no item names at all, or a named one whose need is drawn nowhere else.
  const named = new Set(o.items.flatMap(i => i.builder ? [i.builder.toLowerCase()] : []))
  // A builder whose turn an item took, and the top On you lists that item, is said there, with its status: its chip is not repeated in the line of the others.
  const listedBuilders = new Set(o.items.flatMap(i => i.builder && listed(i) ? [i.builder.toLowerCase()] : []))
  const rest = ctx.kids.filter(k => !placed.has(k)).flatMap((k): BoardChip[] => {
    const lines = unshown(k, ctx.shown)
    return named.has(k.name.toLowerCase()) && !lines.length && (!k.trouble || (k.carried && listedBuilders.has(k.name.toLowerCase()))) ? [] : [{ ...chipOf(k.name, k), ...(lines.length ? { lines } : {}) }]
  })
  return { ...(stated ? { headline } : {}), stated, ...(o.lead && !compact ? { lead: o.lead } : {}), groups, compact, ...(rest.length ? { others: troubleFirst(rest) } : {}) }
}

/** The chips of the other-builders line, the ones in trouble first (each keeping its order among its kind). */
const troubleFirst = (chips: BoardChip[]): BoardChip[] => [...chips.filter(c => c.trouble), ...chips.filter(c => !c.trouble)]

/**
 * The sessions that fold into an overview-sending session's row: each row that does not `stay` (it keeps its own row) goes into the
 * nearest ancestor among `rows` that is a `root`. A session with no such ancestor, or one that stays, is not in the map. Key: the
 * folded session's id; value: the root's.
 */
export type RollRow = { sessionId: string; parentId?: string | null; root: boolean; stays: boolean }
export function rollUp(rows: readonly RollRow[]): Map<string, string> {
  const by = new Map(rows.map(r => [r.sessionId, r]))
  const into = new Map<string, string>()
  for (const r of rows) {
    if (r.stays) continue
    const seen = new Set([r.sessionId])
    for (let p = r.parentId ? by.get(r.parentId) : undefined; p && !seen.has(p.sessionId); p = p.parentId ? by.get(p.parentId) : undefined) {
      if (p.root) { into.set(r.sessionId, p.sessionId); break }
      seen.add(p.sessionId)
    }
  }
  return into
}

/** An item the cut never drops: it draws a folded session's need or trouble, and that session has no row to say it. */
export const pinned = (i: BoardItem): boolean => !!(i.chip?.lines?.length || i.chip?.trouble)

const LIMITS = [Infinity, 120, 80, 50, 30, 15] as const
/** How far a session's own line is cut before an item is (the last is its floor, kept while items are cut). */
const SELF_LIMITS = [Infinity, 120, 80, 50] as const

/** `ov` with the pinned items' words and the other builders' lines cut at a word to `limit` characters, and, with `bare`, the pinned items' links dropped (the move's own link with them). */
function shortened(ov: BoardOverview, limit: number, bare = false): BoardOverview {
  if (limit === Infinity && !bare) return ov
  const cut = (c: BoardChip): BoardChip => c.lines ? { ...c, lines: c.lines.map(t => cutAtWord(t, limit)) } : c
  return {
    ...ov,
    groups: ov.groups.map(g => ({ ...g, items: g.items.map(i => {
      if (!pinned(i)) return bare && i.holds ? (({ holds: _h, ...r }) => r)(i) : i
      const { links: _links, moveUrl: _moveUrl, moveMark: _moveMark, holds: _holds, ...rest } = i
      return { ...(bare ? rest : i), move: cutAtWord(i.move, limit), ...(i.meanwhile ? { meanwhile: cutAtWord(i.meanwhile, limit) } : {}), ...(i.chip ? { chip: cut(i.chip) } : {}) }
    }) })),
    ...(ov.others ? { others: ov.others.map(cut) } : {}),
  }
}

/** The chips an overview draws, each session once, in trouble first. */
const allChips = (ov: BoardOverview): BoardChip[] => troubleFirst([...new Map([...ov.groups.flatMap(g => g.items.flatMap(i => i.chip?.url ? [i.chip] : [])), ...(ov.others ?? [])].map(c => [c.name, c])).values()])

/** Fits `ov` within `fits`: drops unpinned items (moving their chips to `others`), cuts pinned text 120→15 chars, drops links, then keeps only asks + builders' line, trimming asks last. */
export function fitOverview(ov: BoardOverview, fits: (o: BoardOverview, hidden: number, selfLimit: number) => boolean): { overview: BoardOverview; hidden: number; selfLimit: number } {
  // The session's own line gives room first: its words are cut at a word, down to SELF_FLOOR, before any item is cut.
  for (const selfLimit of SELF_LIMITS) if (fits(ov, 0, selfLimit)) return { overview: ov, hidden: 0, selfLimit }
  const selfLimit = SELF_LIMITS[SELF_LIMITS.length - 1]!
  for (const bare of [false, true]) for (const limit of LIMITS) {
    const o = shortened(ov, limit, bare)
    const view = (groups: OverviewGroup[]): BoardOverview => {
      const kept = new Set(groups.flatMap(g => g.items))
      const drawn = new Set(groups.flatMap(g => g.items.flatMap(i => i.chip ? [i.chip.name] : [])))
      const listed = new Set((o.others ?? []).map(c => c.name))
      const cutChips = o.groups.flatMap(g => g.items).filter(i => !kept.has(i) && i.chip?.url && !drawn.has(i.chip.name) && !listed.has(i.chip.name)).map(i => i.chip!)
      const others = troubleFirst([...(o.others ?? []), ...[...new Map(cutChips.map(c => [c.name, c])).values()]])
      return { ...o, groups, ...(others.length ? { others } : {}) }
    }
    const cut = cutGroups(o.groups, (groups, hidden) => fits(view(groups), hidden, selfLimit), pinned)
    if (fits(view(cut.groups), cut.hidden, selfLimit)) return { overview: view(cut.groups), hidden: cut.hidden, selfLimit }
  }
  const total = ov.groups.reduce((n, g) => n + g.items.length, 0)
  // The session's own asks stay (its items held by "you", their words cut at a word, no links or chip: the fold line has the chips): on its own board nothing else lists them.
  const asks = ov.groups.filter(g => g.kind === 'you' && g.items.length)
  const kept = asks.reduce((n, g) => n + g.items.length, 0)
  let last: BoardOverview = ov
  // At each cut the asks' move links go before the lines are cut further: the words are what a folded session says, the link only where it is done.
  search: for (const limit of [...LIMITS, 0]) for (const bare of [false, true]) {
    const chips = allChips(ov).map(c => limit === 0 ? { ...c, lines: undefined } : c.lines ? { ...c, lines: c.lines.map(t => cutAtWord(t, limit)) } : c)
    const groups = asks.map(g => ({ ...g, items: g.items.map(({ links: _links, chip: _chip, moveUrl, moveMark, ...i }) => ({ ...i, ...(bare ? {} : { ...(moveUrl ? { moveUrl } : {}), ...(moveMark ? { moveMark } : {}) }), move: cutAtWord(i.move, Math.max(limit, LIMITS[LIMITS.length - 1])) })) }))
    last = { ...ov, groups, others: chips.map(c => c.lines ? c : (({ lines: _l, ...rest }) => rest)(c)) }
    if (fits(last, total - kept, selfLimit)) break search
  }
  // Still over the room: the asks themselves come off the end (the newest first), each counted, until it fits. Never over `fits`: a surface may refuse what is. What stays is the line of
  // the builders with their trouble, which has no item to cut.
  let hidden = total - kept
  while (!fits(last, hidden, selfLimit) && last.groups.some(g => g.items.length)) {
    const from = [...last.groups].reverse().find(g => g.items.length)!
    last = { ...last, groups: last.groups.map(g => g === from ? { ...g, items: g.items.slice(0, -1) } : g) }
    hidden++
  }
  return { overview: last, hidden, selfLimit }
}

/** Whether a drawn item holds a PR link: only then is the CI line of the row "Other PRs". */
export const holdsLinks = (groups: readonly OverviewGroup[]): boolean => groups.some(g => g.items.some(i => i.links?.length))

/** The watched PRs a row's CI line still lists once `groups` draw their items: one an item draws as a link is on that item, with its mark. */
export const looseCi = (ci: BoardProgress['ci'], groups: readonly OverviewGroup[]): BoardProgress['ci'] => {
  const held = new Set(groups.flatMap(g => g.items.flatMap(i => [...(i.links ?? []).map(l => l.url), ...(i.moveMark && i.moveUrl ? [i.moveUrl] : [])].map(ciKey))))
  return ci.filter(c => !held.has(prKey(c.url)))
}

/** A direct link with its name. Its CI mark is the board's to add (drawn, in boardOverview); the On you's lines carry none. */
const directLink = (url: string): BoardItemLink => ({ url, label: linkLabel(url) })

export type BoardProgress = {
  /** What the session itself is on (itemsOf's `self`): one line under its overview, with the PRs it names linked. */
  self?: OwnItem
  /** What the session said it is on now; `self` names its next step instead once it has said whose turn that is. Only the web page's board has it (app/web-sessions.ts). */
  inFlight?: string; /** Since when, ms. */ inFlightSeen?: number
  /** The PRs the fields may name, the session's own (its watches and deliverables): what `prMentions` links. */
  prs: string[]
  /** Each watched PR's CI. */
  ci: { url: string; number: number; check: string }[]
  /** How long ago the session last updated its progress, when that is long behind its work (its threshold is PROGRESS_STALE_MS in app/dashboard.ts); else absent and the row says nothing of it. */
  stale?: string
  overview?: BoardOverview
}

/** A watched PR (with its CI), a deliverable the session made, a link it was sent, or a Slack channel it was sent. */
export type BoardLink =
  | { kind: 'watch'; url: string; label: string; /** The PR's own title, when hydra knows it: `label` then. */ title?: string; check: CheckStatusType }
  | { kind: 'artifact' | 'context'; url: string; label: string; /** As a watch's. */ title?: string }
  | { kind: 'channel'; channelId: string; name: string }

/** A finished session: how long its last run lasted, when that is known. */
export type BoardRecent = { name: string; description: string; duration?: string; url: string }
