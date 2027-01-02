// A session's turn as hydra sees it: its own word (progress.holder), unless a fact hydra holds says otherwise (effectiveTurn, infra/home-status.ts).
// This gathers the facts that live in the app and the registry; the board, list_sessions and `hydra list --json` each read the answer from here.
import { asksOf } from '../sessions/asks.js'
import { authorityId, ownerHoldsOf, ownerWaitsOf, registry, sessionItemsOf, type SessionInfo, type SessionProgress } from '../sessions/registry.js'
import { openItems as openOwn } from '../shared/items.js'
import { nextWait, type Wait } from '../shared/waits.js'
import { listedHolds, toBoardHolds, type ListedHold } from '../shared/holds.js'
import { sessionUrl } from '../sessions/anchor-state.js'
import { effectiveTurn, homeStatusMove, standingProgress, turnSeenOf, type CardsByThread, type EffectiveTurn } from '../infra/home-status.js'
import { itemsFollowing, itemsOf, openItems, turnsUnder, type HomeStatus, type OverviewItem, type TurnLender } from '../shared/home-board.js'
import { occupied } from '../sessions/occupancy.js'
import { occupancy } from '../sessions/session-reachability.js'
import { owesReply } from './reply-guard.js'
import { readCards } from './open-cards.js'
import { askingTurn, hasOwnCard } from './legacy-progress-adapter.js'
import { saidOf } from './thread-board.js'
import { nowMs } from '../shared/clock.js'
import type { ProjectedBoard } from '../shared/project-board.js'

/** The operator-holding status each session was last read at, and when hydra first read it: how long its need has waited, as far as hydra saw. In memory; a restart starts the wait again. */
const heldSince = new Map<string, { status: HomeStatus; since: number }>()

/** Note a status read of a session: the time it first read the status it holds the session on the operator at (undefined for any other status, which ends the wait). */
function statusSince(sessionId: string, status: HomeStatus, now: number): number | undefined {
  for (const id of heldSince.keys()) if (!registry.get(id)) heldSince.delete(id)
  if (!homeStatusMove(status)) { heldSince.delete(sessionId); return undefined }
  const seen = heldSince.get(sessionId)
  if (seen?.status === status) return seen.since
  heldSince.set(sessionId, { status, since: now })
  return now
}

/** The session's standing progress with when it checks again: its thread's soonest wait, which hydra holds and will keep, over a `wait_until` it typed. */
export const progressOf = (info: SessionInfo, board?: ProjectedBoard): SessionProgress | undefined => onWait(nextWait(ownerWaitsOf(info)), saidOf(info, board))

function onWait(wait: Wait | undefined, p: SessionProgress | undefined): SessionProgress | undefined {
  if (!p || !wait) return p
  const { wokenAt: _typed, ...rest } = p   // when it was woken during the time it typed says nothing of this one
  return { ...rest, waitUntil: wait.at, ...(wait.wokenAt !== undefined && { wokenAt: wait.wokenAt }) }
}

/**
 * The turn of `info`. `status`: its Home status, when the caller has read it: without it a status that holds the session on the
 * operator cannot decide the turn, so a caller that has not read the status gets every other fact.
 */
export function effectiveTurnOf(info: SessionInfo, status?: HomeStatus, now: number = nowMs()): EffectiveTurn {
  const wait = nextWait(ownerWaitsOf(info)), p = onWait(wait, standingProgress(info))   // items declare no turn
  const since = status ? statusSince(info.sessionId, status, now) : undefined
  return effectiveTurn({
    declared: p ? { holder: p.holder, next: p.next, nextUrl: p.nextUrl, ...(p.act ? { act: p.act } : {}), ...(p.phase ? { phase: p.phase } : {}), ...(p.waitUntil !== undefined ? { waitUntil: p.waitUntil } : {}), ...(p.meanwhile ? { meanwhile: p.meanwhile } : {}), ...(p.wokenAt !== undefined ? { wokenAt: p.wokenAt } : {}), at: p.at, since: turnSeenOf(p) } : { ...(wait?.wokenAt !== undefined && { wokenAt: wait.wokenAt }) },
    threadUrl: sessionUrl(info),
    ...(wait ? { wait: wait.at } : {}),
    ...(status ? { status } : {}),
    ...(since !== undefined ? { statusSince: since } : {}),
    owesReply: owesReply(info.sessionId) && occupied(occupancy(info)),
    asked: asksOf(info.sessionId).flatMap(a => { const t = registry.get(a.sessionId); return t ? [{ name: t.tmuxName, url: sessionUrl(t), since: a.since }] : [] }),
  })
}

/** A session as a lender of its turn (turnsUnder): its effective turn `t`, when it has one, and its own last next step. The one place the turn becomes a lender, for the board's rows and the list's sessions. A turn of "you" that is no ask of its own (askingTurn) is not lent: an item would ask it by an id no ask has. */
export const lenderOf = (info: SessionInfo, t: EffectiveTurn, cards: CardsByThread): TurnLender => {
  const holds = toBoardHolds(ownerHoldsOf(info), info.tmuxName, sessionUrl(info))
  const lastNext = info.now ?? (standingProgress(info)?.next || openOwn(sessionItemsOf(info)).find(i => i.text)?.text)
  const lent = t.holder !== 'you' || t.fact || askingTurn(info, hasOwnCard(info, cards))?.holder === 'you'
  return {
    sessionId: info.sessionId,
    name: info.tmuxName,
    ...(authorityId(info) ? { parentId: authorityId(info)! } : {}),
    ...(t.holder && lent ? { turn: { holder: t.holder, ...(t.fact ? { fact: t.fact } : {}), ...(t.next !== undefined ? { next: t.next } : {}), ...(t.nextUrl ? { nextUrl: t.nextUrl } : {}), ...(t.act ? { act: t.act } : {}), ...(t.phase ? { phase: t.phase } : {}), ...(t.waitUntil !== undefined ? { waitUntil: t.waitUntil } : {}), ...(t.meanwhile ? { meanwhile: t.meanwhile } : {}), ...(t.wokenAt !== undefined ? { wokenAt: t.wokenAt } : {}), ...(t.since !== undefined ? { since: t.since } : {}), ...(holds ? { holds } : {}) } } : {}),
    ...(lastNext ? { lastNext } : {}),
  }
}

/** The sessions as lenders of their turns, each read as a board reads it (its effective turn at its `status`). */
export const lendersOf = (ss: readonly SessionInfo[], statuses: readonly (HomeStatus | undefined)[], now: number = nowMs()): TurnLender[] => {
  const cards = readCards(now)
  return ss.map((s, i) => lenderOf(s, effectiveTurnOf(s, statuses[i], now), cards))
}

/** What a session says it carries, as `hydra list --json` reads it: its last overview, `at` when it was sent, with each item as the board draws it: one that follows its builder (it sent no holder) has that session's effective turn. Absent for a session that has sent none. */
export const overviewOf = (info: SessionInfo, lenders: readonly TurnLender[]): { overview?: { lead?: string; items: OverviewItem[]; at: number } } => {
  const overview = info.progress?.overview
  return overview ? { overview: { ...overview, items: itemsFollowing(openItems(overview), { sessionId: info.sessionId, name: info.tmuxName, turns: turnsUnder(info.sessionId, lenders) }).map(f => f.item) } } : {}
}

/** The names the board knows as live sessions, as it builds them (a session that is occupied: not dead, not gone): the holders that read as `me`. */
export const liveNamesOf = (ss: readonly SessionInfo[]): ReadonlyMap<string, string> => new Map(ss.filter(s => occupied(occupancy(s))).map(s => [s.tmuxName.toLowerCase(), sessionUrl(s)] as const))

/** One board item as a script reads it (`hydra list --json`, `items`): snake_case like the tool that sends it, `since` in epoch ms, `wait_until` and `woken_at` in ISO 8601. */
export type ListedItem = { key: string; name?: string; label?: string; phase?: OverviewItem['phase']; holder?: OverviewItem['holder']; not_started?: true; /** The live session that holds the step, when `holder` is "me" because of it (rather than the session's own move). */ heldBy?: string; move: string; move_url?: string; url?: string; since: number; links?: string[]; builder?: string; wait_until?: string; meanwhile?: string; woken_at?: string }

/**
 * The items of a session, and of its overview, as the board reads them (itemsOf, not the raw store): an item that sends no holder has its builder's effective turn,
 * a step held by a live session is `me`, `move_url` is the session's own (where the move is done), else the reply that carried it, and `since` is when it began waiting (the item's own, else when hydra first saw it).
 * The session's own lines and cards are not items here. Absent for a session whose overview has none, so a script can tell "none" from "not asked".
 */
export const itemsListed = (info: SessionInfo, lenders: readonly TurnLender[], names: ReadonlyMap<string, string>, board?: ProjectedBoard): { items?: ListedItem[] } => {
  const p = saidOf(info, board)
  const items = itemsOf({ sessionId: info.sessionId, name: info.tmuxName, url: sessionUrl(info), openLines: false, ...(p ? { progress: p } : {}), turns: turnsUnder(info.sessionId, lenders), names }).items.filter(i => !i.derived)
  return items.length ? { items: items.map((i): ListedItem => ({ key: i.key, ...(i.name ? { name: i.name } : {}), ...(i.label ? { label: i.label } : {}), ...(i.phase ? { phase: i.phase } : {}), ...(i.holder ? { holder: i.holder } : {}), ...(i.notStarted ? { not_started: true as const } : {}), ...(i.heldBy ? { heldBy: i.heldBy } : {}), move: i.move, ...(i.directUrl ?? i.moveUrl ? { move_url: i.directUrl ?? i.moveUrl } : {}), ...(i.url ? { url: i.url } : {}), since: i.since ?? i.seen, ...(i.links?.length ? { links: i.links } : {}), ...(i.builder ? { builder: i.builder } : {}), ...(i.waitUntil !== undefined ? { wait_until: new Date(i.waitUntil).toISOString() } : {}), ...(i.meanwhile ? { meanwhile: i.meanwhile } : {}), ...(i.wokenAt !== undefined ? { woken_at: new Date(i.wokenAt).toISOString() } : {}) })) } : {}
}

/** Active thread holds formatted for `list_sessions` and `hydra list --json` (absent when none or for a `thread_guest`). */
export const holdsListed = (info: Pick<SessionInfo, 'sessionType' | 'threadId'>): { holds?: ListedHold[] } => listedHolds(ownerHoldsOf(info))

/** A session's turn (and active thread holds, when any) as a script reads it (list_sessions, `hydra list --json`): whose it is (absent: it has not said), the next step, where it is done, what kind of act it is, its phase (kept across turn facts), plus wait_until, meanwhile, woken_at, and active holds. Absent entirely for a session with no progress, no fact, and no holds. */
export const turnOf = (info: SessionInfo, status?: HomeStatus): { now?: string; holder?: EffectiveTurn['holder']; next?: string; next_url?: string; act?: EffectiveTurn['act']; phase?: EffectiveTurn['phase']; wait_until?: string; meanwhile?: string; woken_at?: string; holds?: ListedHold[] } => {
  const { holder, next, nextUrl, act, phase, waitUntil, meanwhile, wokenAt } = effectiveTurnOf(info, status)
  return {
    ...(info.now !== undefined ? { now: info.now } : {}),
    ...(holder ? { holder } : {}),
    ...(next !== undefined ? { next } : {}),
    ...(nextUrl ? { next_url: nextUrl } : {}),
    ...(act ? { act } : {}),
    ...(phase ? { phase } : {}),
    ...(waitUntil !== undefined ? { wait_until: new Date(waitUntil).toISOString() } : {}),
    ...(meanwhile ? { meanwhile } : {}),
    ...(wokenAt !== undefined ? { woken_at: new Date(wokenAt).toISOString() } : {}),
    ...holdsListed(info),
  }
}
