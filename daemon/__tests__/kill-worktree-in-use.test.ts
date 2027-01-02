// A fork starts where its source ran, so it can sit inside the source's hydra worktree with no claim of its own. Killing the source
// must not delete that worktree out from under the live fork: it is kept, the thread says who is in it, and the fork holds it from
// then on, so the last session out removes it.

import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync } from 'fs'
import { join } from 'path'
import { gateway } from '../../infra/config.js'
import { killSession } from '../../app/session-lifecycle.js'
import { adoptWorktree, keptFor, worktreeRows } from '../../app/session-worktrees.js'
import { handoffSpawnOpts } from '../../app/session-lifecycle.js'
import { prepareSpawnWorkspace } from '../../app/lifecycle/spawn-workspace.js'
import { LOCAL_HOST } from '../../shared/host-protocol.js'
import { createWorktree } from '../../infra/worktree-manager.js'
import { noteDeclaredRestrictions } from '../../sessions/tool-surface.js'
import { registry, type SessionInfo, type SessionWorktree } from '../../sessions/registry.js'
import { fixtureRoot, git, gitCommit, gitInit } from './git-fixture.js'

const { path: root, cleanup } = fixtureRoot('kill-wt-in-use')
afterAll(cleanup)

/** A repo with a pushed main, and a hydra worktree on a branch that loses nothing if removed (it tracks origin/main, no commits of its own). */
function worktree(name: string): SessionWorktree & { repo: string } {
  const base = mkdtempSync(join(root, 'r-'))
  const remote = join(base, 'remote.git'), repo = join(base, 'repo')
  gitInit(remote, '--bare')
  gitInit(repo, '-b', 'main')
  gitCommit(repo, 'init', '--allow-empty')
  git(repo, 'remote', 'add', 'origin', remote)
  git(repo, 'push', '-q', '-u', 'origin', 'main')
  const path = join(base, '.worktrees', name)
  git(repo, 'worktree', 'add', '-q', '-b', `wt/${name}`, path, 'origin/main')
  git(repo, 'branch', '-q', '-u', 'origin/main', `wt/${name}`)
  return { repo, path, branch: `wt/${name}` }
}

let n = 0
const made: string[] = []
function session(over: Partial<SessionInfo> & { cwd?: string } = {}): SessionInfo {
  const id = `kwt-${++n}`
  const { cwd, ...rest } = over
  const info = {
    sessionId: id, tmuxName: id, threadId: `${id}-thread`, createdAt: 1, lastActive: Date.now(), listening: false,
    engine: 'claude', sessionType: 'thread_owner', ephemeral: true,
    adapter: { stop: async () => {}, liveness: (i: any) => i.deadAt ? 'dead' : 'alive', isConnected: (i: any) => !i.deadAt },
    ...(cwd ? { sessionMetadata: { role: 'worker', tools: [], model: 'm', cwd, platform: 'discord' } } : {}),
    ...rest,
  } as unknown as SessionInfo
  registry.set(id, info)
  made.push(id)
  return info
}

let posted: [string, string][] = []
const realSend = gateway.send
afterEach(() => {
  ;(gateway as any).send = realSend
  for (const id of made.splice(0)) registry.delete(id)
})
const watch = () => { posted = []; (gateway as any).send = async (c: string, t: string) => { posted.push([c, t]); return { id: 'm', channelId: c } } }

/** Kill's worktree step runs after killSession returns: wait until the folder is gone or the thread was told it was kept. */
async function settled(info: SessionInfo, path: string): Promise<string | undefined> {
  for (let i = 0; i < 200; i++) {
    const told = posted.find(([c, t]) => c === info.threadId && t.includes('Worktree'))?.[1]
    if (told || !existsSync(path)) return told
    await Bun.sleep(25)
  }
  throw new Error('kill never settled the worktree')
}

describe('killing a session whose worktree another live session works in', () => {
  test('a live fork in it: kept, the thread names the fork, and the fork removes it when it ends', async () => {
    watch()
    const wt = worktree('fork-alive')
    const source = session({ worktree: wt, cwd: wt.path })
    const fork = session({ cwd: wt.path })
    await killSession(source, 'test')
    const told = await settled(source, wt.path)
    expect(existsSync(wt.path)).toBe(true)
    expect(told).toBe(`⚠️ Worktree \`${wt.path}\` (branch \`${wt.branch}\`) kept: ${fork.tmuxName} is working in it. ${fork.tmuxName} holds it now, and removes it when it ends if no work there is at risk.`)
    expect(fork.worktree).toEqual(wt)

    await killSession(fork, 'test')
    expect(await settled(fork, wt.path)).toBeUndefined()
    expect(existsSync(wt.path)).toBe(false)
  })

  test('a live fork in a folder inside it keeps it too', async () => {
    watch()
    const wt = worktree('fork-sub')
    mkdirSync(join(wt.path, 'pkg'))
    const source = session({ worktree: wt, cwd: wt.path })
    const fork = session({ cwd: join(wt.path, 'pkg') })
    await killSession(source, 'test')
    expect(await settled(source, wt.path)).toContain(`kept: ${fork.tmuxName} is working in it`)
    expect(existsSync(wt.path)).toBe(true)
    expect(fork.worktree).toEqual(wt)
  })

  test('hydra worktrees says what kill would do: the source\'s row names the fork working in it', async () => {
    const wt = worktree('listed')
    const source = session({ worktree: wt, cwd: wt.path })
    const fork = session({ cwd: wt.path })
    expect((await worktreeRows()).find(r => r.session === source.tmuxName)?.reason).toBe(`${fork.tmuxName} is working in it`)
  })

  test('a restricted session working in it keeps it but never holds it (it never runs in a git worktree)', async () => {
    watch()
    const wt = worktree('restricted-in')
    const source = session({ worktree: wt, cwd: wt.path })
    const locked = session({ cwd: wt.path, policy: { specialist: 'ops', id: 'p', restricted: true, workdir: wt.path, tools: [], servers: [] } } as Partial<SessionInfo>)
    await killSession(source, 'test')
    expect(await settled(source, wt.path)).toEndWith(`kept: ${locked.tmuxName} is working in it. It stays while they use it.`)
    expect(locked.worktree).toBeUndefined()
  })

  test('a session whose bridge declared it write-confined, with no policy on its record, never holds it either (fail closed)', async () => {
    watch()
    const wt = worktree('declared')
    const source = session({ worktree: wt, cwd: wt.path })
    const confined = session({ cwd: wt.path })
    noteDeclaredRestrictions(confined.sessionId, { writeConfined: true })
    await killSession(source, 'test')
    expect(await settled(source, wt.path)).toEndWith('It stays while they use it.')
    expect(confined.worktree).toBeUndefined()
  })

  test('adoption: a live session working in a folder blocks another from adopting it; a dead one\'s old directory does not', async () => {
    const wt = worktree('reused')
    const live = session({ cwd: wt.path })
    const adopter = session()
    await expect(adoptWorktree(adopter.sessionId, wt.path)).rejects.toThrow(`already named by session ${live.tmuxName}`)
    registry.delete(live.sessionId)
    session({ cwd: wt.path, deadAt: Date.now() } as Partial<SessionInfo>)
    expect(await adoptWorktree(adopter.sessionId, wt.path)).toContain('adopted')
  })

  test('a session in a sibling folder whose name starts the same is not inside it: removed', async () => {
    watch()
    const wt = worktree('sib')
    mkdirSync(wt.path + '2')
    const source = session({ worktree: wt, cwd: wt.path })
    session({ cwd: wt.path + '2' })
    await killSession(source, 'test')
    expect(await settled(source, wt.path)).toBeUndefined()
    expect(existsSync(wt.path)).toBe(false)
  })

  test('a fork that has ended keeps nothing: removed', async () => {
    watch()
    const wt = worktree('fork-gone')
    const source = session({ worktree: wt, cwd: wt.path })
    const fork = session({ cwd: wt.path, deadAt: Date.now() } as Partial<SessionInfo>)
    await killSession(source, 'test')
    expect(await settled(source, wt.path)).toBeUndefined()
    expect(existsSync(wt.path)).toBe(false)
    expect(fork.worktree).toBeUndefined()
  })

  test('a live session working elsewhere (the main checkout) keeps nothing: removed', async () => {
    watch()
    const wt = worktree('unrelated')
    const source = session({ worktree: wt, cwd: wt.path })
    const other = session({ cwd: wt.repo })
    await killSession(source, 'test')
    expect(await settled(source, wt.path)).toBeUndefined()
    expect(existsSync(wt.path)).toBe(false)
    expect(other.worktree).toBeUndefined()
  })
})

// The heir keeps holding the worktree across the ways its session goes on: a resume (which launches where it launched, inside the
// worktree) and a handoff (whose successor reuses it). And no spawn clears a folder a live session works in.
describe('the session that took the worktree over', () => {
  const workspace = async (p: Partial<Parameters<typeof prepareSpawnWorkspace>[0]>) => {
    const was = process.env.SPAWN_CWD
    process.env.SPAWN_CWD = root
    try { return await prepareSpawnWorkspace({ host: LOCAL_HOST, threadId: 't', tmuxName: 'heir', sessionName: 'heir', continuing: false, opts: undefined, ...p }) }
    finally { if (was === undefined) delete process.env.SPAWN_CWD; else process.env.SPAWN_CWD = was }
  }

  test('a resume, launched in the worktree or a folder inside it, still holds it', async () => {
    const wt = worktree('resumed')
    mkdirSync(join(wt.path, 'pkg'))
    for (const at of [wt.path, join(wt.path, 'pkg')]) {
      const r = await workspace({ continuing: true, initialLaunchCwd: at, reuseWorktree: wt })
      expect(r).toMatchObject({ effectiveCwd: at, launchCwd: at, worktree: wt })
    }
    // A resume launched elsewhere is not in it, and does not claim it.
    expect((await workspace({ continuing: true, initialLaunchCwd: wt.repo, reuseWorktree: wt })).worktree).toBeUndefined()
  })

  test('its handoff successor reuses the worktree', async () => {
    watch()
    const wt = worktree('handed')
    const source = session({ worktree: wt, cwd: wt.path })
    const fork = session({ cwd: wt.path, launchCwd: wt.path } as Partial<SessionInfo>)
    await killSession(source, 'test')
    await settled(source, wt.path)
    const opts = handoffSpawnOpts(fork, 'letter.md')
    expect(opts.reuseWorktree).toEqual(wt)
    expect(await workspace({ reuseWorktree: opts.reuseWorktree, opts })).toMatchObject({ effectiveCwd: wt.path, worktree: wt })
  })

  test('a spawn whose name lands on a folder a live session works in steps aside to the next name, and never clears it', async () => {
    const wt = worktree('taken')
    const fork = session({ cwd: wt.path })
    const made = await createWorktree({ repoName: 'repo', spawnCwd: join(wt.repo, '..'), branchName: wt.branch, dirSuffix: 'taken', inUse: keptFor })
    expect(made.worktreePath).toBe(join(wt.repo, '..', '.worktrees', 'taken-2'))
    expect(existsSync(wt.path)).toBe(true)
    expect(keptFor(wt.path)).toBe(`${fork.tmuxName} is working in it`)
  })
})
