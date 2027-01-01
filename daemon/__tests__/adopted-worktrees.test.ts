// A session's own `git worktree add` folders: recorded against it (adopt_worktree), removed at kill when nothing is lost
// and nothing else uses them, never their branches, and listed by `hydra worktrees`.

import { describe, test, expect, afterAll, afterEach, spyOn } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, chmodSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import * as worktreeManager from '../../infra/worktree-manager.js'
import { cleanScratchWorktrees, linkedWorktreeAt, removeAdoptedWorktree } from '../../infra/worktree-manager.js'
import { STATE_DIR } from '../../infra/config.js'
import { handoffSpawnOpts, killSession } from '../../app/session-lifecycle.js'
import { adoptWorktree, formatWorktrees, worktreeRows } from '../../app/session-worktrees.js'
import { registry, type AdoptedWorktree, type SessionInfo } from '../../sessions/registry.js'
import { copyRepoWithOrigin, fixtureRoot, git, gitCommit } from './git-fixture.js'

const { path: root, cleanup } = fixtureRoot('adopted-wt')
afterAll(cleanup)

function repoWithOrigin(): string {
  return copyRepoWithOrigin(mkdtempSync(join(root, 'r-')))
}

// What a session does itself, plain git, then the mod reports it.
function sessionWorktree(repo: string, name: string): AdoptedWorktree {
  const path = join(repo, '..', '.worktrees', name)
  mkdirSync(join(repo, '..', '.worktrees'), { recursive: true })
  git(repo, 'worktree', 'add', '-q', '-b', `sf/${name}`, path, 'origin/main')
  git(repo, 'branch', '-q', '-u', 'origin/main', `sf/${name}`)
  return { repo, path, branch: `sf/${name}`, birthtimeMs: statSync(path).birthtimeMs }
}

let n = 0
function session(over: Partial<SessionInfo> = {}): SessionInfo {
  const id = `aw-${++n}`
  const info = {
    sessionId: id, tmuxName: id, threadId: `${id}-thread`, createdAt: 1, lastActive: Date.now(), listening: false,
    engine: 'claude', sessionType: 'thread_owner', ephemeral: true,
    adapter: { stop: async () => {}, liveness: (i: any) => i.deadAt ? 'dead' : 'alive', isConnected: () => true },
    ...over,
  } as unknown as SessionInfo
  registry.set(id, info)
  return info
}

// Kill's cleanup runs after killSession returns. Each call it makes to removeAdoptedWorktree is collected, so a test awaits the
// answer itself (or, for "never called", looks right after the kill, since the first call starts before killSession returns).
function removals() {
  const answers: Array<Promise<string | null>> = []
  const real = worktreeManager.removeAdoptedWorktree
  const spy = spyOn(worktreeManager, 'removeAdoptedWorktree').mockImplementation(((...a: Parameters<typeof real>) => { const p = real(...a); answers.push(p); return p }) as any)
  const done = async (n: number) => {
    for (let i = 0; i < 100 && answers.length < n; i++) await new Promise(r => setTimeout(r, 50))
    expect(answers.length).toBe(n)
    return Promise.all(answers)
  }
  return { answers, done, restore: () => spy.mockRestore() }
}

/** A process whose working directory is inside `dir`, for `seconds`. */
const process_ = (dir: string, seconds: number) => Bun.spawn(['sleep', String(seconds)], { cwd: dir })

let activeProcessSpy: { mockRestore: () => void } | undefined
afterEach(() => { activeProcessSpy?.mockRestore(); activeProcessSpy = undefined })

/** Stubs lsof for tests that are not checking OS process detection; afterEach also restores on timeout. */
async function withNoProcesses<T>(fn: () => Promise<T>): Promise<T> {
  const spy = spyOn(worktreeManager, 'processCwds').mockResolvedValue([])
  activeProcessSpy = spy
  try { return await fn() } finally { if (activeProcessSpy === spy) { spy.mockRestore(); activeProcessSpy = undefined } }
}

describe('adopt_worktree: git says what the folder is', () => {
  // Regression: adopting the main checkout would let a kill remove the user's own clone.
  test('the main checkout, a folder inside a worktree and a detached HEAD are refused; a linked worktree gives repo and branch', async () => {
    const repo = repoWithOrigin()
    const wt = sessionWorktree(repo, 'a')
    mkdirSync(join(wt.path, 'sub'))
    const detached = join(repo, '..', '.worktrees', 'det')
    git(repo, 'worktree', 'add', '-q', '--detach', detached, 'origin/main')

    expect(await linkedWorktreeAt(repo)).toMatchObject({ ok: false, reason: expect.stringContaining('main checkout') })
    expect(await linkedWorktreeAt(join(wt.path, 'sub'))).toMatchObject({ ok: false, reason: expect.stringContaining('not its root') })
    expect(await linkedWorktreeAt(detached)).toMatchObject({ ok: false, reason: expect.stringContaining('detached HEAD') })
    expect(await linkedWorktreeAt('relative/x')).toMatchObject({ ok: false })
    expect(await linkedWorktreeAt(wt.path)).toMatchObject({ ok: true, worktree: { repo: realpathSync(repo), path: realpathSync(wt.path), branch: 'sf/a', birthtimeMs: expect.any(Number) } })
  })

  // Regression: the same folder reported twice is listed, and later removed, twice; and a path added again on a new branch kept the old branch.
  test('is recorded once per path, a repeat replaces the entry, and never as the session\'s own worktree', async () => {
    const repo = repoWithOrigin()
    const own = sessionWorktree(repo, 'own'), made = sessionWorktree(repo, 'made')
    const info = session({ worktree: own })
    await expect(adoptWorktree(info.sessionId, own.path)).rejects.toThrow('own worktree')
    await adoptWorktree(info.sessionId, made.path)
    await adoptWorktree(info.sessionId, made.path)
    expect(info.adoptedWorktrees?.map(w => w.path)).toEqual([realpathSync(made.path)])

    git(made.path, 'checkout', '-q', '-b', 'sf/renamed')
    await adoptWorktree(info.sessionId, made.path)
    expect(info.adoptedWorktrees?.map(w => w.branch)).toEqual(['sf/renamed'])
    registry.delete(info.sessionId)
  })

  // whale adopted a folder; it was removed by hand and created again at the same path (same branch), and pixel adopted that one.
  async function recreated() {
    const repo = repoWithOrigin()
    const first = sessionWorktree(repo, 'again')
    const whale = session()
    await adoptWorktree(whale.sessionId, first.path)
    rmSync(first.path, { recursive: true }); git(repo, 'worktree', 'prune'); git(repo, 'branch', '-q', '-D', 'sf/again')
    await Bun.sleep(20)
    sessionWorktree(repo, 'again')
    const pixel = session()
    return { path: first.path, whale, pixel }
  }

  // Regression: a folder removed and created again at the same path was still claimed by its first owner's record,
  // so its new owner was refused, and killing the first owner would have removed the new owner's folder.
  test('an entry for a folder since re-created is no claim; killing its owner leaves the new folder', async () => {
    const { path, whale, pixel } = await recreated()

    expect(await adoptWorktree(pixel.sessionId, path)).toContain('adopted')
    const r = removals()
    try {
      await killSession(whale, 'test')
      expect(await r.done(1)).toEqual([expect.stringContaining('different folder')])
    } finally { r.restore() }
    expect(existsSync(path)).toBe(true)
    registry.delete(pixel.sessionId)
  })

  // Regression: kill counted the stale entry as a claim ("in use by whale") though adoption did not: two definitions of "names it".
  test('killing the new owner removes the folder: the first owner\'s stale entry does not keep it', async () => {
    const { path, whale, pixel } = await recreated()
    await adoptWorktree(pixel.sessionId, path)
    const r = removals()
    try {
      await withNoProcesses(async () => {
        await killSession(pixel, 'test')
        expect(await r.done(1)).toEqual([null])
      })
    } finally { r.restore() }
    expect(existsSync(path)).toBe(false)
    registry.delete(whale.sessionId)
  })

  // Regression: a model-callable tool let session B take the worktree session A uses, so killing B removed A's folder.
  test('is refused when another live session\'s record already names the folder', async () => {
    const repo = repoWithOrigin()
    const wt = sessionWorktree(repo, 'taken')
    const owner = session({ worktree: wt }), other = session()
    await expect(adoptWorktree(other.sessionId, wt.path)).rejects.toThrow(`already named by session ${owner.tmuxName}`)
    expect(other.adoptedWorktrees).toBeUndefined()
    registry.delete(owner.sessionId); registry.delete(other.sessionId)
  })

  // Regression: a record that ended (and may be resumed) still names its folder; adopting it let the caller remove a worktree a resume needs.
  test('is refused when an ended record names the folder, or the folder is older than the session', async () => {
    const repo = repoWithOrigin()
    const kept = sessionWorktree(repo, 'ended'), old = sessionWorktree(repo, 'old')
    const ended = session({ adoptedWorktrees: [kept], deadAt: Date.now(), adapter: { stop: async () => {}, liveness: () => 'dead', isConnected: () => false } as any })
    const caller = session()
    await expect(adoptWorktree(caller.sessionId, kept.path)).rejects.toThrow(`already named by session ${ended.tmuxName}`)

    const later = session({ createdAt: Date.now() + 60_000 })
    await expect(adoptWorktree(later.sessionId, old.path)).rejects.toThrow('older than this session')
    expect(caller.adoptedWorktrees ?? later.adoptedWorktrees).toBeUndefined()
    for (const i of [ended, caller, later]) registry.delete(i.sessionId)
  })

  // Regression: an adoption held only in memory is lost at the next daemon restart, and the folder is never removed.
  test('is saved with the session record', async () => {
    const repo = repoWithOrigin()
    const made = sessionWorktree(repo, 'saved')
    const info = session()
    await adoptWorktree(info.sessionId, made.path)

    const saved = JSON.parse(readFileSync(join(STATE_DIR, 'sessions.json'), 'utf8')).find((r: any) => r.sessionId === info.sessionId)
    expect(saved.adoptedWorktrees).toEqual([{ repo: realpathSync(repo), path: realpathSync(made.path), branch: 'sf/saved', birthtimeMs: expect.any(Number) }])
    registry.delete(info.sessionId)
  })
})

describe('kill removes the worktrees a session made', () => {
  // Regression: a clean, pushed made worktree stayed after its session was killed; and removing it must leave its branch.
  test('removes a clean pushed one and keeps its branch; keeps a dirty one', async () => {
    const repo = repoWithOrigin()
    const clean = sessionWorktree(repo, 'clean'), dirty = sessionWorktree(repo, 'dirty')
    writeFileSync(join(dirty.path, 'wip.txt'), 'x')
    const info = session({ adoptedWorktrees: [clean, dirty] })
    const r = removals()
    try {
      await withNoProcesses(async () => {
        await killSession(info, 'test')
        expect(await r.done(2)).toEqual([null, 'uncommitted changes'])
      })
    } finally { r.restore() }

    expect(existsSync(clean.path)).toBe(false)
    expect(existsSync(dirty.path)).toBe(true)
    expect(git(repo, 'branch', '--list', 'sf/clean')).toContain('sf/clean')
  })

  // Regression: a worktree two sessions name (a handoff-less shared folder) was removed under the live one.
  test('keeps one another live session\'s record names; a dead record does not keep it', async () => {
    const repo = repoWithOrigin()
    const shared = sessionWorktree(repo, 'shared'), orphaned = sessionWorktree(repo, 'orphaned')
    const live = session({ adoptedWorktrees: [shared] })
    const ended = session({ adoptedWorktrees: [orphaned], deadAt: Date.now(), adapter: { stop: async () => {}, liveness: () => 'dead', isConnected: () => false } as any })
    const a = session({ adoptedWorktrees: [shared] }), b = session({ adoptedWorktrees: [orphaned] })
    const r = removals()
    try {
      await withNoProcesses(async () => {
        await killSession(a, 'test')
        expect(await r.done(1)).toEqual([`in use by session ${live.tmuxName}`])
        await killSession(b, 'test')
        expect(await r.done(2)).toEqual([`in use by session ${live.tmuxName}`, null])
      })
    } finally { r.restore() }

    expect(existsSync(shared.path)).toBe(true)
    expect(existsSync(orphaned.path)).toBe(false)
    registry.delete(live.sessionId); registry.delete(ended.sessionId)
  })

  // Regression: forceWorktreeCleanup (kill --force) was ignored for made worktrees, so a dirty one stayed.
  test('a forced kill removes a dirty one, but still keeps a locked one and one another live session names', async () => {
    const repo = repoWithOrigin()
    const dirty = sessionWorktree(repo, 'fdirty'), locked = sessionWorktree(repo, 'flocked'), shared = sessionWorktree(repo, 'fshared')
    writeFileSync(join(dirty.path, 'wip.txt'), 'x')
    git(repo, 'worktree', 'lock', '--reason', 'keep me', locked.path)
    const other = session({ adoptedWorktrees: [shared] })
    const info = session({ adoptedWorktrees: [dirty, locked, shared], forceWorktreeCleanup: true })
    const r = removals()
    try {
      await withNoProcesses(async () => {
        await killSession(info, 'test')
        const [d, l, s] = await r.done(3)
        expect(d).toBeNull()
        expect(l).toContain('locked (keep me)')
        expect(s).toBe(`in use by session ${other.tmuxName}`)
      })
    } finally { r.restore(); registry.delete(other.sessionId) }

    expect(existsSync(dirty.path)).toBe(false)
    expect(existsSync(locked.path)).toBe(true)
    expect(existsSync(shared.path)).toBe(true)
  })

  // Regression: a handoff or crash-style end (keepRecord) removed the folders its successor, or `resume`, still needs.
  test('a kill that keeps the record keeps them', async () => {
    const repo = repoWithOrigin()
    const wt = sessionWorktree(repo, 'kept')
    const info = session({ adoptedWorktrees: [wt] })
    const r = removals()
    try {
      await killSession(info, 'test', { keepRecord: true })
      expect(r.answers).toHaveLength(0)
    } finally { r.restore() }

    expect(existsSync(wt.path)).toBe(true)
    registry.delete(info.sessionId)
  })
})

describe('removeAdoptedWorktree', () => {
  // Regression: a `git switch -c` inside an adopted worktree made it "different" for good, so a clean, pushed folder was never removed.
  test('a folder whose branch was switched inside it is still the recorded folder, and is removed when clean and pushed', async () => {
    const repo = repoWithOrigin()
    const wt = sessionWorktree(repo, 'switched')
    git(wt.path, 'switch', '-q', '-c', 'sf/other')

    expect(await withNoProcesses(() => removeAdoptedWorktree(wt, []))).toBeNull()
    expect(existsSync(wt.path)).toBe(false)
  })

  // Regression: a folder removed by hand with an unpushed branch was reported "kept", about a folder that does not exist.
  test('a folder removed by hand is nothing to keep, even with unpushed commits on its branch', async () => {
    const repo = repoWithOrigin()
    const wt = sessionWorktree(repo, 'handgone')
    gitCommit(wt.path, 'unpushed', '--allow-empty')
    rmSync(wt.path, { recursive: true })
    const info = session({ adoptedWorktrees: [wt] })

    expect((await withNoProcesses(worktreeRows)).find(r => r.session === info.tmuxName)?.reason).toBeNull()
    const r = removals()
    try {
      await killSession(info, 'test')
      expect(await r.done(1)).toEqual([null])
    } finally { r.restore() }
    expect(git(repo, 'branch', '--list', wt.branch)).toContain(wt.branch)
  })

  // Regression: a worktree someone locked (`git worktree lock`) was removed, because git's refusal sent destroyWorktree to its rm -rf fallback.
  test('a locked worktree is kept, and the rm -rf fallback is never reached', async () => {
    const repo = repoWithOrigin()
    const path = join(repo, '..', '.worktrees', 'locked') // inside .worktrees, where the fallback would apply
    mkdirSync(join(repo, '..', '.worktrees'), { recursive: true })
    git(repo, 'worktree', 'add', '-q', '--lock', '--reason', 'keep me', '-b', 'sf/locked', path, 'origin/main'); git(repo, 'branch', '-q', '-u', 'origin/main', 'sf/locked')
    const wt = { repo, path, branch: 'sf/locked', birthtimeMs: statSync(path).birthtimeMs }

    expect(await removeAdoptedWorktree(wt, [])).toContain('locked (keep me)')
    expect(existsSync(path)).toBe(true)
  })

  // Guards: a lock naming the cleanup hook (treasury's, held until its databases are dropped) is cleaned and removed at kill,
  // not kept as a person's lock; with a hook that does not unlock (an older branch's), git's double --force lifts it.
  test('a lock that names the cleanup hook is removed after the hook runs, leaving no git entry', async () => {
    const repo = repoWithOrigin()
    const marker = join(root, 'hooklocked-ran')
    mkdirSync(join(repo, 'bin', 'dev'), { recursive: true })
    writeFileSync(join(repo, 'bin', 'dev', 'on-worktree-remove.sh'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 })
    git(repo, 'add', 'bin/dev/on-worktree-remove.sh'); gitCommit(repo, 'hook'); git(repo, 'push', '-q', 'origin', 'main')
    const wt = sessionWorktree(repo, 'hooklocked')
    git(repo, 'worktree', 'lock', '--reason', 'run make remove-worktree; bin/dev/on-worktree-remove.sh unlocks', wt.path)

    expect(await withNoProcesses(() => removeAdoptedWorktree(wt, []))).toBeNull()
    expect(existsSync(marker)).toBe(true)
    expect(existsSync(wt.path)).toBe(false)
    expect(git(repo, 'worktree', 'list')).not.toContain('hooklocked')
  })

  test('a person\'s lock on a worktree that has a cleanup hook still keeps it', async () => {
    const repo = repoWithOrigin()
    const wt = sessionWorktree(repo, 'personlocked')
    mkdirSync(join(wt.path, 'bin', 'dev'), { recursive: true })
    writeFileSync(join(wt.path, 'bin', 'dev', 'on-worktree-remove.sh'), '#!/bin/sh\n', { mode: 0o755 })
    git(wt.path, 'add', '.'); gitCommit(wt.path, 'hook'); git(wt.path, 'push', '-q', 'origin', 'HEAD:sf/personlocked')
    git(repo, 'worktree', 'lock', '--reason', 'keep me', wt.path)

    expect(await removeAdoptedWorktree(wt, [])).toContain('locked (keep me)')
    expect(existsSync(wt.path)).toBe(true)
  })

  // Regression: git could not remove the folder, destroyWorktree answered null, and kill reported it gone.
  test('a removal that leaves the folder in place is reported', async () => {
    const repo = repoWithOrigin()
    const parent = join(repo, '..', 'locked-parent') // not .worktrees: no rm -rf fallback
    mkdirSync(parent)
    const path = join(parent, 'wt')
    git(repo, 'worktree', 'add', '-q', '-b', 'sf/stuck', path, 'origin/main'); git(repo, 'branch', '-q', '-u', 'origin/main', 'sf/stuck')
    const wt = { repo, path, branch: 'sf/stuck', birthtimeMs: statSync(path).birthtimeMs }
    chmodSync(parent, 0o555) // the folder cannot be deleted from a read-only parent
    try {
      expect(await withNoProcesses(() => removeAdoptedWorktree(wt, []))).toContain('removal failed')
      expect(existsSync(path)).toBe(true)
    } finally { chmodSync(parent, 0o755) }
  })

  // Regression: an lsof that could not be read looked like "no process there", and a worktree under a running process was removed.
  test('keeps the folder when lsof cannot be read', async () => {
    const repo = repoWithOrigin()
    const wt = sessionWorktree(repo, 'nolsof')
    const bin = mkdtempSync(join(root, 'bin-'))
    symlinkSync(Bun.which('git')!, join(bin, 'git')) // git works, lsof fails
    writeFileSync(join(bin, 'lsof'), '#!/bin/sh\nexit 1\n')
    chmodSync(join(bin, 'lsof'), 0o755)
    const path = process.env.PATH
    process.env.PATH = bin
    try {
      expect(await removeAdoptedWorktree(wt, [])).toContain('lsof failed')
    } finally { process.env.PATH = path }
    expect(existsSync(wt.path)).toBe(true)
  }, 15_000)

  // Regression: the session's own processes were still exiting when kill looked, so a clean worktree was kept for good.
  test('waits for a process still exiting, and keeps the folder from one that stays', async () => {
    const repo = repoWithOrigin()
    const exiting = sessionWorktree(repo, 'exiting'), staying = sessionWorktree(repo, 'staying')
    const quick = process_(exiting.path, 0.6), long = process_(staying.path, 30)
    try {
      expect(await removeAdoptedWorktree(exiting, [], { tries: 6, delayMs: 300 })).toBeNull()
      expect(existsSync(exiting.path)).toBe(false)
      expect(await removeAdoptedWorktree(staying, [], { tries: 2, delayMs: 50 })).toContain('process')
      expect(existsSync(staying.path)).toBe(true)
    } finally { quick.kill(); long.kill() }
  }, 30_000)
})

// #1502: hydra trusts a cleanup hook only when it matches the default branch, read from the local origin/HEAD, which git never moves
// when the remote renames its default branch. The skip names the commands that read it again; hydra does not ask the remote itself.
describe('a cleanup hook skipped against a stale default branch', () => {
  const HOOK = join('bin', 'dev', 'on-worktree-remove.sh')
  const hookLock = (repo: string, path: string) => git(repo, 'worktree', 'lock', '--reason', `${HOOK} unlocks`, path)

  /** A clone whose origin/HEAD is `headRef` while the remote's default, main, has the hook; the path has a space, so the command must work pasted as it is. */
  function staleClone(headRef: string, marker: string) {
    const base = mkdtempSync(join(root, 'r-'))
    const repo = copyRepoWithOrigin(base, 'old clone'), remote = join(base, 'remote.git')
    git(repo, 'push', '-q', 'origin', 'main:master') // the old default branch, from before the hook
    mkdirSync(join(repo, 'bin', 'dev'), { recursive: true })
    writeFileSync(join(repo, HOOK), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 })
    git(repo, 'add', HOOK); gitCommit(repo, 'hook'); git(repo, 'push', '-q', 'origin', 'main')
    git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main') // the remote's default is main now
    git(repo, 'fetch', '-q', 'origin')
    const wt = sessionWorktree(repo, 'staledefault')
    hookLock(repo, wt.path)
    git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', headRef) // as the old clone still has it
    git(repo, 'update-ref', '-d', 'refs/remotes/origin/main') // and it never fetched the new default
    return { repo, wt }
  }

  test.each([
    ['names the old default, whose tree lacks the hook', 'refs/remotes/origin/master', "absent or not executable on refs/remotes/origin/master; if that is no longer origin's default branch, run `"],
    ['names a branch that is gone', 'refs/remotes/origin/gone', "no default branch ref found; to set origin's default branch from the remote, run `"],
  ])('origin/HEAD %s: the reason names the commands that read the default again, and once they are run the hook runs', async (_, headRef, says) => {
    const marker = join(root, `stale-default-ran-${headRef.split('/').pop()}`)
    const { repo, wt } = staleClone(headRef, marker)

    const kept = await withNoProcesses(() => removeAdoptedWorktree(wt, []))
    expect(kept).toContain(`cleanup hook skipped: ${says}`)
    expect(existsSync(wt.path)).toBe(true)
    const command = /`(git -C [^`]+ remote set-head origin --auto)` so hydra can trust the hook\)$/.exec(kept!)?.[1]
    expect(command).toBe(`git -C '${repo}' fetch origin && git -C '${repo}' remote set-head origin --auto`)
    expect(Bun.spawnSync(['sh', '-c', command!], { stdout: 'pipe', stderr: 'pipe' }).exitCode).toBe(0)

    expect(await withNoProcesses(() => removeAdoptedWorktree(wt, []))).toBeNull()
    expect(existsSync(marker)).toBe(true)
    expect(existsSync(wt.path)).toBe(false)
  })

  // The commands need a remote named origin: a repo without one is told nothing it cannot run.
  test('a repo with no origin gets no command', async () => {
    const base = mkdtempSync(join(root, 'r-'))
    const local = copyRepoWithOrigin(base)
    git(local, 'remote', 'remove', 'origin') // no remotes: compared with local main
    const upstream = copyRepoWithOrigin(mkdtempSync(join(root, 'r-')))
    git(upstream, 'remote', 'rename', 'origin', 'upstream') // a remote, but none named origin: no ref at all
    const reasons: string[] = []
    for (const [repo, name] of [[local, 'noorigin'], [upstream, 'upstreamonly']] as const) {
      const path = join(repo, '..', '.worktrees', name)
      git(repo, 'worktree', 'add', '-q', '-b', `sf/${name}`, path, 'main')
      mkdirSync(join(path, 'bin', 'dev'), { recursive: true })
      writeFileSync(join(path, HOOK), '#!/bin/sh\n', { mode: 0o755 })
      git(path, 'add', HOOK); gitCommit(path, 'hook')
      hookLock(repo, path)
      reasons.push((await worktreeManager.destroyWorktree(repo, path, `sf/${name}`, true))!)
    }
    expect(reasons[0]).toContain('cleanup hook skipped: absent or not executable on refs/heads/main)')
    expect(reasons[1]).toContain('cleanup hook skipped: no default branch ref found)')
    for (const r of reasons) expect(r).not.toContain('set-head')
  })
})

describe('the scratchpad sweep', () => {
  // Regression: a made worktree under the scratchpad was removed by the sweep without the in-use check made worktrees get.
  test('skips a worktree the session adopted and removes the others', async () => {
    const repo = repoWithOrigin()
    const scratch = mkdtempSync(join(root, 'scratch-'))
    const adopted = join(scratch, 'adopted'), other = join(scratch, 'other')
    git(repo, 'worktree', 'add', '-q', '--detach', adopted, 'origin/main')
    git(repo, 'worktree', 'add', '-q', '--detach', other, 'origin/main')

    const r = await cleanScratchWorktrees([scratch], false, [adopted])
    expect(r.removed).toEqual([other])
    expect(existsSync(adopted)).toBe(true)
  })

  // Regression: kill handed the sweep no list, so the skip never applied; and a stale entry (the folder was created again) in it left that folder to nobody.
  test('kill gives the sweep the paths of the session\'s fresh entries, not its stale ones', async () => {
    const seen: unknown[] = []
    const sweep = spyOn(worktreeManager, 'cleanScratchWorktrees').mockImplementation((async (_d: string[], _f?: boolean, skip?: string[]) => { seen.push(skip); return { removed: [], kept: [] } }) as any)
    const removal = spyOn(worktreeManager, 'removeAdoptedWorktree').mockImplementation((async () => null) as any)
    try {
      const fresh = { repo: '/r', path: '/r/../.worktrees/x', branch: 'sf/x', birthtimeMs: 1 }
      const stale = { repo: '/r', path: mkdtempSync(join(root, 'stale-')), branch: 'sf/stale', birthtimeMs: 1 } // exists, born at another time
      await killSession(session({ adoptedWorktrees: [fresh, stale], claudeSessionId: 'sweep-me' }), 'test')
      expect(seen).toEqual([[fresh.path]])
    } finally { sweep.mockRestore(); removal.mockRestore() }
  })
})

describe('handoff', () => {
  // Regression: a handoff keeps the folders (skipWorktreeDestroy) but the successor's record forgets them, so nothing ever removes them.
  test('the successor carries the list', () => {
    const wt = { repo: '/r', path: '/r/../.worktrees/x', branch: 'sf/x', birthtimeMs: 1 }
    const info = session({ adoptedWorktrees: [wt] })
    expect(handoffSpawnOpts(info, 'letter.md').carryOver?.adoptedWorktrees).toEqual([wt])
    registry.delete(info.sessionId)
  })
})

describe('hydra worktrees', () => {
  // Regression: the list says "safe" for work a kill would keep, or hides what a session made.
  test('lists each session\'s own and made worktrees with the reason kept, null when a kill would remove them', async () => {
    const repo = repoWithOrigin()
    const own = sessionWorktree(repo, 'lo'), clean = sessionWorktree(repo, 'lc'), dirty = sessionWorktree(repo, 'ld')
    writeFileSync(join(dirty.path, 'wip.txt'), 'x')
    const info = session({ worktree: own, adoptedWorktrees: [clean, dirty] })

    const rows = (await withNoProcesses(worktreeRows)).filter(r => r.session === info.tmuxName)
    expect(rows.map(r => [r.kind, r.path, r.reason])).toEqual([['own', own.path, null], ['made', clean.path, null], ['made', dirty.path, 'uncommitted changes']])
    expect(formatWorktrees(rows)).toContain(`${info.tmuxName}  made  ${dirty.path}  [sf/ld]  uncommitted changes`)
    expect(formatWorktrees(rows)).toContain(`${info.tmuxName}  own  ${own.path}  [sf/lo]  safe`)
    registry.delete(info.sessionId)
  })

  // Regression: lsof lists every process on the machine, and the list ran it once per row.
  test('reads lsof once however many worktrees it lists', async () => {
    const repo = repoWithOrigin()
    const a = sessionWorktree(repo, 'la'), b = sessionWorktree(repo, 'lb'), c = sessionWorktree(repo, 'lcc')
    const info = session({ adoptedWorktrees: [a, b, c] })
    const real = worktreeManager.processCwds
    let reads = 0
    const spy = spyOn(worktreeManager, 'processCwds').mockImplementation((async () => { reads++; return real() }) as any)
    activeProcessSpy = spy
    try {
      await worktreeRows()
      expect(reads).toBe(1)
    } finally { if (activeProcessSpy === spy) { spy.mockRestore(); activeProcessSpy = undefined }; registry.delete(info.sessionId) }
  }, 25_000)

  // Regression: a live session's own claude is in its own worktree, so the list called it "in use" while kill removes it.
  test('a process in a session\'s own worktree does not keep it, one in a made worktree does', async () => {
    const repo = repoWithOrigin()
    const own = sessionWorktree(repo, 'po'), made = sessionWorktree(repo, 'pm')
    const info = session({ worktree: own, adoptedWorktrees: [made] })
    const inOwn = process_(own.path, 30), inMade = process_(made.path, 30)
    try {
      const rows = (await worktreeRows()).filter(r => r.session === info.tmuxName)
      expect(rows.map(r => [r.kind, r.reason === null ? null : r.reason.includes('process')])).toEqual([['own', null], ['made', true]])
    } finally { inOwn.kill(); inMade.kill(); registry.delete(info.sessionId) }
  }, 25_000)
})

describe('kill of a folder the session already removed', () => {
  test('is not reported as kept when lsof cannot be read', async () => {
    const repo = repoWithOrigin()
    const wt = sessionWorktree(repo, 'gone')
    git(repo, 'worktree', 'remove', wt.path)
    const bin = mkdtempSync(join(root, 'bin-'))
    writeFileSync(join(bin, 'lsof'), '#!/bin/sh\nexit 1\n')
    chmodSync(join(bin, 'lsof'), 0o755)
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path}`
    try { expect(await removeAdoptedWorktree(wt, [], { tries: 1, delayMs: 0 })).toBeNull() } finally { process.env.PATH = path }
  })
})

describe('processCwds', () => {
  test('finds lsof when the daemon PATH lacks /usr/sbin', async () => {
    const path = process.env.PATH
    process.env.PATH = '/usr/bin:/bin'
    try { expect(await worktreeManager.processCwds()).toBeDefined() } finally { process.env.PATH = path }
  }, 25_000)
})
