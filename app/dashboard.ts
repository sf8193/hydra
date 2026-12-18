/**
 * Dashboard — the Home board: auto-updating in Slack's App Home tab, and on demand where a gateway offers it (Discord's `/home`).
 */

import { gateway, PLATFORM } from '../infra/config.js'
import { boardOverview, type BuilderTurn, carriedText, itemsFollowing, itemsOf, turnsUnder, type TurnLender, LONG_IDLE_MS, needsOf, onYouOf, rollUp, waitMark, type BoardKid, type BoardSession, type HomeBoard, type HomeStatus, type TurnFact, type OnYouFits, type OverviewContext } from '../shared/home-board.js'
import { authorityId, registry, threadRegistry, type SessionInfo, type SessionProgress } from '../sessions/registry.js'
import { emojiOf, sessionUrl } from '../sessions/anchor-state.js'
import { transport } from '../sessions/bridge-transport.js'
import { formatDuration } from '../infra/util.js'
import { operatorIds } from '../sessions/access.js'
import { getWatchesBySession, type WatchEntry } from '../connectors/github/pr-watch.js'
import { boardLinks } from '../infra/artifacts.js'
import { sessionLiveAsync } from '../sessions/session-activity.js'
import { homeRecoverable, homeStatus, homeStatusName, homeStatusRank, needsOperator, openLines, standingProgress, withTurn } from '../infra/home-status.js'
import { effectiveTurnOf, lenderOf } from './turn.js'
import { confirmedStuckState, homeActionable } from './pane-probe.js'
import type { BlockingState } from '../engines/engine-adapter.js'
import { occupancy } from '../sessions/session-reachability.js'
import { daemonPastOrphanGrace, occupied } from '../sessions/occupancy.js'
import { timed } from '../shared/loop-watch.js'
import { ago } from './progress.js'
import { cutAtWord } from '../shared/text.js'
import { homeScope } from './home-scope.js'
const DEBOUNCE_MS = 2000
const PERIODIC_REFRESH_MS = 5 * 60 * 1000
const STATUS_CHECK_MS = 20_000
// The Home tab's rows. Each session = up to 3 blocks (section + context + divider). Slack caps views at 100.
// Counted out: 25 sessions = 74 (a divider between rows), the header and the On you section with its divider = 3, the idle line and its
// divider = 2, "more not shown" = 1, Recent = 7, the spawn input with its divider, spacer and timestamp = 4: 91. slack-home.test.ts holds it.
const MAX_SESSION_BLOCKS = 25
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
  oauthUrl: string | null
  progress?: SessionProgress & { by?: TurnFact }
  /** What its status holds it on the operator for, and since when hydra first read it (OnYouRow.statusNeed). */
  statusNeed?: { move: string; moveUrl?: string; since: number }
  /** Its effective turn, when it has one: an overview item that names it as `builder` draws this (itemsOf). */
  /** What it lends an item that follows it (lenderOf), when its turn is read. */
  lender?: TurnLender
  /** The turn of every live session on the board, and whether an item takes this session's (buildBoard). */
  turns?: ReadonlyMap<string, BuilderTurn>
  turnCarried?: true
  /** It owes its parent a report (the report guard's debt): a chip of it in the parent's overview says so. */
  owesReport?: true
  /** Its Progress has `needs_you` lines the operator has not answered (openLines): only then are they shown. */
  openLines: boolean
  now: number
}

type Probe = (s: SessionInfo) => Promise<{ status: HomeStatus; actionable: boolean; oauthUrl: string | null }>

const sessionStatus: Probe = async s => {
  const { live, working } = await sessionLiveAsync(s)
  const stuck = confirmedStuckState(s.tmuxName)
  const status = homeStatus({
    connected: transport.has(s.sessionId),
    live,
    working,
    stuck: stuck?.kind ?? null,
    waitsOnOperator: needsOperator(s),
  })
  return { status, ...buttonTarget(status, stuck, s.sessionType, daemonPastOrphanGrace()) }
}

function buttonTarget(status: HomeStatus, stuck: BlockingState | null, sessionType: string, daemonWarm: boolean): { actionable: boolean; oauthUrl: string | null } {
  return {
    actionable: status === 'disconnected' ? homeRecoverable(sessionType, stuck, daemonWarm) : !stuck || homeActionable(stuck),
    oauthUrl: status === 'login_required' ? stuck?.oauthUrl ?? null : null,
  }
}

/**
 * The live sessions `include` keeps, in the order their statuses are read: `first` (when given), then those whose Progress waits on the
 * operator (known without a probe, so a row cap never hides them), then the most recently active.
 */
function liveSessions(include: (s: SessionInfo) => boolean = () => true, first?: string): SessionInfo[] {
  return [...registry.values()].filter(include)
    .sort((a, b) => Number(b.sessionId === first) - Number(a.sessionId === first)
      || Number(needsOperator(b)) - Number(needsOperator(a)) || b.lastActive - a.lastActive)
    .filter(s => occupied(occupancy(s)))
}

/** A session's Home status as list_sessions and `hydra list --json` say it: what the board's probe reads, except that a session with no bridge is Disconnected without a probe of its screen (the status says so first, whatever the screen shows). */
export const listedStatus = async (s: SessionInfo): Promise<HomeStatus> => transport.has(s.sessionId) ? (await sessionStatus(s)).status : 'disconnected'

/** Rows for the first `limit` of `live`, each with its status read by `probe`; the rest are counted, not read. `now` is the clock every row's ages are drawn against (a test fixes it). */
async function rowsOf(live: SessionInfo[], limit: number, probe: Probe = sessionStatus, now: number = Date.now()): Promise<{ rows: SessionRow[]; more: number }> {
  const shown = live.slice(0, limit)
  const statuses = await Promise.all(shown.map(probe))
  const turns = shown.map((s, i) => effectiveTurnOf(s, statuses[i]!.status, now))
  const rows = shown.map((s, i): SessionRow => {
    const parentInfo = s.parentId ? registry.get(s.parentId) : undefined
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
      progress: withTurn(standingProgress(s), turns[i]!),
      lender: lenderOf(s, turns[i]!),
      ...(turns[i]!.fact === 'status' ? { statusNeed: { move: turns[i]!.next!, moveUrl: turns[i]!.nextUrl, since: turns[i]!.since! } } : {}),
      ...(s.reportOwedSince !== undefined ? { owesReport: true as const } : {}),
      openLines: openLines(s),
      now,
      parent: parentInfo ? { name: parentInfo.tmuxName, url: sessionUrl(parentInfo) } : undefined,
      ...(authorityId(s) ? { parentId: authorityId(s)! } : {}),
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
  const now = Date.now()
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

const waitOf = (since: number, now: number) => { const wait = waitMark(since, now); return wait ? { wait } : {} }

const PROGRESS_LINE_MAX = 140   // characters of a field
const DESCRIPTION_MAX = 80
const RECENT_DESCRIPTION_MAX = 60
const CI_WATCHES_MAX = 10
/** A row flags its progress as stale when the session is working and has been active this long after it last said it (a resume or a message to a finished session moves `lastActive` without work, so only a working one is asked). */
const PROGRESS_STALE_MS = 30 * 60_000

/** What a row's overview draws of the sessions folded into it, and the CI of the PRs it and they watch. */
function overviewContext(r: SessionRow, kids: readonly SessionRow[], shown: ReadonlySet<string>, others: readonly SessionRow[]): OverviewContext {
  return {
    ...(r.statusNeed && !r.turnCarried ? { statusNeed: true as const } : {}),
    kids: kids.map(boardKid),
    known: others.map(boardKid),
    shown,
    ci: new Map([r, ...kids].flatMap(k => k.watches.map(w => [w.prUrl, w.lastCheckStatus] as const))),
  }
}
const boardKid = (k: SessionRow): BoardKid => {
  // What an item that took this session's turn says (carriedText) is on that item, not again under its chip.
  const lines = needsOf(k).filter(n => carriedText(k, n) === undefined).map(n => n.text)
  // Needs you with no line to say it (its progress holds no open need) is still said, on its chip.
  const trouble = !QUIET.includes(k.status) ? homeStatusName(k.status) : k.status === 'needs_you' && !lines.length ? homeStatusName(k.status) : undefined
  const holder = k.progress?.holder
  return { sessionId: k.sessionId, name: k.name, emoji: k.emoji, url: k.url, lines, asks: k.status === 'needs_you', ...(k.turnCarried ? { carried: true as const } : {}), ...(holder && holder !== 'me' ? { holder } : {}), ...(k.owesReport ? { owesReport: true as const } : {}), ...(trouble ? { trouble } : {}) }
}

/** `own`: the board is of this session (its own thread's), so its overview is drawn in full; in a list of sessions it is compact. `kids`: the sessions folded into its overview (foldRows). */
function boardSession(r: SessionRow, shown: ReadonlySet<string>, listed: ReadonlySet<string>, own = false, kids: readonly SessionRow[] = [], others: readonly SessionRow[] = []): BoardSession {
  const p = r.progress
  // Everything the row says of its session's work is its items (itemsOf), stated or not: one overview, one drawing. An answered need is not an item (openLines). The board's own overview says what it is on, so its own line would say it twice.
  const it = itemsOf(r)
  const stated = !!it.stated
  const overview = p ? boardOverview({ ...(it.stated?.lead ? { lead: it.stated.lead } : {}), items: it.items }, stated, !own, r.now, i => (i.derived ? shown : listed).has(`${r.sessionId}\n${i.derived ? i.move : i.key}`), overviewContext(r, kids, shown, others)) : undefined
  const board = { ...(overview && (overview.stated || overview.groups.length || overview.others) ? { overview } : {}), ...(it.self && (!own || !stated) ? { self: it.self } : {}) }
  return {
    sessionId: r.sessionId,
    ...(own ? { own: true as const } : {}),
    name: r.name,
    emoji: r.emoji,
    url: r.url,
    ...(r.parent ? { parent: r.parent } : {}),
    description: cutAtWord(r.desc, DESCRIPTION_MAX),
    age: ago(r.lastActive, r.now),
    status: { state: r.status, actionable: r.actionable, url: r.oauthUrl ?? r.url },
    ...(p ? {
      progress: {
        prs: [...r.watches.map(w => w.prUrl), ...r.artifacts],
        // The PRs a folded session watches are the row's too: no item holding one leaves it in this line, since that session has no row.
        ci: [...new Map([...r.watches, ...kids.flatMap(k => k.watches)].map(w => [w.prUrl, w] as const)).values()].slice(0, CI_WATCHES_MAX).map(w => ({ url: w.prUrl, number: w.prNumber, check: w.lastCheckStatus })),
        ...(r.status === 'working' && r.lastActive - p.at > PROGRESS_STALE_MS ? { stale: ago(p.at, r.now) } : {}),
        ...board,
      },
    } : {}),
    links: boardLinks({ watches: r.watches, artifacts: r.artifacts, contextLinks: r.contextLinks }),
  }
}

/** The room the active gateway has for the board-wide On you; a platform with no Home draws no board, and a missing measure lists nothing rather than everything. */
const homeFits = (): OnYouFits => gateway.homeOnYouFits ?? (() => false)

const isLongIdle = (r: SessionRow) => r.status === 'idle' && r.now - r.lastActive > LONG_IDLE_MS
/** The statuses that are not trouble to a folded session: its chip says nothing of them (a need is its lines, marked ❗). Any other (a dialog, a login, gone) the chip or the line of other builders says. */
const QUIET: readonly HomeStatus[] = ['working', 'idle', 'needs_you']

/**
 * The sessions folded into an overview-sending row, by that row's id. A row that sends an overview says what it carries, so the
 * sessions under it (at any depth, by authority) are not rows of their own: the items name the ones working on them (`builder`), the
 * rest are counted in one line. A row keeps its own when it sends an overview itself, or has been idle over a day
 * with no item naming it (the idle line takes it). The board's own session roots its tree even when it too is idle; any other
 * root idle over a day has no row to fold into.
 */
/**
 * Every row with the turns of the sessions under it beside it (`turns`, turnsUnder), for an overview item that names one as its builder and sends no holder
 * to follow (itemsFollowing); and `turnCarried` on a session whose turn some item took, so a status or declared "you" of it that the item says is counted
 * and listed once, as that item. A row's own status stays what needsOperator says of its items as stored: an item that follows a builder is not read there.
 */
function withBuilderTurns(rows: SessionRow[]): SessionRow[] {
  if (!rows.some(r => r.progress?.overview?.items.some(i => !i.holder))) return rows
  const lenders = rows.flatMap(r => r.lender ? [r.lender] : [])
  const withTurns = rows.map(r => ({ ...r, turns: turnsUnder(r.sessionId, lenders) }))
  const took = new Set(withTurns.flatMap(o => itemsFollowing(o.progress?.overview?.items ?? [], o).flatMap(f => f.took ? [f.took.sessionId] : [])))
  return withTurns.map(r => took.has(r.sessionId) ? { ...r, turnCarried: true as const } : r)
}

function foldRows(rows: SessionRow[], own?: string): Map<string, SessionRow[]> {
  const sends = (r: SessionRow) => !!r.progress?.overview
  // A row with any progress says what it carries (its overview, stated or derived: itemsOf), so the sessions under it fold into it; one that states an overview itself keeps its row.
  const into = rollUp(rows.map(r => ({ sessionId: r.sessionId, parentId: r.parentId, root: !!r.progress && (r.sessionId === own || !isLongIdle(r)), stays: sends(r) })))
  const byId = new Map(rows.map(r => [r.sessionId, r]))
  const folded = new Map<string, SessionRow[]>()
  // The row a session is drawn in: the nearest ancestor that keeps a row. A session folded into one that is itself folded goes on to that one's row, so no session is left in a row that is not drawn.
  // Sessions that name each other as parent (a cycle) have no ancestor to fold into. One that sends an overview keeps its row (it is not in `into`), and the others fold into the nearest one that does; with none, the first read that has progress and is not idle over a day (the board's own session first, then one that needs the operator, then the most recently active) keeps its row and the rest fold into it.
  for (const id of into.keys()) for (let p = into.get(id), n = 0; p && n <= rows.length; p = into.get(p), n++) if (p === id) { into.delete(id); break }
  const home = (id: string): string | undefined => {
    const up = into.get(id)
    if (!up) return undefined
    const root = home(up) ?? up
    const kid = byId.get(id)!, named = byId.get(root)!.progress!.overview?.items.some(i => i.builder?.toLowerCase() === kid.name.toLowerCase())
    return isLongIdle(kid) && !named ? undefined : root
  }
  for (const id of into.keys()) {
    const rootId = home(id)
    if (rootId) folded.set(rootId, [...folded.get(rootId) ?? [], byId.get(id)!])
  }
  for (const kids of folded.values()) kids.sort((a, b) => b.lastActive - a.lastActive)
  return folded
}

/**
 * The board of `rows` (and `more` counted past them), the finished sessions in `recent`, as of `at`. Rows go what wants the operator
 * first, then working, then idle, each most recently active first. `scope` is set on a board of one session's tree (its `rows` are
 * that tree's): `own`, that session while it is live, stays ahead of the rest and keeps its row. A row idle past LONG_IDLE_MS is named
 * in `longIdle` instead.
 */
function buildBoard(listed0: SessionRow[], more: number, recent: RecentRow[], opts: { title?: string; at?: number; scope?: { own?: string }; fits: OnYouFits }): HomeBoard {
  const rows = withBuilderTurns(listed0)
  const first = opts.scope?.own
  const at = opts.at ?? Date.now()
  const folded = foldRows(rows, first)
  const foldedIds = new Set([...folded.values()].flat().map(k => k.sessionId))
  const drawn = rows.filter(r => !foldedIds.has(r.sessionId))
  // A session wants the operator as much as the most urgent one under it: the rank of a row is the lowest of its folded sessions' and its own.
  const rank = (r: SessionRow) => Math.min(homeStatusRank(r.status), ...(folded.get(r.sessionId) ?? []).map(k => homeStatusRank(k.status)))
  const own = drawn.filter(r => r.sessionId === first)
  const rest = drawn.filter(r => r.sessionId !== first).sort((a, b) => rank(a) - rank(b) || b.lastActive - a.lastActive)
  // Every row's needs reach the On you, those of a folded session included (the row it was in is gone).
  const { onYou, shown, listed } = onYouOf(rows.map(r => ({ ...r, ...(folded.has(r.sessionId) ? { kids: folded.get(r.sessionId)!.map(boardKid) } : {}), ...(foldedIds.has(r.sessionId) && r.status === 'needs_you' && !needsOf(r).length ? { silentSince: r.lastActive } : {}) })), opts.fits, at, opts.scope)
  const session = (r: SessionRow, isOwn = false) => boardSession(r, shown, listed, isOwn, folded.get(r.sessionId), rows.filter(o => o !== r && !foldedIds.has(o.sessionId)))
  return {
    title: opts.title ?? 'Active Sessions',
    scoped: !!opts.scope,
    sessions: [...own.map(r => session(r, true)), ...rest.filter(r => !isLongIdle(r)).map(r => session(r))],
    more,
    longIdle: rest.filter(isLongIdle).map(r => ({ name: r.name, url: r.url })),
    onYou,
    recent: recent.map(r => ({ name: r.name, description: cutAtWord(r.desc, RECENT_DESCRIPTION_MAX), ...(r.duration ? { duration: r.duration } : {}), url: r.url })),
    at,
  }
}

/**
 * The board on demand, asked for in `channelId`, at most `rows` sessions read (the rest counted): from a session's thread, that session
 * and every session it spawned at any depth (homeScope), its own row first while it is live; anywhere else, or with `all`, every session.
 * Asks that arrive while the same board is being built share it, so a burst of them reads each status once.
 */
function homeBoards(probe: Probe = sessionStatus): (channelId: string, all: boolean, rows: number) => Promise<HomeBoard> {
  const building = new Map<string, Promise<HomeBoard>>()
  const build = async (scope: ReturnType<typeof homeScope>, channelId: string, rows: number): Promise<HomeBoard> => {
    if (!scope) {
      const { rows: shown, more } = await rowsOf(liveSessions(), rows, probe)
      return buildBoard(shown, more, getRecentCompleted(), { fits: homeFits() })
    }
    const own = registry.getByThread(channelId)
    const { rows: shown, more } = await rowsOf(liveSessions(s => scope.has(s.sessionId), own), rows, probe)
    return buildBoard(shown, more, getRecentCompleted(MAX_RECENT_BLOCKS, scope.has, channelId), { title: `${scope.rootName}'s board`, scope: { own }, fits: homeFits() })
  }
  return (channelId, all, rows) => {
    const scope = all ? null : homeScope(channelId)
    const key = `${scope ? channelId : 'all'} ${rows}`
    let board = building.get(key)
    if (!board) {
      board = build(scope, channelId, rows).finally(() => building.delete(key))
      building.set(key, board)
    }
    return board
  }
}

export const homeBoardFor = homeBoards()

function homeTabUser(): string | null {
  if (!gateway.publishHomeTab) return null
  return operatorIds()[0] ?? null
}

let publishedStatuses = ''
const statusKey = (rows: SessionRow[]) =>
  rows.map(r => `${r.sessionId}=${r.status}:${r.actionable}:${r.oauthUrl ?? ''}`).sort().join('|')

async function publish(onlyIfStatusChanged: boolean): Promise<void> {
  const userId = homeTabUser()
  if (!userId || !gateway.publishHomeTab) return
  const { rows, more } = await rowsOf(liveSessions(), MAX_SESSION_BLOCKS)
  const key = statusKey(rows)
  if (onlyIfStatusChanged && key === publishedStatuses) return

  try {
    await gateway.publishHomeTab(userId, buildBoard(rows, more, getRecentCompleted(), { fits: homeFits() }))
    publishedStatuses = key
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

/** Periodic fallback refresh — keeps the dashboard fresh even when no session changes occur. daemon.ts starts it once at boot. */
export function startDashboardTimers(): void {
  setInterval(() => timed('dashboard', () => void doUpdate()), PERIODIC_REFRESH_MS)

  setInterval(() => timed('dashboard-status', () => void doUpdate(true)), STATUS_CHECK_MS)
}

export const __test = process.env.NODE_ENV === 'test' ? { statusKey, coalesced, buttonTarget, buildBoard, rowsOf, liveSessions, homeBoards, withBuilderTurns } : undefined
