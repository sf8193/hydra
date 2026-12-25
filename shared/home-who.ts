/**
 * Holder filtering for Discord's `/action_items who:<holder>`: reuses the board's existing `onYou`, `onMe`, and `onOthers`
 * groups without creating a second grouping. Pure (tier 0).
 */

import { oldestFirst, type BoardNeed, type HomeBoard } from './home-board.js'

/** A live session whose overview items are grouped under `me` (with how many items are currently there). */
export type LiveSessionHint = { name: string; meCount: number }

/**
 * The result of filtering `/action_items` by a holder (`who` option): `you` (operator), `me` (hydra sessions),
 * `others` (one or more matched external holders, each with its items oldest first, plus live-session hints when
 * the query or a match names a live session), or `none` (no match, listing the holders currently holding items
 * and noting when the query named a live session, whose items live under `me`).
 * `scope` names the root session when the board is scoped to one session's tree.
 */
export type BoardWho = (
  | { kind: 'you' }
  | { kind: 'me' }
  | { kind: 'others'; holders: { name: string; items: BoardNeed[] }[]; liveSessions?: LiveSessionHint[] }
  | { kind: 'none'; available: string[]; liveSession?: LiveSessionHint }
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

/** How many items in `board.onMe` belong to live session `name` (its chip, its session, or the scoped session itself). */
function meItemsForSession(items: readonly BoardNeed[], name: string, scopeName?: string): number {
  const k = name.toLowerCase()
  return items.filter(n =>
    n.chip?.name.toLowerCase() === k
    || n.session?.name.toLowerCase() === k
    || (!n.session && !n.chip && scopeName?.toLowerCase() === k),
  ).length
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
 * `liveSessions`: lowercase session name → canonical session name, so a query naming a live session always notes its items under `me`.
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
  const meItems = board.onMe?.items ?? []
  const hintFor = (name: string): LiveSessionHint => ({ name, meCount: meItemsForSession(meItems, name, scopeName) })
  if (matched.length) {
    const seen = new Set<string>()
    const hints: LiveSessionHint[] = []
    for (const candidate of [liveSessions?.get(q), ...matched.map(h => liveSessions?.get(h.name.toLowerCase()))]) {
      if (!candidate) continue
      const k = candidate.toLowerCase()
      if (seen.has(k)) continue
      seen.add(k)
      hints.push(hintFor(candidate))
    }
    return { ...board, who: { query, ...scope, kind: 'others', holders: matched, ...(hints.length ? { liveSessions: hints } : {}) } }
  }
  const liveName = liveSessions?.get(q)
  return { ...board, who: { query, ...scope, kind: 'none', available: holdersOf(board), ...(liveName ? { liveSession: hintFor(liveName) } : {}) } }
}
