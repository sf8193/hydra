// A PR's comments since a time, paged from GitHub for every watch that reads them.

import { earliestSince, filterSince, mergeById } from './pr-feedback.js'

type GhApi = <T>(endpoint: string) => Promise<T | null>
const MAX_COMMENT_PAGES = 5

type CommentBatch<T> = { items: T[]; capped: boolean }
export type CommentLookup<T> = (cursor: string) => CommentBatch<T> | null

/** Page a single cursor from page 1 (or an already-fetched page 1) up to MAX_COMMENT_PAGES with no gaps. */
async function fetchCursorPages<T extends { id: number }>(
  ghApi: GhApi, basePath: string, cursor: string, prUrl: string, label: string, firstPage?: T[],
): Promise<CommentBatch<T> | null> {
  const first = firstPage ?? await ghApi<T[]>(`${basePath}?since=${cursor}&per_page=100`)
  if (!Array.isArray(first)) return null
  if (first.length < 100) return { items: first, capped: false }
  const byId = new Map<number, T>()
  mergeById(byId, first)
  let capped = true
  for (let page = 2; page <= MAX_COMMENT_PAGES; page++) {
    const next = await ghApi<T[]>(`${basePath}?since=${cursor}&per_page=100&page=${page}`)
    if (!Array.isArray(next)) return null
    const added = mergeById(byId, next)
    if (next.length < 100 || added === 0) { capped = false; break }
  }
  if (capped) process.stderr.write(`daemon: pr-watch: ${prUrl} hit ${MAX_COMMENT_PAGES * 100} ${label} in one poll — resuming next poll\n`)
  return { items: [...byId.values()], capped }
}

/** One shared fetch while under 100 items; on overflow, page separately from each distinct cursor so no watcher sees a gap. */
export async function fetchCommentsForGroup<T extends { id: number; updated_at?: string; created_at?: string }>(
  ghApi: GhApi, basePath: string, cursors: readonly string[], prUrl: string, label: string,
): Promise<CommentLookup<T>> {
  const earliest = earliestSince(cursors)
  const first = await ghApi<T[]>(`${basePath}?since=${earliest}&per_page=100`)
  if (!Array.isArray(first)) return () => null
  if (first.length < 100) return (cursor: string) => ({ items: filterSince(first, cursor), capped: false })
  const distinct = [...new Set(cursors)]
  const entries = await Promise.all(distinct.map(async c => [
    c,
    await fetchCursorPages<T>(ghApi, basePath, c, prUrl, label, c === earliest ? first : undefined),
  ] as const))
  const byCursor = new Map(entries)
  return (cursor: string) => byCursor.get(cursor) ?? null
}
