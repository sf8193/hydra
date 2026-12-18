// A session's turn as hydra sees it: its own word (progress.holder), unless a fact hydra holds says otherwise (effectiveTurn, infra/home-status.ts).
// This gathers the facts that live in the app and the registry; the board, list_sessions and `hydra list --json` each read the answer from here.
import { asksOf } from '../sessions/asks.js'
import { registry, type SessionInfo } from '../sessions/registry.js'
import { sessionUrl } from '../sessions/anchor-state.js'
import { effectiveTurn, homeStatusMove, standingProgress, type EffectiveTurn } from '../infra/home-status.js'
import type { HomeStatus, ProgressOverview } from '../shared/home-board.js'
import { occupied } from '../sessions/occupancy.js'
import { occupancy } from '../sessions/session-reachability.js'
import { owesReply } from './reply-guard.js'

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

/**
 * The turn of `info`. `status`: its Home status, when the caller has read it: without it a status that holds the session on the
 * operator cannot decide the turn, so a caller that has not read the status gets every other fact.
 */
export function effectiveTurnOf(info: SessionInfo, status?: HomeStatus, now: number = Date.now()): EffectiveTurn {
  const p = standingProgress(info)
  const since = status ? statusSince(info.sessionId, status, now) : undefined
  return effectiveTurn({
    declared: p ? { holder: p.holder, next: p.next, nextUrl: p.nextUrl, at: p.at } : {},
    threadUrl: sessionUrl(info),
    ...(status ? { status } : {}),
    ...(since !== undefined ? { statusSince: since } : {}),
    owesReply: owesReply(info.sessionId) && occupied(occupancy(info)),
    asked: asksOf(info.sessionId).flatMap(a => { const t = registry.get(a.sessionId); return t ? [{ name: t.tmuxName, url: sessionUrl(t), since: a.since }] : [] }),
  })
}

/** What a session says it carries, as `hydra list --json` reads it: its last overview as stored (lead, items, and `at`, when it was sent). Absent for a session that has sent none. */
export const overviewOf = (info: SessionInfo): { overview?: ProgressOverview } => {
  const overview = info.progress?.overview
  return overview ? { overview } : {}
}

/** A session's turn as a script reads it (list_sessions, `hydra list --json`): whose it is (absent: it has not said), the next step and where it is done. Absent entirely for a session with no progress and no fact. */
export const turnOf = (info: SessionInfo, status?: HomeStatus): { holder?: EffectiveTurn['holder']; next?: string; next_url?: string } => {
  const { holder, next, nextUrl } = effectiveTurnOf(info, status)
  return { ...(holder ? { holder } : {}), ...(next !== undefined ? { next } : {}), ...(nextUrl ? { next_url: nextUrl } : {}) }
}
