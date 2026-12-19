/**
 * The tree module of the Home design language (docs/home-board-language.md): sessions nested under the session that spawned them, each
 * drawn once. Pure: it orders and nests rows; a gateway draws them, and folds the deepest into a count when its room is short.
 */

import type { BoardSession, HomeStatus } from './home-board.js'

/** `rows` nested by `parentOf`: the roots (a row whose parent is not among `rows`, or that has none, or that is in a cycle) and each row's children, both in the order of `rows`. A row is in exactly one place. */
export function nest<T extends { sessionId: string }>(rows: readonly T[], parentOf: (r: T) => string | undefined): { roots: T[]; children: Map<string, T[]> } {
  const by = new Map(rows.map(r => [r.sessionId, r]))
  const up = new Map<string, string>()
  for (const r of rows) {
    const p = parentOf(r)
    if (p && p !== r.sessionId && by.has(p)) up.set(r.sessionId, p)
  }
  // A cycle has no root: the first row of it in `rows` order is the root, and its parent link is dropped. A row that only hangs off a cycle keeps its parent.
  for (const r of rows) {
    const seen = new Set([r.sessionId])
    for (let at = up.get(r.sessionId); at; at = up.get(at)) {
      if (at === r.sessionId) { up.delete(r.sessionId); break }
      if (seen.has(at)) break
      seen.add(at)
    }
  }
  const children = new Map<string, T[]>()
  const roots: T[] = []
  for (const r of rows) {
    const p = up.get(r.sessionId)
    if (p) children.set(p, [...children.get(p) ?? [], r])
    else roots.push(r)
  }
  return { roots, children }
}

/** The statuses a session is not in trouble at, and that ask nothing of the operator: its row may be folded into a count. Anything else (a dialog, a login, gone, Needs you) is always drawn. */
const FOLDABLE: readonly HomeStatus[] = ['working', 'idle']
/** Whether a row may be folded into a count: it is Working or Idle and holds nothing on the operator (its needs are in the board-wide On you whatever its row does), so nothing of its is lost but its line. */
export const foldable = (s: BoardSession): boolean => FOLDABLE.includes(s.status.state) && !s.progress?.overview?.groups.some(g => g.kind === 'you' && g.items.length > 0)

/** Every row of the trees, `depth` 0 at the roots. */
const flat = (roots: readonly BoardSession[], depth = 0): { row: BoardSession; depth: number }[] => roots.flatMap(row => [{ row, depth }, ...flat(row.children ?? [], depth + 1)])

/** How many rows the trees draw. */
export const rowCount = (roots: readonly BoardSession[]): number => flat(roots).length

/**
 * `roots` with the deepest rows folded into a count until `fits` (which is told the roots as they would be drawn, and how many rows were
 * folded). A row folds only when it is Working or Idle (foldable) and has no row under it, the deepest first, and among the same depth the
 * one idle first, then the least recently active. A row in trouble or waiting on the operator is never folded: when only those remain
 * the roots come back as they are, over `fits` if need be. Nothing is changed in place.
 */
export function foldDeepest(roots: readonly BoardSession[], fits: (roots: readonly BoardSession[], folded: number) => boolean): { roots: BoardSession[]; folded: number } {
  let work = roots.map(r => ({ ...r }))
  let folded = 0
  const copy = (rs: readonly BoardSession[], drop: string): BoardSession[] => rs.filter(r => r.sessionId !== drop).map(r => r.children ? { ...r, children: copy(r.children, drop) } : r)
  while (!fits(work, folded)) {
    const leaves = flat(work).filter(({ row }) => foldable(row) && !row.children?.length)
    leaves.sort((a, b) => b.depth - a.depth || Number(b.row.status.state === 'idle') - Number(a.row.status.state === 'idle') || a.row.activeAt - b.row.activeAt)
    const next = leaves[0]
    if (!next) break
    work = copy(work, next.row.sessionId)
    folded++
  }
  return { roots: work, folded }
}
