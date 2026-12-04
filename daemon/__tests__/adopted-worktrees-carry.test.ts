// The worktrees a session made itself follow it into the session that replaces it: a recovery that carries the dead record
// explicitly (`carryOver`), and a resume or respawn that keeps the folders (`preserveWorktree`). Real doSpawnSession, fake engine.
import { afterAll, beforeAll, afterEach, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync } from 'fs'
import { join } from 'path'
import * as worktreeManager from '../../infra/worktree-manager.js'
import { fixtureRoot, git, gitCommit, gitInit } from './git-fixture.js'
import { gateway } from '../../infra/config.js'
import { doSpawnSession } from '../../app/session-lifecycle.js'
import { registry, threadRegistry, type SessionInfo, type SessionWorktree } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { engines } from '../../sessions/engine-instances.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'

process.stderr.write = (() => true) as any

const fakeClaude = {
  provider: 'claude', channel: 'bridge',
  launch: async () => ({ provider: 'claude', model: 'claude-x', identity: { claudeSessionId: 'c1' } }),
  stop: async () => ({ status: 'stopped' }), isAlive: () => false, surface: () => null,
}
const orig: Record<string, any> = {}
let fake: FakeTmux
const THREAD = 'thread-aw'
const MADE: SessionWorktree[] = [{ repo: '/r', path: '/r/../.worktrees/made', branch: 'sf/made' }]

beforeAll(() => {
  fake = withFakeTmux()
  orig.claude = engines.claude; orig.send = gateway.send; orig.fetchChannel = gateway.fetchChannel
  orig.getThreadUrl = gateway.getThreadUrl; orig.createThread = gateway.createThread; orig.has = transport.has; orig.sendOrQueue = transport.sendOrQueue
  orig.persist = registry.persist; orig.tpersist = threadRegistry.persist; orig.cwd = process.env.SPAWN_CWD
  engines.claude = fakeClaude as any
  ;(gateway as any).send = async (c: string) => ({ id: 'anchor-1', channelId: c })
  ;(gateway as any).createThread = async () => ({ id: THREAD })
  ;(gateway as any).fetchChannel = async (id: string) => ({ isThread: id !== 'P', isDM: false, parentId: 'P' })
  ;(gateway as any).getThreadUrl = async () => 'https://x/thread'
  ;(transport as any).has = () => false
  ;(transport as any).sendOrQueue = () => {}
  ;(registry as any).persist = () => {}
  ;(threadRegistry as any).persist = () => {}
  process.env.SPAWN_CWD = process.cwd()
})

afterEach(() => {
  for (const s of [...registry.values()]) registry.delete(s.sessionId)
  registry.deleteThread(THREAD)
})

afterAll(() => {
  engines.claude = orig.claude
  for (const k of ['send', 'fetchChannel', 'getThreadUrl', 'createThread'] as const) (gateway as any)[k] = orig[k]
  ;(transport as any).has = orig.has; (transport as any).sendOrQueue = orig.sendOrQueue
  ;(registry as any).persist = orig.persist; (threadRegistry as any).persist = orig.tpersist
  if (orig.cwd === undefined) delete process.env.SPAWN_CWD; else process.env.SPAWN_CWD = orig.cwd
  fake.restore()
})

// Regression: a recovered or handed-off session starts with no list, so its predecessor's folders are never removed.
test('a start given the dead record\'s carry-over (recovery, handoff) records the list on the new session', async () => {
  const r = await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, carryOver: { adoptedWorktrees: MADE } })
  expect(registry.get(r.sessionId)?.adoptedWorktrees).toEqual(MADE)
})

// Regression: a resume that keeps the folders (preserveWorktree) drops the record that names them, so nothing removes them later.
test('a resume that preserves the worktree carries the dead record\'s list', async () => {
  const dead = { sessionId: 'aw-dead', tmuxName: 'aw-dead', threadId: THREAD, createdAt: 1, lastActive: 1, listening: false, engine: 'claude', sessionType: 'thread_owner',
    deadAt: Date.now(), adoptedWorktrees: MADE, adapter: { stop: async () => ({ status: 'stopped' }), isAlive: () => false, isConnected: () => false } } as unknown as SessionInfo
  registry.set(dead.sessionId, dead)
  registry.threadToSession.set(THREAD, dead.sessionId)

  const r = await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, preserveWorktree: true })
  expect(registry.get(r.sessionId)?.adoptedWorktrees).toEqual(MADE)
})

// Regression: a resume or recovery of a session with a made worktree and none of its own removed the folder in the kill
// that replaces the record, while the successor still carried the list.
test('a resume of a session with a made worktree and no own worktree keeps the folder and carries the list', async () => {
  const { path: root, cleanup } = fixtureRoot('carry-wt')
  const remote = join(root, 'remote.git'), repo = join(root, 'repo'), path = join(root, '.worktrees', 'made')
  gitInit(remote, '--bare'); gitInit(repo, '-b', 'main'); gitCommit(repo, 'init', '--allow-empty')
  git(repo, 'remote', 'add', 'origin', remote); git(repo, 'push', '-q', '-u', 'origin', 'main')
  mkdirSync(join(root, '.worktrees'))
  git(repo, 'worktree', 'add', '-q', '-b', 'sf/made', path, 'origin/main'); git(repo, 'branch', '-q', '-u', 'origin/main', 'sf/made')
  const made = [{ repo, path, branch: 'sf/made' }]

  const dead = { sessionId: 'aw-dead2', tmuxName: 'aw-dead2', threadId: THREAD, createdAt: 1, lastActive: 1, listening: false, engine: 'claude', sessionType: 'thread_owner',
    deadAt: Date.now(), adoptedWorktrees: made, adapter: { stop: async () => ({ status: 'stopped' }), isAlive: () => false, isConnected: () => false } } as unknown as SessionInfo
  registry.set(dead.sessionId, dead)
  registry.threadToSession.set(THREAD, dead.sessionId)
  const real = worktreeManager.removeAdoptedWorktree
  const removed: string[] = []
  const spy = spyOn(worktreeManager, 'removeAdoptedWorktree').mockImplementation(((wt: SessionWorktree, ...rest: any[]) => { removed.push(wt.path); return (real as any)(wt, ...rest) }) as any)
  try {
    const r = await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD })
    expect(removed).toEqual([])
    expect(existsSync(path)).toBe(true)
    expect(registry.get(r.sessionId)?.adoptedWorktrees).toEqual(made)
  } finally { spy.mockRestore(); cleanup() }
})
