import { afterEach, describe, expect, test } from 'bun:test'
import { descendants, homeScope } from '../../app/home-scope.js'
import { registry, threadRegistry, type SessionInfo, type ThreadMetadata } from '../../sessions/registry.js'

const live: string[] = []
const threads: string[] = []
afterEach(() => {
  for (const id of live.splice(0)) { const s = registry.get(id); if (s) registry.deleteThread(s.threadId); registry.delete(id) }
  for (const t of threads.splice(0)) threadRegistry.threads.delete(t)
})

/** A live session in its own thread, spawned by `parentId`. */
function session(id: string, parentId: string | null): void {
  registry.set(id, { sessionId: id, tmuxName: id, threadId: `t-${id}`, parentId } as SessionInfo)
  registry.setThread(`t-${id}`, id)
  live.push(id)
}
/** A thread whose session has ended, spawned by `parentId`. */
function ended(id: string, parentId: string | null): void {
  threadRegistry.threads.set(`t-${id}`, { threadId: `t-${id}`, sessionHistory: [{ sessionId: id, tmuxName: id, endedAt: 1, parentId }] } as unknown as ThreadMetadata)
  threads.push(`t-${id}`)
}

describe('descendants: the sessions under a root, by their parent links', () => {
  const parentOf = new Map<string, string | null>([['root', null], ['child', 'root'], ['grand', 'child'], ['other', null], ['nephew', 'other'], ['loop1', 'loop2'], ['loop2', 'loop1']])
  test('a root takes its children and grandchildren, never a sibling tree, and a parent cycle ends the walk', () => {
    expect(descendants(new Set(['root']), parentOf, parentOf.keys())).toEqual(new Set(['root', 'child', 'grand']))
    expect(descendants(new Set(['child']), parentOf, parentOf.keys())).toEqual(new Set(['child', 'grand']))
  })
})

describe('homeScope: the board asked for in a thread', () => {
  test("a session's thread scopes to it and every session it spawned, at any depth; siblings stay out", () => {
    session('pm', null); session('worker', 'pm'); session('helper', 'worker'); session('stranger', null); session('peer', 'stranger')
    const scope = homeScope('t-pm')!
    expect(scope.rootName).toBe('pm')
    expect(['pm', 'worker', 'helper', 'stranger', 'peer'].filter(scope.has)).toEqual(['pm', 'worker', 'helper'])
    expect(['pm', 'worker', 'helper', 'stranger', 'peer'].filter(homeScope('t-worker')!.has)).toEqual(['worker', 'helper'])
  })

  test('a dead parent still roots the live sessions under it, through a dead child too', () => {
    ended('pm', null); ended('lead', 'pm'); session('worker', 'lead'); session('direct', 'pm'); session('stranger', null)
    const scope = homeScope('t-pm')!
    expect(scope.rootName).toBe('pm')
    expect(['worker', 'direct', 'stranger'].filter(scope.has)).toEqual(['worker', 'direct'])
  })

  test('a channel or thread no session was ever in has no scope: the board is every session', () => {
    session('pm', null)
    expect(homeScope('C-general')).toBeNull()
  })
})
