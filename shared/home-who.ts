/**
 * Holder filtering for Discord's `/action_items who:<holder>`: reuses the board's existing `onYou`, `onMe`, and `onOthers`
 * groups without creating a second grouping. Pure (tier 0).
 */

import { oldestFirst, type BoardNeed, type HomeBoard } from './home-board.js'

/**
 * The result of filtering `/action_items` by a holder (`who` option): `you` (operator), `me` (hydra sessions),
 * `others` (one or more matched external holders, each with its items oldest first), or `none` (no match, listing
 * the holders currently holding items and noting when the query named a live session, whose items live under `me`).
 * `scope` names the root session when the board is scoped to one session's tree.
 */
export type BoardWho = (
  | { kind: 'you' }
  | { kind: 'me' }
  | { kind: 'others'; holders: { name: string; items: BoardNeed[] }[] }
  | { kind: 'none'; available: string[]; liveSession?: string }
) & { query: string; scope?: string }

/** External items grouped by holder name (case-insensitive, keeping the first-seen spelling), oldest first. */
function externalHoldersOf(items: readonly BoardNeed[]): { name: string; items: BoardNeed[] }[] {
  const byName = new Map<string, { name: string; items: BoardNeed[] }>()
  for (const item of oldestFirst(items)) {
    if (!item.holder) continue
    const key = item.holder.toLowerCase()
    const entry = byName.get(key)
    if (entry) entry.items.push(item)
    else byName.set(key, { name: item.holder, items: [item] })
  }
  return [...byName.values()]
}

/** Distinct holders currently holding items on `board`: `you`, `me`, then external holders oldest first. */
export function holdersOf(board: Pick<HomeBoard, 'onYou' | 'onMe' | 'onOthers'>): string[] {
  const out: string[] = []
  if (board.onYou && board.onYou.needs.length + board.onYou.more > 0) out.push('you')
  if (board.onMe && board.onMe.items.length + board.onMe.more > 0) out.push('me')
  for (const h of externalHoldersOf(board.onOthers?.items ?? [])) out.push(h.name)
  return out
}

/**
 * Filter a HomeBoard to one holder (`who`): `you`, `me`, or external holder name (exact case-insensitive match first,
 * else all case-insensitive substring matches). Reuses the board's existing holder groups without creating a second grouping.
 * `liveSessions`: lowercase session name → canonical session name, so a query naming a live session points to `me`.
 */
export function filterBoardWho(board: HomeBoard, rawQuery: string, liveSessions?: ReadonlyMap<string, string>, scopeName?: string): HomeBoard {
  const query = rawQuery.trim()
  if (!query) return board
  const q = query.toLowerCase()
  const scope = scopeName ? { scope: scopeName } : {}
  if (q === 'you') return { ...board, who: { query, ...scope, kind: 'you' } }
  if (q === 'me') return { ...board, who: { query, ...scope, kind: 'me' } }
  const groups = externalHoldersOf(board.onOthers?.items ?? [])
  const exact = groups.filter(g => g.name.toLowerCase() === q)
  const matched = exact.length ? exact : groups.filter(g => g.name.toLowerCase().includes(q))
  if (matched.length) return { ...board, who: { query, ...scope, kind: 'others', holders: matched } }
  const liveSession = liveSessions?.get(q)
  return { ...board, who: { query, ...scope, kind: 'none', available: holdersOf(board), ...(liveSession ? { liveSession } : {}) } }
}
