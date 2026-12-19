// A host answers worktree questions from its own disk. Git is real, in a temp repo; the manager's own behavior is pinned in
// adopted-worktrees.test.ts and revive-worktree.test.ts, which now reach it through the host. This pins what the host adds.
import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'fs'
import { join } from 'path'
import { LocalHost } from '../../infra/host/local-host.js'
import { hosts } from '../../infra/host/pool.js'
import { sessionsUsing } from '../../app/session-worktrees.js'
import { registry, type SessionInfo } from '../../sessions/registry.js'
import { fixtureRoot, git, gitCommit, gitInit } from './git-fixture.js'

const { path: root, cleanup } = fixtureRoot('host-wt')
afterAll(cleanup)
const host = new LocalHost()

function repoWithWorktree(): { repo: string; path: string; branch: string } {
  const repo = join(root, 'repo'), path = join(root, 'wt'), branch = 'sf/x'
  gitInit(repo, '-b', 'main')
  gitCommit(repo, 'init', '--allow-empty')
  git(repo, 'worktree', 'add', '-q', '-b', branch, path, 'main')
  return { repo, path, branch }
}

describe('worktree', () => {
  // Regression: a kind answered by the wrong manager function (reattach on a branch that is gone must say so, never attach).
  test('each kind reaches its own question', async () => {
    const { repo, path, branch } = repoWithWorktree()
    gitCommit(path, 'work', '--allow-empty')

    expect(await host.worktree({ kind: 'unpushed', repo, branch })).toBe(2)
    expect(await host.worktree({ kind: 'adopt', path: repo })).toMatchObject({ ok: false })
    expect(await host.worktree({ kind: 'adopt', path })).toMatchObject({ ok: true, worktree: { branch } })

    expect(await host.worktree({ kind: 'reattach', repo, path, branch })).toBe('present')
    git(repo, 'worktree', 'remove', '--force', path)
    expect(await host.worktree({ kind: 'reattach', repo, path, branch })).toBe('attached')
    expect(existsSync(path)).toBe(true)
    git(repo, 'worktree', 'remove', '--force', path)
    git(repo, 'branch', '-D', branch)
    expect(await host.worktree({ kind: 'reattach', repo, path, branch })).toBe('branch-gone')
    expect(existsSync(path)).toBe(false)
  })

  // Regression: an own item's succession verdict is the daemon's; the host must not replace it with its own git check.
  test('an own worktree the daemon already says is kept answers with that reason, in item order', async () => {
    const reasons = await host.worktree({ kind: 'audit', items: [
      { kind: 'own', repo: '/nope', path: '/nope/wt', branch: 'b', keptBy: 'pixel is working in it' },
      { kind: 'own', repo: '/nope', path: '/nope/wt', branch: 'b', keptBy: 'whale is working in it' },
    ] })
    expect(reasons).toEqual(['pixel is working in it', 'whale is working in it'])
  })
})

describe('sessionsUsing is scoped by host and path', () => {
  const rec = (id: string, over: Partial<SessionInfo>) => {
    const s = { sessionId: id, tmuxName: id, threadId: id, createdAt: 1, lastActive: 1, listening: false, engine: 'claude', sessionType: 'thread_owner', adapter: { liveness: () => 'alive', isConnected: () => true }, ...over } as unknown as SessionInfo
    registry.set(id, s)
    return s
  }
  // Regression: two sessions on different machines can share a path string; one's folder must not read as the other's.
  // Only host 'local' exists, so the other machine is a record naming a host value no pool answers to; sessionsUsing never asks the pool.
  // The second-host case through a real second host is unverified until a second host exists.
  test('a record on another host naming the same path is not a user of it', () => {
    const here = rec('hw-here', { worktree: { repo: '/r', path: '/same/wt', branch: 'a' } as any })
    const there = rec('hw-there', { host: 'mini2' as any, worktree: { repo: '/r', path: '/same/wt', branch: 'a' } as any })
    const me = rec('hw-me', {})
    try {
      expect(sessionsUsing(hosts.nameOf(me), '/same/wt', me).map(s => s.sessionId)).toEqual(['hw-here'])
      expect(sessionsUsing('mini2' as any, '/same/wt', undefined).map(s => s.sessionId)).toEqual(['hw-there'])
    } finally { for (const s of [here, there, me]) registry.delete(s.sessionId) }
  })
})
