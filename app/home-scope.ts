/**
 * Which sessions a Home board asked for in one thread shows: the thread's own session and every session it spawned, at any depth.
 * Authority (`parentId`) is the link: a live record holds its own, an ended history entry keeps the one it had when it closed, so a
 * dead session still roots the live sessions under it.
 */

import { authorityId, registry, threadRegistry } from '../sessions/registry.js'

export type HomeScope = {
  /** The name of the thread's session (its latest, if it has ended): the board is headed with it. */
  rootName: string
  /** The sessions under it, the root's own ids included. */
  has: (sessionId: string) => boolean
}

/** `ids` reached from `roots` by walking `parentOf` up: an id is in when it is a root or one of its ancestors is. */
export function descendants(roots: ReadonlySet<string>, parentOf: ReadonlyMap<string, string | null>, ids: Iterable<string>): Set<string> {
  const inside = new Set<string>()
  for (const id of ids) {
    const seen = new Set<string>()
    for (let at: string | null | undefined = id; at && !seen.has(at); at = parentOf.get(at)) {
      if (roots.has(at)) { inside.add(id); break }
      seen.add(at)
    }
  }
  return inside
}

/** Every session's parent by authority, ended ones (as their history entry closed) and live ones. */
export function parentsOf(): Map<string, string | null> {
  const parentOf = new Map<string, string | null>()
  for (const t of threadRegistry.values()) for (const h of t.sessionHistory) if (h.endedAt !== undefined) parentOf.set(h.sessionId, h.parentId ?? null)
  for (const s of registry.values()) parentOf.set(s.sessionId, authorityId(s))
  return parentOf
}

/** The scope of a board asked for in `threadId`, or null when no session was ever in that thread (the board then shows every session). */
export function homeScope(threadId: string): HomeScope | null {
  const thread = threadRegistry.get(threadId)
  const liveId = registry.getByThread(threadId)
  const roots = new Set([...(thread?.sessionHistory ?? []).map(h => h.sessionId), ...(liveId ? [liveId] : [])])
  if (roots.size === 0) return null
  const parentOf = parentsOf()
  const inside = descendants(roots, parentOf, parentOf.keys())
  // A root is the live session or a history entry, so one of the two names it.
  const rootName = (liveId ? registry.get(liveId)?.tmuxName : undefined) ?? thread!.sessionHistory.at(-1)!.tmuxName
  return { rootName, has: id => inside.has(id) }
}
