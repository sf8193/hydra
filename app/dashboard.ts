/**
 * Dashboard — the Home board: auto-updating in Slack's App Home tab, and on demand where a gateway offers it (Discord's `/action_items`).
 */

import { stillOut } from '../shared/stop-error.js'
import { drawsChats, gateway, PLATFORM } from '../infra/config.js'
import { boardOverview, type BoardNeed, type BuilderTurn, carriedText, itemMark, itemsFollowing, itemsOf, openItems, turnsUnder, youKeys, type TurnLender, LONG_IDLE_MS, heldOf, selfListedKey, needsOf, needMark, onYouOf, inTrouble, QUIET_STATUSES, rollUp, waitMark, type BoardDecision, type BoardKid, type BoardSession, type HomeBoard, type HomeStatus, type OwnItem, type TurnFact, type OnYouFits, type OverviewContext, type OverviewDraw } from '../shared/home-board.js'
import { waitStatusText } from '../shared/wait-text.js'
import { filterBoardWho, holdersOf } from '../shared/home-who.js'
import { authorityId, ownerHoldsOf, registry, threadRegistry, type SessionInfo, type SessionProgress } from '../sessions/registry.js'
import { actsFor } from '../sessions/specialists.js'
import { emojiOf, sessionUrl } from '../sessions/anchor-state.js'
import { transport } from '../sessions/bridge-transport.js'
import { formatDuration } from '../infra/util.js'
import { operatorIds } from '../sessions/access.js'
import { getWatchesBySession, type WatchEntry } from '../connectors/github/pr-watch.js'
import { boardLinks } from '../infra/artifacts.js'
import { sessionLiveAsync } from '../sessions/session-activity.js'
import { cardsOf, homeRecoverable, homeStatus, homeStatusName, homeStatusRank, homeTroubleLabel, homeTroubleMove, openLines, withTurn, type CardsByThread } from '../infra/home-status.js'
import type { Asked } from '../infra/decision-log.js'
import { readCards } from './open-cards.js'
import { effectiveTurnOf, lenderOf, progressOf } from './turn.js'
import { boardNow, endedAsks, firstAsk, heldLive, runs, saidOf, waitsOnOperator } from './thread-board.js'
import type { ProjectedBoard } from '../shared/project-board.js'
import { confirmedStuckState, homeActionable } from './pane-probe.js'
import type { BlockingState } from '../engines/engine-adapter.js'
import { occupancy } from '../sessions/session-reachability.js'
import { daemonPastOrphanGrace, occupied } from '../sessions/occupancy.js'
import { timed } from '../shared/loop-watch.js'
import { ago } from './progress.js'
import { cutAtWord } from '../shared/text.js'
import { homeScope } from './home-scope.js'
import { endedThreadHolds } from './holds.js'
import { dedupeHolds, toBoardHolds, type BoardHold } from '../shared/holds.js'
import { currentHydraConfig } from '../infra/hydra-config.js'
import { DEFAULT_LAYOUT, LINE_MODULES, NEEDS_LAYOUT, lineOf, type HolderGroup, type HomeLayout, type HomeModule, type HomeSetting } from '../shared/home-layout.js'
import { nest, rowCount } from '../shared/home-tree.js'
import { classicTab } from './home-classic.js'
import { checksOf } from '../shared/board-links.js'
import { prKey } from '../shared/pr-url.js'
import type { ClassicBoard } from '../shared/home-board-classic.js'
import { nowMs } from '../shared/clock.js'
import { on } from '../infra/event-bus.js'
import type { TicketLinks } from '../shared/tickets.js'
const DEBOUNCE_MS = 2000
const PERIODIC_REFRESH_MS = 5 * 60 * 1000
const STATUS_CHECK_MS = 20_000
const MAX_RECENT_BLOCKS = 5
let debounceTimer: ReturnType<typeof setTimeout> | null = null

type SessionRow = {
  name: string
  sessionId: string
  emoji: string
  desc: string
  /** Its last activity, epoch ms. */
  lastActive: number
  status: HomeStatus
  actionable: boolean
  url: string
  watches: WatchEntry[]
  contextLinks: string[]
  artifacts: string[]
  sessionType: string
  parent?: { name: string; url: string }
  /** Its parent's session id (authorityId): what a fold into the parent's overview follows. */
  parentId?: string
  /** The session whose thread it shares, when it is a guest in it: a board that nests draws it under that host. */
  hostId?: string
  /** The holder groups its specialist's overview draws, in order (`home_layout`). */
  holders?: readonly HolderGroup[]
  oauthUrl: string | null
  progress?: SessionProgress & { by?: TurnFact }
  /** What its status holds it on the operator for, and since when hydra first read it (OnYouRow.statusNeed). */
  statusNeed?: { move: string; moveUrl?: string; since: number; /** The trouble it is, as a tag ("⚠ Login needed"). */ label?: string }
  /** Its effective turn, when it has one: an overview item that names it as `builder` draws this (itemsOf). */
  /** What it lends an item that follows it (lenderOf), when its turn is read. */
  lender?: TurnLender
  /** The turn of every live session on the board, and whether an item takes this session's (buildBoard). */
  turns?: ReadonlyMap<string, BuilderTurn>
  /** The live sessions of the board by lowercase name and thread URL: a chip links to its thread, and a step held by one of them is "me" (itemsOf). */
  names?: ReadonlyMap<string, string>
  turnCarried?: true
  /** What it asks of the operator is drawn on the parent's item that follows it, so its own row has no line for it. */
  askedAbove?: true
  /** It owes its parent a report (the report guard's debt): a chip of it in the parent's overview says so. */
  owesReport?: true
  /** Where a ticket key opens (`[tickets] url`), set by buildBoard. */
  tickets?: TicketLinks
  /** Its Progress has `needs_you` lines the operator has not answered (openLines): only then are they shown. */
  openLines: boolean
  /** The decision cards in its thread waiting on the operator, oldest first: each a need of the session (itemsOf). */
  decisions?: BoardDecision[]
  /** Active holds on this session's thread (shared/holds.ts). */
  ownHolds?: BoardHold[]
  now: number
}

/** A session's status, given whether something waits on the operator (waitsOnOperator: its progress, its items, hydra's call or its thread's decision cards). */
type Probe = (s: SessionInfo, waitsOnOperator: boolean) => Promise<{ status: HomeStatus; actionable: boolean; oauthUrl: string | null }>

function outOfUsage(s: SessionInfo): boolean {
  const error = s.adapter?.stopError?.(s)
  return !!error && 'usageOf' in error && stillOut(error, nowMs())
}

const sessionStatus: Probe = async (s, waitsOnOperator) => {
  const { live, working } = await sessionLiveAsync(s)
  const stuck = confirmedStuckState(s.tmuxName)
  const status = homeStatus({
    connected: transport.has(s.sessionId),
    live,
    working,
    stuck: stuck?.kind ?? null,
    outOfUsage: outOfUsage(s),
    waitsOnOperator,
  })
  return { status, ...buttonTarget(status, stuck, s.sessionType, daemonPastOrphanGrace()) }
}

function buttonTarget(status: HomeStatus, stuck: BlockingState | null, sessionType: string, daemonWarm: boolean): { actionable: boolean; oauthUrl: string | null } {
  return {
    actionable: status === 'out_of_usage' ? false : status === 'disconnected' ? homeRecoverable(sessionType, stuck, daemonWarm) : !stuck || homeActionable(stuck),
    oauthUrl: status === 'login_required' ? stuck?.oauthUrl ?? null : null,
  }
}

/** A session's own decision cards (`cards`, the decision log read once for a whole board) and whether anything waits on the operator in it: the
 *  one reading of both, so a row's status and its cards cannot disagree, and the cards are looked up once. */
const cardsAndWaits = (cards: CardsByThread, s: SessionInfo, items: ProjectedBoard): { own: readonly Asked[]; waits: boolean } => {
  const own = cardsOf(cards, s)
  return { own, waits: waitsOnOperator(s, own, items) }
}
const askedAbove = (s: SessionInfo, items: ProjectedBoard): { askedAbove?: true } => firstAsk(s, items) && !youKeys(saidOf(s, items)?.overview).length ? { askedAbove: true } : {}

/** The status of a connected session whose stuck dialog a probe already confirmed (a login, a limit, a plan, a dialog): the one status hydra holds without reading the screen again. */
const confirmedStatus = (s: SessionInfo): HomeStatus | undefined => transport.has(s.sessionId) ? confirmedStuckState(s.tmuxName)?.kind : undefined

/** Whether the operator holds this session's turn as far as hydra knows without a probe: what its progress, its items or a decision card in its thread says (`waitsOnOperator`) or the turn the board would read it at (effectiveTurnOf, at the status a confirmed dialog gives). The past-cap read takes exactly these, so the cap never hides a need. */
const holdsOperatorTurn = (cards: CardsByThread, s: SessionInfo, items: ProjectedBoard): boolean => cardsAndWaits(cards, s, items).waits || youKeys(saidOf(s, items)?.overview).length > 0 || effectiveTurnOf(s, confirmedStatus(s)).holder === 'you'

/** Trouble hydra holds without a probe of the screen: the session has no bridge (Disconnected), a stuck dialog was already confirmed, or its engine said it is out of usage. */
const knownTrouble = (s: SessionInfo): boolean => !transport.has(s.sessionId) || confirmedStuckState(s.tmuxName) !== null || outOfUsage(s)

/**
 * The live sessions `include` keeps, in the order their statuses are read: `first` (when given), then those in trouble that hydra knows of without reading a
 * screen (knownTrouble), then those waiting on the operator (their Progress, their items, hydra's call or a decision card in `cards`,
 * known without a probe), then the most recently active. The cap limits how many rows are read from this order; rowsOf reads every session whose turn is the
 * operator's past it too, so a need is never past the cap. Trouble found only by reading a screen is not known here, so it still ranks by activity.
 */
function liveSessions(cards: CardsByThread, include: (s: SessionInfo) => boolean = () => true, first?: string, items = boardNow()): SessionInfo[] {
  const kept = [...registry.values()].filter(include)
  const waits = new Map(kept.map(s => [s.sessionId, Number(cardsAndWaits(cards, s, items).waits)])), trouble = new Map(kept.map(s => [s.sessionId, Number(knownTrouble(s))]))
  return kept
    .sort((a, b) => Number(b.sessionId === first) - Number(a.sessionId === first)
      || trouble.get(b.sessionId)! - trouble.get(a.sessionId)! || waits.get(b.sessionId)! - waits.get(a.sessionId)! || b.lastActive - a.lastActive)
    .filter(s => occupied(occupancy(s)))
}

/** A session's Home status as list_sessions and `hydra list --json` say it: what the board's probe reads (its thread's decision cards included), except that a session with no bridge is Disconnected without a probe of its screen (the status says so first, whatever the screen shows). */
const listedStatus = async (s: SessionInfo, cards: CardsByThread, items: ProjectedBoard): Promise<HomeStatus> => transport.has(s.sessionId) ? (await sessionStatus(s, cardsAndWaits(cards, s, items).waits)).status : 'disconnected'

/** `listedStatus` of each session, the decision log read once for all of them. */
export const listedStatuses = (sessions: SessionInfo[]): Promise<HomeStatus[]> => {
  const cards = readCards(nowMs()), items = boardNow()
  return Promise.all(sessions.map(s => listedStatus(s, cards, items)))
}

export const toBoardDecisions = (own: readonly Asked[], sessionName: string, urlOf?: (a: Asked) => string | undefined) =>
  own.map(a => { const url = urlOf?.(a); return { id: a.id, ...(a.session !== sessionName && { guest: true as const }), question: a.question, since: Date.parse(a.at), ...(a.case ? { case: a.case } : {}), ...(url ? { url } : {}) } })

/** Rows for the first `limit` of `live`, each with its status read by `probe` and its thread's decision cards (`cards`, read by the caller that ordered `live` by them); and every session past `limit` whose turn is the operator's (holdsOperatorTurn, its decision cards read); the rest are counted, not read. `now` is the clock every row's ages are drawn against (a test fixes it). */
async function rowsOf(live: SessionInfo[], limit: number, cards: CardsByThread, probe: Probe = sessionStatus, now: number = nowMs(), items = boardNow()): Promise<{ rows: SessionRow[]; more: number }> {
  // The cap limits the rows read and drawn, never which needs or active holds exist: a session whose turn is the operator's or that owns active holds past it is read all the same.
  const shown = [...live.slice(0, limit), ...live.slice(limit).filter(s => holdsOperatorTurn(cards, s, items) || !!ownerHoldsOf(s)?.length)]
  const read = shown.map(s => cardsAndWaits(cards, s, items))
  const statuses = await Promise.all(shown.map((s, i) => probe(s, read[i]!.waits)))
  const turns = shown.map((s, i) => effectiveTurnOf(s, statuses[i]!.status, now))
  const rows = shown.map((s, i): SessionRow => {
    const parentInfo = s.parentId ? registry.get(s.parentId) : undefined
    const host = s.sessionType === 'thread_guest' && !s.parentId ? registry.getByThread(s.threadId) : undefined
    const specialist = actsFor(s)
    const holders = specialist ? currentHydraConfig().specialists[specialist]?.homeLayout : undefined
    return {
      name: s.tmuxName,
      sessionId: s.sessionId,
      emoji: emojiOf(s),
      desc: s.description || s.topic || s.tmuxName,
      lastActive: s.lastActive,
      ...statuses[i]!,
      url: sessionUrl(s),
      watches: getWatchesBySession(s.sessionId),
      contextLinks: s.contextLinks ?? [],
      artifacts: s.artifacts ?? [],
      sessionType: s.sessionType,
      progress: withTurn(progressOf(s, items), turns[i]!),
      lender: lenderOf(s, turns[i]!),
      ...(turns[i]!.fact === 'status' ? { statusNeed: { move: turns[i]!.next!, moveUrl: turns[i]!.nextUrl, since: turns[i]!.since!, label: homeTroubleLabel(statuses[i]!.status) } } : {}),
      ...(s.reportOwedSince !== undefined ? { owesReport: true as const } : {}),
      openLines: openLines(s),
      ...askedAbove(s, items),
      decisions: toBoardDecisions(read[i]!.own, s.tmuxName, a => gateway.getMessageUrl(a.thread, a.messageId) ?? undefined),
      ...(toBoardHolds(ownerHoldsOf(s), s.tmuxName, sessionUrl(s)) ? { ownHolds: toBoardHolds(ownerHoldsOf(s), s.tmuxName, sessionUrl(s))! } : {}),
      now,
      parent: parentInfo ? { name: parentInfo.tmuxName, url: sessionUrl(parentInfo) } : undefined,
      ...(authorityId(s) ? { parentId: authorityId(s)! } : {}),
      ...(host && host !== s.sessionId ? { hostId: host } : {}),
      ...(holders ? { holders } : {}),
    }
  })
  return { rows, more: live.length - shown.length }
}

type RecentRow = {
  name: string
  desc: string
  duration?: string
  url: string
}

/**
 * The most recently finished threads, each with what its session said it did (its description). A thread whose session never described
 * itself (a placeholder opened to make a thread, a session that did nothing worth saying) has no outcome and is not listed; the prompt a
 * session was spawned with is what it was asked, never what was done, so it is not a stand-in. `except`: the thread of the board's own session.
 */
function getRecentCompleted(limit: number = MAX_RECENT_BLOCKS, include: (sessionId: string) => boolean = () => true, except?: string): RecentRow[] {
  const now = nowMs()
  const threads = [...threadRegistry.values()]
    .filter(t => t.description && t.threadId !== except && t.sessionHistory.at(-1)?.endedAt != null && include(t.sessionHistory.at(-1)!.sessionId))
    .sort((a, b) => b.lastActive - a.lastActive)
    .slice(0, limit)

  return threads.map(t => {
    const last = t.sessionHistory[t.sessionHistory.length - 1]
    const duration = last?.endedAt && last?.startedAt
      ? formatDuration(last.endedAt - last.startedAt)
      : last?.endedAt ? formatDuration(now - t.createdAt) : undefined
    return {
      name: last?.tmuxName ?? t.topic?.split('\n')[0].slice(0, 20) ?? '?',
      desc: t.description!,
      ...(duration ? { duration } : {}),
      url: t.threadUrl ?? '',
    }
  })
}

/**
 * The ended sessions whose end is trouble the operator has not seen (endIsTrouble): each is one need on the board, as a live session in a dialog is, with the thread as the move's link.
 * They have no row, so they come as On you rows of their own. `include`: the sessions a scoped board is of.
 */
function unseenCrashes(include: (sessionId: string) => boolean = () => true, except?: string): OnYouEnded[] {
  const crashed = threadRegistry.unseenCrashes().filter(c => c.thread.threadId !== except && include(c.last.sessionId)).map(c => ({ last: c.last, url: c.thread.threadUrl ?? '' }))
  const row = (sessionId: string, name: string, url: string, move: string, since: number): OnYouEnded => ({ sessionId, name, url, openLines: false, statusNeed: { move, ...(url ? { moveUrl: url } : {}), since, label: '⚠ Crashed' } })
  // A host that went down ends every session at once: the ones a boot close recorded are one item, not a flood of them, unless the
  // drawing asks for each (`eachCrash`).
  const host = gateway.homeDrawing?.eachCrash ? [] : crashed.filter(c => c.last.hostDown)
  const alone = host.length > 1 ? crashed.filter(c => !c.last.hostDown) : crashed
  const oldest = host.reduce((a, c) => c.last.endedAt! < a.last.endedAt! ? c : a, host[0]!)
  return [
    ...alone.map(c => row(c.last.sessionId, c.last.tmuxName, c.url, 'resume it (it crashed)', c.last.endedAt!)),
    ...(host.length > 1 ? [row('host-down', `${host.length} sessions`, oldest.url, 'resume each from its thread (the host went down)', oldest.last.endedAt!)] : []),
  ]
}

const waitOf = (since: number, now: number) => { const wait = waitMark(since, now); return wait ? { wait } : {} }

const PROGRESS_LINE_MAX = 140   // characters of a field
const DESCRIPTION_MAX = 80
const RECENT_DESCRIPTION_MAX = 60
const CI_WATCHES_MAX = 10
/** A row flags its progress as stale when the session is working and has been active this long after it last said it (a resume or a message to a finished session moves `lastActive` without work, so only a working one is asked). */
const PROGRESS_STALE_MS = 30 * 60_000

/** What a row's overview draws of the sessions folded into it, and the CI of the PRs it and they watch. */
function overviewContext(r: SessionRow, kids: readonly SessionRow[], shown: ReadonlySet<string>, known: readonly BoardKid[], ci: OverviewContext['ci']): OverviewContext {
  return {
    ...(r.statusNeed && !r.turnCarried ? { statusNeed: true as const } : {}),
    kids: kids.map(boardKid),
    known,
    shown,
    ci,
  }
}
const boardKid = (k: SessionRow): BoardKid => {
  // What an item that took this session's turn says (carriedText) is on that item, not again under its chip.
  const needs = needsOf(k).filter(n => carriedText(k, n) === undefined).map(({ text, key, decision }) => ({ text, ...(key ? { key } : {}), ...(decision ? { decision } : {}) }))
  // Needs you with no line to say it (its progress holds no open need) is still said, on its chip.
  const trouble = !QUIET_STATUSES.includes(k.status) ? homeStatusName(k.status) : k.status === 'needs_you' && !needs.length ? homeStatusName(k.status) : undefined
  const holder = k.progress?.holder
  return { sessionId: k.sessionId, name: k.name, emoji: k.emoji, url: k.url, needs, asks: k.status === 'needs_you', ...(k.turnCarried ? { carried: true as const } : {}), ...(holder && holder !== 'me' ? { holder } : {}), ...(k.owesReport ? { owesReport: true as const } : {}), ...(trouble ? { trouble } : {}) }
}

/** `own`: the board is of this session (its own thread's), so its overview is drawn in full; in a list of sessions it is compact. `kids`: the sessions folded into its overview (foldRows). */
function boardSession(r: SessionRow, shown: ReadonlySet<string>, listed: ReadonlySet<string>, own = false, kids: readonly SessionRow[] = [], known: readonly BoardKid[] = [], draw: Omit<OverviewDraw, 'order'> = {}): BoardSession {
  const p = r.progress
  // Everything the row says of its session's work is its items (itemsOf), stated or not: one overview, one drawing. An answered need is not an item (openLines). The board's own overview says what it is on, so its own line would say it twice.
  // A decision card is an item whether or not the session sent progress: a row with cards and no progress still draws them.
  const it = itemsOf(r)
  const stated = !!it.stated
  const watches = [r, ...kids].flatMap(k => k.watches), checkOf = checksOf(watches)
  const overview = p || it.items.length ? boardOverview({ ...(it.stated?.lead ? { lead: it.stated.lead } : {}), items: it.items }, stated, !own, r.now, i => (i.derived ? shown : listed).has(itemMark(r.sessionId, i)), overviewContext(r, kids, shown, known, new Map(watches.map(w => [prKey(w.prUrl), checkOf(w.prUrl)]))), { ...draw, ...(r.holders ? { order: r.holders } : {}) }) : undefined
  const selfOf = (own: OwnItem): OwnItem => {
    const { waitUntil, wokenAt, ...rest } = own
    const waitLine = waitStatusText(waitUntil, wokenAt, r.now)
    return { ...rest, ...(waitLine ? { waitLine } : {}) }
  }
  const board = { ...(overview && (overview.stated || overview.groups.length || overview.others) ? { overview } : {}), ...(it.self && (!own || !stated) && !(stated && overview?.groups.some(g => g.items.length)) && !listed.has(selfListedKey(r.sessionId)) ? { self: selfOf(it.self) } : {}) }
  return {
    sessionId: r.sessionId,
    ...(own ? { own: true as const } : {}),
    name: r.name,
    emoji: r.emoji,
    url: r.url,
    ...(r.parent ? { parent: r.parent } : {}),
    description: cutAtWord(r.desc, DESCRIPTION_MAX),
    age: ago(r.lastActive, r.now),
    holds: holdsNeed(r),
    activeAt: r.lastActive,
    status: { state: r.status, actionable: r.actionable, url: r.oauthUrl ?? r.url },
    ...(p || overview ? {
      progress: {
        // Newest artifacts first, as `links` has them.
        prs: [...r.watches.map(w => w.prUrl), ...r.artifacts.toReversed()],
        // The PRs a folded session watches are the row's too: no item holding one leaves it in this line, since that session has no row.
        ci: [...new Map(watches.map(w => [prKey(w.prUrl), w])).values()].slice(0, CI_WATCHES_MAX).map(w => ({ url: w.prUrl, number: w.prNumber, check: checkOf(w.prUrl) })),
        ...(p && r.status === 'working' && r.lastActive - p.at > PROGRESS_STALE_MS ? { stale: ago(p.at, r.now) } : {}),
        ...board,
      },
    } : {}),
    links: boardLinks({ watches: r.watches, artifacts: r.artifacts, contextLinks: r.contextLinks }),
  }
}

/** How the active gateway draws Home, and the layout it draws: `[home.<surface>]` when set, else the gateway's default. A platform with no Home draws no board, and a missing measure lists nothing rather than everything. */
/** `command`: the fixed layout of the command asked (`/sessions`); absent, the gateway's own default, which hydra.toml may set. */
/** The layout drawn: the command's own modules (`/sessions`), else those `[home.<surface>]` sets, else the gateway's default; the `line` of items and their `size` are `[home.<surface>]`'s whichever. */
const layoutOf = (dflt: HomeLayout | undefined, command: HomeLayout | undefined, set: HomeSetting | undefined): HomeLayout => {
  const base = command ?? (set?.modules ? { modules: set.modules, ...(set.treeRoot !== undefined ? { treeRoot: set.treeRoot } : {}) } : dflt ?? DEFAULT_LAYOUT)
  return { ...base, ...(set?.line ? { line: set.line } : {}), ...(set?.lines ? { lines: set.lines } : {}), ...(set?.size ? { size: set.size } : {}) }
}
const homeDrawn = (command?: HomeLayout): DrawOpts => {
  const d = gateway.homeDrawing
  return d ? { fits: d.fits, nests: d.nests, ...(d.uncut ? { uncut: true as const } : {}), ...(d.keepLongIdle ? { keepLongIdle: true as const } : {}), layout: layoutOf(d.layout, command, currentHydraConfig().home?.[d.surface]), ...(gateway.botName ? { agent: gateway.botName } : {}), ...(currentHydraConfig().tickets ? { tickets: currentHydraConfig().tickets } : {}) } : { fits: () => false }
}

/** Whether the session holds a need on the operator: the one reading, carried on the BoardSession as `holds`. */
const holdsNeed = (r: SessionRow): boolean => needsOf(r).length > 0
const isLongIdle = (r: SessionRow) => r.status === 'idle' && r.now - r.lastActive > LONG_IDLE_MS

/**
 * The sessions folded into an overview-sending row, by that row's id. A row that sends an overview says what it carries, so the
 * sessions under it (at any depth, by authority) are not rows of their own: the items name the ones working on them (`builder`), the
 * rest are counted in one line. A row keeps its own when it sends an overview itself, or has been idle over a day
 * with no item naming it (the idle line takes it). The board's own session roots its tree even when it too is idle; any other
 * root idle over a day has no row to fold into.
 */
/**
 * Every row with the turns of the sessions under it beside it (`turns`, turnsUnder), for an overview item that names one as its builder and follows it
 * to follow (itemsFollowing); and `turnCarried` on a session whose turn some item took, so a status or declared "you" of it that the item says is counted
 * and listed once, as that item. A row's own status stays what waitsOnOperator says of its items as stored: an item that follows a builder is not read there.
 */
function withBuilderTurns(rows: SessionRow[]): SessionRow[] {
  if (!rows.some(r => r.progress?.overview?.items.some(i => i.builder && !i.notStarted))) return rows
  const lenders = rows.flatMap(r => r.lender ? [r.lender] : [])
  const withTurns = rows.map(r => ({ ...r, turns: turnsUnder(r.sessionId, lenders) }))
  const took = new Set(withTurns.flatMap(o => itemsFollowing(o.progress?.overview?.items ?? [], o).flatMap(f => f.took ? [f.took.sessionId] : [])))
  return withTurns.map(r => took.has(r.sessionId) ? { ...r, turnCarried: true as const } : r)
}

/** `tree`: the tree_root keeps its own row whatever it sends, and no session inside the tree is folded into a row outside it. */
function foldRows(rows: SessionRow[], own?: string, tree?: { root: string; inside: ReadonlySet<string> }, keepLongIdle?: true): Map<string, SessionRow[]> {
  const sends = (r: SessionRow) => !!r.progress?.overview
  // A row with any progress says what it carries (its overview, stated or derived: itemsOf), so the sessions under it fold into it; one that states an overview itself keeps its row.
  const into = rollUp(rows.map(r => ({ sessionId: r.sessionId, parentId: r.parentId, root: !!r.progress && (r.sessionId === own || r.sessionId === tree?.root || !!keepLongIdle || !isLongIdle(r)), stays: sends(r) || r.sessionId === tree?.root })))
  const byId = new Map(rows.map(r => [r.sessionId, r]))
  const folded = new Map<string, SessionRow[]>()
  // The row a session is drawn in: the nearest ancestor that keeps a row. A session folded into one that is itself folded goes on to that one's row, so no session is left in a row that is not drawn.
  // Sessions that name each other as parent (a cycle) have no ancestor to fold into. One that sends an overview keeps its row (it is not in `into`), and the others fold into the nearest one that does; with none, the first read that has progress and is not idle over a day (the board's own session first, then one that needs the operator, then the most recently active) keeps its row and the rest fold into it.
  for (const id of into.keys()) for (let p = into.get(id), n = 0; p && n <= rows.length; p = into.get(p), n++) if (p === id) { into.delete(id); break }
  const home = (id: string): string | undefined => {
    const up = into.get(id)
    if (!up) return undefined
    const root = home(up) ?? up
    const kid = byId.get(id)!, named = openItems(byId.get(root)!.progress!.overview).some(i => i.builder?.toLowerCase() === kid.name.toLowerCase())
    return !keepLongIdle && isLongIdle(kid) && !named ? undefined : root
  }
  for (const id of into.keys()) {
    const rootId = home(id)
    if (rootId && !(tree?.inside.has(id) && !tree.inside.has(rootId))) folded.set(rootId, [...folded.get(rootId) ?? [], byId.get(id)!])
  }
  for (const kids of folded.values()) kids.sort((a, b) => b.lastActive - a.lastActive)
  return folded
}

/**
 * The board of `rows` (and `more` counted past them), the finished sessions in `recent`, as of `at`. Rows go what wants the operator
 * first, then working, then idle, each most recently active first. `scope` is set on a board of one session's tree (its `rows` are
 * that tree's): `own`, that session while it is live, stays ahead of the rest and keeps its row. A row idle past LONG_IDLE_MS is named
 * in `longIdle` instead unless `keepLongIdle` is set.
 */
type DrawOpts = { fits: OnYouFits; layout?: HomeLayout; /** The gateway nests a session's children under it (a tree module) instead of rolling them into its row. */ nests?: boolean; /** The agent the board belongs to, named in its On me group. */ agent?: string; /** Every item of On you, On me and On others is listed, none counted in `more` (HomeDrawing.uncut). */ uncut?: true; /** Keep live sessions idle past LONG_IDLE_MS as normal rows instead of collapsing them into `longIdle` (HomeDrawing.keepLongIdle). */ keepLongIdle?: true; /** Where a ticket key opens (`[tickets] url`); absent: none is linked. */ tickets?: TicketLinks }
type OnYouEnded = Parameters<typeof onYouOf>[0][number]
type BoardOpts = DrawOpts & { title?: string; at?: number; scope?: { own?: string; rootName?: string }; /** Optional holder filter (`/action_items who`). */ who?: string; /** Keep parent and builder items separately when they name different external holders (used by `who` and autocomplete). */ distinctHolders?: true; /** Ended sessions whose crash is unseen (unseenCrashes): needs on the operator with no row. */ ended?: OnYouEnded[]; /** Active holds on ended threads (endedThreadHolds): drawn in the board's Holds block. */ endedHolds?: BoardHold[] }

/** The session a row hangs under: the one that spawned it, else the host whose thread it is a guest in. */
const upOf = (r: SessionRow): string | undefined => r.parentId ?? r.hostId

/** The names of `rows` and the sessions under them, as the one line of sessions idle over a day. */
const namesOf = (rows: readonly BoardSession[]): { name: string; url: string }[] => rows.flatMap(r => [{ name: r.name, url: r.url }, ...namesOf(r.children ?? [])])

function buildBoard(listed0: SessionRow[], more: number, recent: RecentRow[], opts: BoardOpts): HomeBoard {
  const first = opts.scope?.own
  const at = opts.at ?? nowMs()
  const who = opts.who?.trim() || undefined
  const distinctHolders: true | undefined = who || opts.distinctHolders ? true : undefined
  const keepExtraCards: true | undefined = who ? true : undefined
  const baseLayout = opts.layout ?? DEFAULT_LAYOUT
  const layout = who ? { ...baseLayout, modules: NEEDS_LAYOUT.modules } : baseLayout
  const fits: OnYouFits = who ? () => true : opts.fits
  const uncut: true | undefined = who ? true : opts.uncut
  const has = (m: HomeModule) => layout.modules.includes(m)
  const tree = has('tree')
  // Trouble is a mark on an item, not a section. Where the layout draws no tree there is no row to carry a session's status, so a session in trouble that holds no need yet is given one: a derived item, tagged with the trouble, in the holder group of whoever must act (the operator). A Needs you with no line to say what keeps the line `needs you`.
  // The live sessions by name: a builder chip links to its thread, and a step held by one of them is hydra's own (itemsOf), on every layout.
  const names = new Map(listed0.map(r => [r.name.toLowerCase(), r.url] as const))
  const withTrouble = (r: SessionRow): SessionRow => {
    const move = homeTroubleMove(r.status)
    return { ...r, names, ...(opts.tickets ? { tickets: opts.tickets } : {}), ...(!tree && move && !r.statusNeed ? { statusNeed: { move, moveUrl: r.url, since: r.lastActive, label: homeTroubleLabel(r.status) } } : {}) }
  }
  const rows = withBuilderTurns(listed0).map(withTrouble)
  const nested = tree && !!opts.nests
  // `tree_root`: the tree is of one session and the ones under it. A session outside it still shows when it is in trouble or holds a need. Which rows stay on the board is decided first, and only those are folded: a session never folds into a row that is not drawn, and the root always has its own row.
  const rootName = who ? undefined : opts.layout?.treeRoot
  const root = rootName === undefined ? undefined : rows.find(r => r.name.toLowerCase() === rootName.toLowerCase())
  const inside = root ? descendants(rows, root) : undefined
  const outsideRows = inside ? rows.filter(r => !inside.has(r.sessionId) && !inTrouble(r.status) && !holdsNeed(r)) : []
  const gone = new Set(outsideRows.map(r => r.sessionId))
  // Where a layout draws no tree, the board has no row to hold what a session says: only a session in trouble is drawn, and nothing is rolled up.
  const folded = tree && !nested ? foldRows(rows.filter(r => !gone.has(r.sessionId)), first, root && inside ? { root: root.sessionId, inside } : undefined, opts.keepLongIdle) : new Map<string, SessionRow[]>()
  const foldedIds = new Set([...folded.values()].flat().map(k => k.sessionId))
  const drawn = tree ? rows.filter(r => !foldedIds.has(r.sessionId) && !gone.has(r.sessionId)) : []
  // A session wants the operator as much as the most urgent one under it: the rank of a row is the lowest of its folded sessions' and its own (nested: of its subtree).
  const under = nested ? new Map(nest(drawn, upOf).children) : undefined
  const rankOf = (r: SessionRow): number => Math.min(homeStatusRank(r.status), ...(folded.get(r.sessionId) ?? []).map(k => homeStatusRank(k.status)), ...(under?.get(r.sessionId) ?? []).map(rankOf))
  const byWant = (a: SessionRow, b: SessionRow) => rankOf(a) - rankOf(b) || b.lastActive - a.lastActive
  // Every row's needs reach the On you, those of a folded session included (the row it was in is gone).
  const gather = rows.map(r => ({ ...r, ...(folded.has(r.sessionId) ? { kids: folded.get(r.sessionId)!.map(boardKid) } : {}), ...((foldedIds.has(r.sessionId) || !tree) && r.status === 'needs_you' && !holdsNeed(r) && !r.askedAbove ? { silentSince: r.lastActive } : {}) }))
  // The board's own row can draw its session's items only where the layout draws rows (a tree): with none, the groups list them.
  const groupScope = opts.scope && { ...opts.scope, ownRow: tree }
  // Where the layout draws no On you, no module lists a need: each row draws its own.
  const { onYou, shown, listed: youListed } = has('on_you') ? onYouOf([...gather, ...(opts.ended ?? [])], fits, at, groupScope, uncut, keepExtraCards) : { onYou: null, shown: new Set<string>(), listed: new Set<string>() }
  const me = has('on_me') ? heldOf(gather, 'me', fits, at, groupScope, uncut, distinctHolders) : { held: null, listed: new Set<string>() }
  const others = has('on_others') ? heldOf(gather, 'others', fits, at, groupScope, uncut, distinctHolders) : { held: null, listed: new Set<string>() }
  const notStarted = has('on_others') ? heldOf(gather, 'not_started', fits, at, groupScope, uncut) : { held: null, listed: new Set<string>() }
  const listed = new Set([...youListed, ...me.listed, ...others.listed, ...notStarted.listed])
  const unfolded = rows.filter(o => !foldedIds.has(o.sessionId)).map(boardKid)
  const session = (r: SessionRow, isOwn = false) => boardSession(r, shown, listed, isOwn, folded.get(r.sessionId), unfolded.filter(k => k.sessionId !== r.sessionId), { ...(nested ? { plain: true as const } : {}), ...(opts.agent ? { agent: opts.agent } : {}) })
  // A subtree is on the idle line only when every session in it, at any depth, is idle over a day: one that is not (working, or in trouble) keeps its row.
  const activeBelow = (r: SessionRow): boolean => (under?.get(r.sessionId) ?? []).some(c => !idleRow(c) || activeBelow(c))
  // The tree_root is never on the idle line: it is the board's own row.
  const idleRow = (r: SessionRow) => !opts.keepLongIdle && isLongIdle(r) && r.sessionId !== root?.sessionId
  const idle = (r: SessionRow) => idleRow(r) && !(nested && activeBelow(r))
  let sessions: BoardSession[]
  let longIdle: HomeBoard['longIdle'] = []
  if (nested) {
    // Every session once: a root (no live parent in the board) with its children under it, those that want the operator first. A subtree idle over a day is one line of names.
    const { roots, children } = nest(drawn, upOf)
    const build = (r: SessionRow, isOwn = false): BoardSession => {
      const kids = (children.get(r.sessionId) ?? []).sort(byWant).map(k => build(k))
      return { ...session(r, isOwn), ...(kids.length ? { children: kids } : {}) }
    }
    const ordered = [...roots.filter(r => r.sessionId === first), ...roots.filter(r => r.sessionId !== first).sort(byWant)]
    const live = ordered.filter(r => !idle(r) || r.sessionId === first)
    sessions = live.map(r => build(r, r.sessionId === first))
    if (has('idle')) longIdle = namesOf(ordered.filter(r => !live.includes(r)).map(r => build(r)))
  } else {
    const own = drawn.filter(r => r.sessionId === first)
    const rest = drawn.filter(r => r.sessionId !== first).sort(byWant)
    sessions = [...own.map(r => session(r, true)), ...rest.filter(r => !idleRow(r)).map(r => session(r))]
    if (has('idle')) longIdle = rest.filter(idleRow).map(r => ({ name: r.name, url: r.url }))
  }
  // Every session is a row, rolled into one, on the idle line, outside the tree_root (counted), or counted here.
  // The two sets are disjoint: only rows that stay on the board are folded.
  const undrawn = rows.length - gone.size - foldedIds.size - rowCount(sessions) - longIdle.length - (tree ? 0 : rows.filter(r => inTrouble(r.status)).length)
  // Collect every hold already drawn inline on an item, need, or session row; any remaining live holds (outlived case or unshown layout) + ended-thread holds go into the board's Holds block.
  const collectIds = (ss: readonly BoardSession[]): string[] => ss.flatMap(s => [
    ...(s.progress?.self?.holds?.map(h => h.id) ?? []),
    ...(s.progress?.overview?.groups.flatMap(g => g.items.flatMap(i => i.holds?.map(h => h.id) ?? [])) ?? []),
    ...collectIds(s.children ?? []),
  ])
  const attachedIds = new Set([
    ...(onYou?.needs.flatMap(n => n.holds?.map(h => h.id) ?? []) ?? []),
    ...(me.held?.items.flatMap(n => n.holds?.map(h => h.id) ?? []) ?? []),
    ...(others.held?.items.flatMap(n => n.holds?.map(h => h.id) ?? []) ?? []),
    ...(notStarted.held?.items.flatMap(n => n.holds?.map(h => h.id) ?? []) ?? []),
    ...collectIds(sessions),
  ])
  const standaloneHolds = dedupeHolds([
    ...rows.flatMap(r => (r.ownHolds ?? []).filter(h => !attachedIds.has(h.id)).map(h => ({ ...h, session: { name: r.name, url: r.url } }))),
    ...(opts.endedHolds ?? []),
  ])
  const board: HomeBoard = {
    title: opts.title ?? 'Active Sessions',
    scoped: !!opts.scope,
    // On a board scoped to a session, "me" is that session; an unscoped board's is the agent (the bot).
    ...((first ? rows.find(r => r.sessionId === first)?.name : undefined) ?? opts.agent ? { agent: (first ? rows.find(r => r.sessionId === first)?.name : undefined) ?? opts.agent! } : {}),
    sessions,
    more,
    longIdle,
    layout: layout.modules,
    ...(layout.size === 'small' ? { size: 'small' as const } : {}),
    line: Object.fromEntries(LINE_MODULES.map(m => [m, lineOf(layout, m)])) as HomeBoard['line'],
    nested,
    ...(!who && (undrawn || (!has('recent') && recent.length)) ? { notListed: { sessions: undrawn, idle: tree, recent: has('recent') ? 0 : recent.length } } : {}),
    ...(opts.tickets ? { tickets: opts.tickets } : {}),
    ...(outsideRows.length && root ? { outside: { root: root.name, count: outsideRows.length } } : {}),
    ...(rootName !== undefined && !root ? { rootMissing: rootName } : {}),
    onYou,
    onMe: me.held,
    onOthers: others.held,
    ...(notStarted.held && (notStarted.held.items.length || notStarted.held.more) ? { notStarted: notStarted.held } : {}),
    ...(standaloneHolds.length ? { holds: standaloneHolds } : {}),
    recent: has('recent') ? recent.map(r => ({ name: r.name, description: cutAtWord(r.desc, RECENT_DESCRIPTION_MAX), ...(r.duration ? { duration: r.duration } : {}), url: r.url })) : [],
    at,
  }
  if (!who) return board
  const liveNames = new Map(listed0.map(r => [r.name.toLowerCase(), r.name] as const))
  const scopeName = opts.scope ? (opts.scope.rootName ?? (first ? rows.find(r => r.sessionId === first)?.name : undefined) ?? opts.title) : undefined
  return filterBoardWho(board, who, liveNames, scopeName)
}

/** `root` and every row under it, by parent. */
function descendants(rows: readonly SessionRow[], root: SessionRow): Set<string> {
  const out = new Set([root.sessionId])
  for (let grew = true; grew;) {
    grew = false
    for (const r of rows) if (upOf(r) && out.has(upOf(r)!) && !out.has(r.sessionId)) { out.add(r.sessionId); grew = true }
  }
  return out
}

/**
 * The board on demand, asked for in `channelId`, the first `rows` sessions read, and any past them whose turn is the operator's (the rest counted): from a session's thread, that session
 * and every session it spawned at any depth (homeScope), its own row first while it is live; anywhere else, or with `all`, every session.
 * Asks that arrive while the same board is being built share it, so a burst of them reads each status once.
 */
function homeBoards(probe: Probe = sessionStatus): (channelId: string, all: boolean, rows: number, layout?: HomeLayout, who?: string) => Promise<HomeBoard> {
  const building = new Map<string, Promise<HomeBoard>>()
  const build = async (scope: ReturnType<typeof homeScope>, channelId: string, rows: number, layout?: HomeLayout, who?: string): Promise<HomeBoard> => {
    const cards = readCards(nowMs()), items = boardNow(scope?.has, runs), left = endedAsks(items, runs)   // `left` now: one that dies while the rows are read has its row
    // With `who`, read every live session (past the 40-row cap and idle-for-days sessions alike) so no item for that holder is missed.
    const limit = who ? Infinity : rows
    if (!scope) {
      const { rows: shown, more } = await rowsOf(liveSessions(cards, undefined, undefined, items), limit, cards, probe, nowMs(), items)
      return buildBoard(shown, more, getRecentCompleted(), { ended: [...unseenCrashes(), ...left], endedHolds: endedThreadHolds(), ...homeDrawn(layout), ...(who ? { who } : {}) })
    }
    const own = registry.getByThread(channelId)
    const { rows: shown, more } = await rowsOf(liveSessions(cards, s => scope.has(s.sessionId), own, items), limit, cards, probe, nowMs(), items)
    return buildBoard(shown, more, getRecentCompleted(MAX_RECENT_BLOCKS, scope.has, channelId), { title: `${scope.rootName}'s board`, scope: { own, rootName: scope.rootName }, ended: [...unseenCrashes(scope.has, channelId), ...left], endedHolds: endedThreadHolds(scope), ...homeDrawn(layout), ...(who ? { who } : {}) })
  }
  return (channelId, all, rows, layout, who) => {
    const scope = all ? null : homeScope(channelId)
    const filter = who?.trim() || undefined
    const key = `${scope ? channelId : 'all'} ${filter ? 'all' : rows} ${layout?.modules.join(',') ?? ''} ${filter ?? ''}`
    let board = building.get(key)
    if (!board) {
      board = build(scope, channelId, rows, layout, filter).finally(() => building.delete(key))
      building.set(key, board)
    }
    return board
  }
}

export const homeBoardFor = homeBoards()

/**
 * The board's rows purely from in-memory state (zero tmux or liveness calls): the sessions the daemon holds in memory (connected, or not
 * closed in thread history), each at the status hydra knows without reading its screen.
 */
function rowsHeld(now: number, held: (s: SessionInfo) => boolean, items: ProjectedBoard, include: (sessionId: string) => boolean = () => true): SessionRow[] {
  const cards = readCards(now)
  const live = [...registry.values()].filter(s => held(s) && include(s.sessionId))
  return live.map((s): SessionRow => {
    const { own: ownCards, waits } = cardsAndWaits(cards, s, items)
    const status: HomeStatus = confirmedStatus(s) ?? (waits ? 'needs_you' : 'working')
    const turn = effectiveTurnOf(s, status, now)
    const parentInfo = s.parentId ? registry.get(s.parentId) : undefined
    const host = s.sessionType === 'thread_guest' && !s.parentId ? registry.getByThread(s.threadId) : undefined
    return {
      name: s.tmuxName,
      sessionId: s.sessionId,
      emoji: emojiOf(s),
      desc: s.description || s.topic || s.tmuxName,
      lastActive: s.lastActive,
      status,
      actionable: false,
      oauthUrl: null,
      url: sessionUrl(s),
      watches: [],
      contextLinks: [],
      artifacts: [],
      sessionType: s.sessionType,
      progress: withTurn(saidOf(s, items), turn),
      lender: lenderOf(s, turn),
      ...(turn.fact === 'status' ? { statusNeed: { move: turn.next!, moveUrl: turn.nextUrl, since: turn.since!, label: homeTroubleLabel(status) } } : {}),
      openLines: openLines(s),
      ...askedAbove(s, items),
      decisions: toBoardDecisions(ownCards, s.tmuxName),
      now,
      parent: parentInfo ? { name: parentInfo.tmuxName, url: sessionUrl(parentInfo) } : undefined,
      ...(authorityId(s) ? { parentId: authorityId(s)! } : {}),
      ...(host && host !== s.sessionId ? { hostId: host } : {}),
    }
  })
}

/** What waits on the operator, as the board lists it, from `rowsHeld` alone. */
export function needsHeld(now = nowMs()): BoardNeed[] {
  const held = heldLive(), items = boardNow(undefined, held)
  return onYouOf([...withBuilderTurns(rowsHeld(now, held, items)), ...endedAsks(items, held)], () => true, now, undefined, true).onYou?.needs ?? []
}

/**
 * Distinct holders currently holding items in this scope, for Discord `/action_items who` autocomplete: from `rowsHeld`, since a slightly stale suggestion is preferred over blocking the daemon on tmux probes per keystroke.
 */
export async function homeHoldersFor(channelId: string, all: boolean): Promise<string[]> {
  const now = nowMs()
  const scope = all ? null : homeScope(channelId)
  const own = scope ? registry.getByThread(channelId) : undefined
  const held = heldLive(), items = boardNow(scope?.has, held), rows = rowsHeld(now, held, items, id => !scope || scope.has(id))
  const board = buildBoard(rows, 0, [], {
    at: now,
    fits: () => true,
    uncut: true,
    distinctHolders: true,
    layout: NEEDS_LAYOUT,
    ended: [...(scope ? unseenCrashes(scope.has, channelId) : unseenCrashes()), ...endedAsks(items, held)],
    ...(scope ? { scope: { own, rootName: scope.rootName }, title: `${scope.rootName}'s board` } : {}),
  })
  return holdersOf(board)
}

function homeTabUser(): string | null {
  if (!gateway.publishHomeTab) return null
  return operatorIds()[0] ?? null
}

/** The most sessions a Home tab that draws the board reads; the rest are counted. */
const HOME_TAB_SESSIONS = 60

let publishedKey = ''

/** Everything the tab draws, as one string: what a publish compares to skip itself when nothing changed. Not the clock's: the board's own time, the ages ("5m ago"), the "progress last updated" text and the last-active times move on their own and are refreshed by the periodic publish. */
const boardKey = (board: HomeBoard): string => Bun.hash(JSON.stringify(board, (k, v) => k === 'age' || k === 'stale' || k === 'activeAt' || k === 'at' ? undefined : v)).toString(36)

/** The Home tab's board: the classic one, unless hydra.toml sets a layout for the surface this gateway draws, which draws the board the layout names. */
async function tabBoard(): Promise<{ board: ClassicBoard | HomeBoard; key: string }> {
  // The Home tab is the classic board unless hydra.toml sets a layout for the surface this gateway draws.
  const d = gateway.homeDrawing
  if (!d || !currentHydraConfig().home?.[d.surface]?.modules) return classicTab()
  const board = await homeBoardFor('', true, HOME_TAB_SESSIONS)
  return { board, key: boardKey(board) }
}

async function publish(onlyIfStatusChanged: boolean): Promise<void> {
  const userId = homeTabUser()
  if (!userId || !gateway.publishHomeTab) return
  const { board, key } = await tabBoard()
  if (onlyIfStatusChanged && key === publishedKey) return

  try {
    await gateway.publishHomeTab(userId, board)
    publishedKey = key
  } catch (err) {
    process.stderr.write(`dashboard: home tab publish failed for ${userId}: ${err}\n`)
  }
}

function coalesced(run: (onlyIfStatusChanged: boolean) => Promise<void>): (onlyIfStatusChanged?: boolean) => Promise<void> {
  let updating = false
  let queuedFull = false
  return async (onlyIfStatusChanged = false) => {
    if (updating) {
      if (!onlyIfStatusChanged) queuedFull = true
      return
    }
    updating = true
    let next = onlyIfStatusChanged
    for (;;) {
      queuedFull = false
      try {
        await run(next)
      } catch (err) {
        process.stderr.write(`dashboard: update failed: ${err}\n`)
      }
      if (!queuedFull) break
      next = false
    }
    updating = false
  }
}

const doUpdate = coalesced(publish)

export function refreshDashboard(): void {
  if (debounceTimer) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => void doUpdate(), DEBOUNCE_MS)
}

export function refreshDashboardNow(): void {
  if (debounceTimer) clearTimeout(debounceTimer)
  void doUpdate()
}

/** Subscribe dashboard refreshes to session events (e.g. a waiting session woken by an inbound message). Called by bindDaemon(). */
export function bindDashboard(): () => void {
  const offs = [
    on('session:woken', () => refreshDashboard(), 'dashboard: refresh when a waiting session is woken'),
    ...(drawsChats() ? [on('session:need-answered', () => refreshDashboard(), 'dashboard: refresh when the operator answers a session')] : []),
    on('waits:changed', () => refreshDashboard(), 'dashboard: refresh when a wait is set or ends'),
    on('session:holds-changed', () => refreshDashboard(), 'dashboard: refresh when a hold is set or lifted'),
    on('items:changed', () => refreshDashboard(), 'dashboard: refresh when an item changes or ends'),
  ]
  return () => { for (const off of offs) off() }
}

/** Periodic fallback refresh — keeps the dashboard fresh even when no session changes occur. daemon.ts starts it once at boot. */
export function startDashboardTimers(): void {
  setInterval(() => timed('dashboard', () => void doUpdate()), PERIODIC_REFRESH_MS)

  setInterval(() => timed('dashboard-status', () => void doUpdate(true)), STATUS_CHECK_MS)
}

export const __test = process.env.NODE_ENV === 'test' ? { boardKey, publish, tabBoard, coalesced, buttonTarget, buildBoard, rowsOf, liveSessions, homeBoards, withBuilderTurns } : undefined
