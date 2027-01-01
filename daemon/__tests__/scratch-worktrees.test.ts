// Kill cleans up worktrees a session made under its own scratchpad, but only ones
// holding nothing to lose (clean, every commit on a remote).

import { describe, test, expect, afterAll, spyOn } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { _setCleanupHookTimeoutForTesting, cleanScratchWorktrees, createWorktree, destroyWorktree, sessionScratchpads } from '../../infra/worktree-manager.js'
import * as worktreeManager from '../../infra/worktree-manager.js'
import { scratchSessionIds, splitOwnFromHistory, killSession } from '../../app/session-lifecycle.js'
import type { SessionInfo } from '../../sessions/registry.js'
import { threadRegistry } from '../../sessions/registry.js'
import { copyRepoWithOrigin, fixtureRoot, git, gitCommit, gitInit } from './git-fixture.js'

const { path: root, cleanup } = fixtureRoot('scratch-wt')
afterAll(cleanup)

function repoWithOrigin(base: string, name: string): string {
  return copyRepoWithOrigin(base, name, `${name}-remote.git`)
}

const repoWithRemote = (): string => repoWithOrigin(mkdtempSync(join(root, 'rwr-')), 'repo')

describe('scratchpad worktree cleanup', () => {
  test('removes clean pushed worktrees; keeps dirty, untracked and unpushed ones', async () => {
    const repo = repoWithRemote()
    const scratch = join(root, 'proj', 'sess-1', 'scratchpad')
    mkdirSync(join(scratch, 'nested'), { recursive: true })
    const wt = (name: string) => { const p = join(scratch, name); git(repo, 'worktree', 'add', '-q', '--detach', p, 'origin/main'); return p }
    const clean = wt('clean')
    const nested = wt('nested/clean2')
    const dirty = wt('dirty'); writeFileSync(join(dirty, 'new.txt'), 'x')
    const ahead = wt('ahead'); gitCommit(ahead, 'local', '--allow-empty')

    expect(sessionScratchpads('sess-1', root)).toEqual([scratch])
    const r = await cleanScratchWorktrees(sessionScratchpads('sess-1', root))

    expect(r.removed.sort()).toEqual([clean, nested].sort())
    expect(existsSync(clean)).toBe(false)
    expect(r.kept).toEqual(expect.arrayContaining([
      { path: dirty, reason: 'uncommitted changes' },
      { path: ahead, reason: '1 unpushed commit(s)' },
    ]))
    expect(existsSync(dirty) && existsSync(ahead)).toBe(true)
    expect(git(repo, 'worktree', 'list')).not.toContain(clean)
  })

  // Regression: a repo's bin/dev/on-worktree-remove.sh (treasury: drops the worktree's databases and
  // docker stack) must run for every worktree hydra removes, and name the worktree by its directory,
  // not by the branch tail the old call passed.
  test('runs the repo cleanup hook with no argument for both a destroyed and a scratch worktree', async () => {
    const repo = repoWithRemote()
    const marker = join(root, 'hook-calls.txt')
    mkdirSync(join(repo, 'bin', 'dev'), { recursive: true })
    const hook = join(repo, 'bin', 'dev', 'on-worktree-remove.sh')
    writeFileSync(hook, `#!/bin/sh\necho "$(basename "$(cd "$(dirname "$0")/../.." && pwd)") args=$#" >> ${marker}\n`, { mode: 0o755 })
    git(repo, 'add', '.')
    gitCommit(repo, 'hook')
    git(repo, 'push', '-q', 'origin', 'main')

    const destroyed = join(root, 'proj-dir-name')
    git(repo, 'worktree', 'add', '-q', '-b', 'sf/branch-tail', destroyed, 'origin/main')
    git(repo, 'branch', '-q', '-u', 'origin/main', 'sf/branch-tail')
    expect(await destroyWorktree(repo, destroyed, 'sf/branch-tail')).toBeNull()

    const scratch = join(root, 'proj', 'sess-hook', 'scratchpad')
    mkdirSync(scratch, { recursive: true })
    git(repo, 'worktree', 'add', '-q', '--detach', join(scratch, 'scratch-dir-name'), 'origin/main')
    await cleanScratchWorktrees(sessionScratchpads('sess-hook', root))

    expect(readFileSync(marker, 'utf8').trim().split('\n')).toEqual(['proj-dir-name args=0', 'scratch-dir-name args=0'])
  })

  function installHookOnMain(repo: string, body: string, mode = 0o755): void {
    mkdirSync(join(repo, 'bin', 'dev'), { recursive: true })
    writeFileSync(join(repo, 'bin', 'dev', 'on-worktree-remove.sh'), body, { mode })
    git(repo, 'add', 'bin/dev/on-worktree-remove.sh')
    gitCommit(repo, 'hook')
    git(repo, 'push', '-q', 'origin', 'main')
  }

  // Regression: PR branches, dirty edits, symlinks, and .git/info/exclude files must never run as the daemon's cleanup hook.
  test('skips untrusted, modified, symlinked, or PR-branch-changed hooks; runs matching local-repo hook; keeps untrusted hook-locked worktree', async () => {
    const repo = repoWithRemote()
    const marker = join(root, 'untrusted-ran')
    const evil = `#!/bin/sh\ntouch ${marker}\n`

    // PR branch adds a hook when origin/main has none.
    const added = join(root, 'wt-pr-add')
    git(repo, 'worktree', 'add', '-q', '-b', 'pr/add-hook', added, 'origin/main')
    mkdirSync(join(added, 'bin', 'dev'), { recursive: true })
    writeFileSync(join(added, 'bin', 'dev', 'on-worktree-remove.sh'), evil, { mode: 0o755 })
    git(added, 'add', 'bin/dev/on-worktree-remove.sh'); gitCommit(added, 'add hook')
    git(added, 'push', '-q', 'origin', 'pr/add-hook')
    expect(await destroyWorktree(repo, added, 'pr/add-hook')).toBeNull()
    expect(existsSync(marker)).toBe(false)

    // Now put a trusted hook on origin/main, and test PR-changed / hook-locked / dirty / symlinked / excluded.
    installHookOnMain(repo, `#!/bin/sh\n# trusted\n`)

    const prMod = join(root, 'wt-pr-mod')
    git(repo, 'worktree', 'add', '-q', '-b', 'pr/mod-hook', prMod, 'origin/main')
    writeFileSync(join(prMod, 'bin', 'dev', 'on-worktree-remove.sh'), evil, { mode: 0o755 })
    git(prMod, 'add', 'bin/dev/on-worktree-remove.sh'); gitCommit(prMod, 'mod hook')
    git(prMod, 'push', '-q', 'origin', 'pr/mod-hook')
    expect(await destroyWorktree(repo, prMod, 'pr/mod-hook')).toBeNull()
    expect(existsSync(marker)).toBe(false)

    // Hook-locked worktree with an untrusted (PR-modified) hook is kept rather than force-removed without running the hook.
    const wtHookLocked = join(root, 'wt-hook-locked-untrusted')
    git(repo, 'worktree', 'add', '-q', '-b', 'pr/locked-mod', wtHookLocked, 'origin/main')
    writeFileSync(join(wtHookLocked, 'bin', 'dev', 'on-worktree-remove.sh'), evil, { mode: 0o755 })
    git(wtHookLocked, 'add', 'bin/dev/on-worktree-remove.sh'); gitCommit(wtHookLocked, 'mod hook')
    git(repo, 'worktree', 'lock', '--reason', 'bin/dev/on-worktree-remove.sh unlocks', wtHookLocked)
    expect(await destroyWorktree(repo, wtHookLocked, 'pr/locked-mod', true)).toContain('cleanup hook skipped')
    expect(existsSync(marker)).toBe(false)
    expect(existsSync(wtHookLocked)).toBe(true)

    // Working-tree modification on clean main content (forced destroy).
    const wtDirty = join(root, 'wt-dirty-hook')
    git(repo, 'worktree', 'add', '-q', '-b', 'wt/dirty-hook', wtDirty, 'origin/main')
    writeFileSync(join(wtDirty, 'bin', 'dev', 'on-worktree-remove.sh'), evil, { mode: 0o755 })
    expect(await destroyWorktree(repo, wtDirty, 'wt/dirty-hook', true)).toBeNull()
    expect(existsSync(marker)).toBe(false)

    // Symlink replacing the script (pointing to an external file with evil content).
    const wtLink = join(root, 'wt-link-hook')
    const extScript = join(root, 'ext-evil.sh')
    writeFileSync(extScript, evil, { mode: 0o755 })
    git(repo, 'worktree', 'add', '-q', '-b', 'wt/link-hook', wtLink, 'origin/main')
    const hookPath = join(wtLink, 'bin', 'dev', 'on-worktree-remove.sh')
    unlinkSync(hookPath)
    symlinkSync(extScript, hookPath)
    expect(await destroyWorktree(repo, wtLink, 'wt/link-hook', true)).toBeNull()
    expect(existsSync(marker)).toBe(false)

    // Symlinked parent directory (`bin` -> outside dir) holding the exact trusted bytes (isolates `real(script) !== realScript` from `hash-object`).
    const wtParentLink = join(root, 'wt-parent-link')
    const parentMarker = join(root, 'parent-link-ran')
    const parentRepo = repoWithRemote()
    const trustedBody = `#!/bin/sh\ntouch ${parentMarker}\n`
    installHookOnMain(parentRepo, trustedBody)
    const extBin = join(root, 'ext-bin')
    mkdirSync(join(extBin, 'dev'), { recursive: true })
    writeFileSync(join(extBin, 'dev', 'on-worktree-remove.sh'), trustedBody, { mode: 0o755 })
    git(parentRepo, 'worktree', 'add', '-q', '-b', 'wt/parent-link', wtParentLink, 'origin/main')
    rmSync(join(wtParentLink, 'bin'), { recursive: true })
    symlinkSync(extBin, join(wtParentLink, 'bin'))
    expect(await destroyWorktree(parentRepo, wtParentLink, 'wt/parent-link', true)).toBeNull()
    expect(existsSync(parentMarker)).toBe(false)

    // Staged modification hidden behind trusted working-tree bytes (catches deleting `status --porcelain`).
    const wtStaged = join(root, 'wt-staged-hook')
    const stagedMarker = join(root, 'staged-ran')
    const stagedRepo = repoWithRemote()
    installHookOnMain(stagedRepo, `#!/bin/sh\ntouch ${stagedMarker}\n`)
    git(stagedRepo, 'worktree', 'add', '-q', '-b', 'wt/staged', wtStaged, 'origin/main')
    writeFileSync(join(wtStaged, 'bin', 'dev', 'on-worktree-remove.sh'), '#!/bin/sh\n# staged\n', { mode: 0o755 })
    git(wtStaged, 'add', 'bin/dev/on-worktree-remove.sh')
    writeFileSync(join(wtStaged, 'bin', 'dev', 'on-worktree-remove.sh'), `#!/bin/sh\ntouch ${stagedMarker}\n`, { mode: 0o755 })
    expect(await destroyWorktree(stagedRepo, wtStaged, 'wt/staged', true)).toBeNull()
    expect(existsSync(stagedMarker)).toBe(false)

    // Non-executable (100644) hook on default branch is skipped (never fails EACCES while lifting a hook lock).
    const modeMarker = join(root, 'mode-ran')
    const modeRepo = repoWithRemote()
    installHookOnMain(modeRepo, `#!/bin/sh\ntouch ${modeMarker}\n`, 0o644)
    const wtMode = join(root, 'wt-nonexec-hook')
    git(modeRepo, 'worktree', 'add', '-q', '-b', 'wt/nonexec', wtMode, 'origin/main')
    git(modeRepo, 'worktree', 'lock', '--reason', 'bin/dev/on-worktree-remove.sh unlocks', wtMode)
    expect(await destroyWorktree(modeRepo, wtMode, 'wt/nonexec', true)).toContain('cleanup hook skipped')
    expect(existsSync(modeMarker)).toBe(false)
    expect(existsSync(wtMode)).toBe(true)

    // Non-origin remote (e.g. `upstream`) does not fall back to local main.
    const upBase = mkdtempSync(join(root, 'upstream-only-'))
    const upRepo = join(upBase, 'repo')
    const upMarker = join(upBase, 'up-ran')
    gitInit(upRepo, '-b', 'main')
    mkdirSync(join(upRepo, 'bin', 'dev'), { recursive: true })
    writeFileSync(join(upRepo, 'bin', 'dev', 'on-worktree-remove.sh'), `#!/bin/sh\ntouch ${upMarker}\n`, { mode: 0o755 })
    git(upRepo, 'add', '.'); gitCommit(upRepo, 'hook')
    git(upRepo, 'remote', 'add', 'upstream', upBase)
    const wtUp = join(upBase, 'wt-up')
    git(upRepo, 'worktree', 'add', '-q', '-b', 'wt/up', wtUp, 'main')
    expect(await destroyWorktree(upRepo, wtUp, 'wt/up', true)).toBeNull()
    expect(existsSync(upMarker)).toBe(false)

    // Untracked file hidden via .git/info/exclude (even with the exact trusted bytes).
    const wtExcl = join(root, 'wt-excl-hook')
    const exclMarker = join(root, 'excl-ran')
    const exclRepo = repoWithRemote()
    installHookOnMain(exclRepo, `#!/bin/sh\ntouch ${exclMarker}\n`)
    git(exclRepo, 'worktree', 'add', '-q', '-b', 'wt/excl', wtExcl, 'origin/main')
    git(wtExcl, 'rm', '-q', 'bin/dev/on-worktree-remove.sh')
    gitCommit(wtExcl, 'drop hook')
    mkdirSync(join(wtExcl, 'bin', 'dev'), { recursive: true })
    writeFileSync(join(wtExcl, 'bin', 'dev', 'on-worktree-remove.sh'), `#!/bin/sh\ntouch ${exclMarker}\n`, { mode: 0o755 })
    writeFileSync(join(git(wtExcl, 'rev-parse', '--git-common-dir'), 'info', 'exclude'), 'bin/dev/on-worktree-remove.sh\n')
    expect(await destroyWorktree(exclRepo, wtExcl, 'wt/excl', true)).toBeNull()
    expect(existsSync(exclMarker)).toBe(false)

    // Local-only repo (no remote): trusts refs/heads/main, skips modified hook on a feature branch.
    const soloBase = mkdtempSync(join(root, 'solo-hook-'))
    const soloRepo = join(soloBase, 'solo')
    const soloMarker = join(soloBase, 'solo-ran')
    const soloEvil = join(soloBase, 'solo-evil')
    gitInit(soloRepo, '-b', 'main')
    mkdirSync(join(soloRepo, 'bin', 'dev'), { recursive: true })
    writeFileSync(join(soloRepo, 'bin', 'dev', 'on-worktree-remove.sh'), `#!/bin/sh\ntouch ${soloMarker}\n`, { mode: 0o755 })
    git(soloRepo, 'add', '.'); gitCommit(soloRepo, 'init hook')
    const soloOk = join(soloBase, 'solo-ok')
    git(soloRepo, 'worktree', 'add', '-q', '-b', 'ok', soloOk, 'main')
    expect(await destroyWorktree(soloRepo, soloOk, 'ok', true)).toBeNull()
    expect(existsSync(soloMarker)).toBe(true)
    const soloBad = join(soloBase, 'solo-bad')
    git(soloRepo, 'worktree', 'add', '-q', '-b', 'bad', soloBad, 'main')
    writeFileSync(join(soloBad, 'bin', 'dev', 'on-worktree-remove.sh'), `#!/bin/sh\ntouch ${soloEvil}\n`, { mode: 0o755 })
    git(soloBad, 'add', '.'); gitCommit(soloBad, 'evil')
    expect(await destroyWorktree(soloRepo, soloBad, 'bad', true)).toBeNull()
    expect(existsSync(soloEvil)).toBe(false)
  })

  // Regression: cleanup hooks derive DB/container names from directory basename, so colliding sibling names must skip the hook.
  test('skips cleanup hook when another worktree of the same repo shares the directory basename', async () => {
    const repo = repoWithRemote()
    const marker = join(root, 'collision-ran')
    installHookOnMain(repo, `#!/bin/sh\ntouch ${marker}\n`)
    const wtA = join(root, 'coll-a', 'shared-wt')
    const wtB = join(root, 'coll-b', 'shared-wt')
    mkdirSync(join(root, 'coll-a'), { recursive: true })
    mkdirSync(join(root, 'coll-b'), { recursive: true })
    git(repo, 'worktree', 'add', '-q', '-b', 'wt/coll-a', wtA, 'origin/main')
    git(repo, 'branch', '-q', '-u', 'origin/main', 'wt/coll-a')
    git(repo, 'worktree', 'add', '-q', '-b', 'wt/coll-b', wtB, 'origin/main')
    git(repo, 'branch', '-q', '-u', 'origin/main', 'wt/coll-b')

    expect(await destroyWorktree(repo, wtA, 'wt/coll-a')).toBeNull()
    expect(existsSync(marker)).toBe(false)
    expect(existsSync(wtA)).toBe(false)
    expect(existsSync(wtB)).toBe(true)
  })

  // Regression: a failing cleanup hook must be best-effort and never block worktree removal.
  test('still removes the worktree when a trusted cleanup hook exits 1', async () => {
    const repo = repoWithRemote()
    const marker = join(root, 'failed-hook-ran')
    installHookOnMain(repo, `#!/bin/sh\ntouch ${marker}\nexit 1\n`)
    const wt = join(root, 'wt-fail-hook')
    git(repo, 'worktree', 'add', '-q', '-b', 'wt/fail-hook', wt, 'origin/main')
    git(repo, 'branch', '-q', '-u', 'origin/main', 'wt/fail-hook')

    expect(await destroyWorktree(repo, wt, 'wt/fail-hook')).toBeNull()
    expect(existsSync(marker)).toBe(true)
    expect(existsSync(wt)).toBe(false)
  })

  // Regression: a hung hook with a child holding stdout/stderr open must not stall withRepoLock or survive past the timeout.
  test('runs hook with cwd=worktreePath and kills the whole process group on timeout without hanging on stdio', async () => {
    const repo = repoWithRemote()
    const cwdFile = join(root, 'hook-cwd.txt')
    const pidFile = join(root, 'hook-child.pid')
    installHookOnMain(repo, `#!/bin/sh\npwd -P > ${cwdFile}\necho out\necho err >&2\nsleep 30 &\necho $! > ${pidFile}\nwait\n`)
    const wt = join(root, 'wt-hang-hook')
    git(repo, 'worktree', 'add', '-q', '-b', 'wt/hang-hook', wt, 'origin/main')
    const wtReal = realpathSync(wt)

    let childPid = 0
    _setCleanupHookTimeoutForTesting(300)
    try {
      const start = performance.now()
      expect(await destroyWorktree(repo, wt, 'wt/hang-hook', true)).toBeNull()
      expect(performance.now() - start).toBeLessThan(3_000)
      expect(readFileSync(cwdFile, 'utf8').trim()).toBe(wtReal)
      childPid = Number(readFileSync(pidFile, 'utf8').trim())
      expect(childPid).toBeGreaterThan(0)
      let alive = true
      for (let i = 0; i < 40 && alive; i++) {
        try { process.kill(childPid, 0) } catch { alive = false; break }
        await new Promise(r => setTimeout(r, 25))
      }
      expect(alive).toBe(false)
    } finally {
      _setCleanupHookTimeoutForTesting()
      if (childPid > 0) try { process.kill(childPid, 'SIGKILL') } catch {}
    }
  })

  test('force=true removes a dirty/unpushed scratch worktree that would otherwise be kept', async () => {
    const repo = repoWithRemote()
    const scratch = join(root, 'proj', 'sess-force', 'scratchpad')
    mkdirSync(scratch, { recursive: true })
    const wt = (name: string) => { const p = join(scratch, name); git(repo, 'worktree', 'add', '-q', '--detach', p, 'origin/main'); return p }
    const dirty = wt('dirty'); writeFileSync(join(dirty, 'new.txt'), 'x')

    const unforced = await cleanScratchWorktrees(sessionScratchpads('sess-force', root))
    expect(unforced.kept).toEqual([{ path: dirty, reason: 'uncommitted changes' }])
    expect(existsSync(dirty)).toBe(true)

    const forced = await cleanScratchWorktrees(sessionScratchpads('sess-force', root), true)
    expect(forced.removed).toEqual([dirty])
    expect(forced.kept).toEqual([])
    expect(existsSync(dirty)).toBe(false)
  })

  test('never follows a symlink out of the scratchpad; keeps a worktree mid-rebase', async () => {
    const repo = repoWithRemote()
    const outside = join(root, 'outside-wt')
    git(repo, 'worktree', 'add', '-q', '--detach', outside, 'origin/main')
    const scratch = join(root, 'proj', 'sess-3', 'scratchpad')
    mkdirSync(scratch, { recursive: true })
    symlinkSync(outside, join(scratch, 'link-to-wt'))
    symlinkSync(root, join(scratch, 'link-to-parent'))
    const rebasing = join(scratch, 'rebasing')
    git(repo, 'worktree', 'add', '-q', '--detach', rebasing, 'origin/main')
    mkdirSync(join(git(rebasing, 'rev-parse', '--absolute-git-dir'), 'rebase-merge'))

    const r = await cleanScratchWorktrees(sessionScratchpads('sess-3', root))
    expect(r.removed).toEqual([])
    expect(existsSync(outside)).toBe(true)
    expect(r.kept).toEqual([{ path: rebasing, reason: 'operation in progress (rebase-merge)' }])
  })

  test('another session\'s scratchpad is never touched', () => {
    mkdirSync(join(root, 'proj', 'other', 'scratchpad'), { recursive: true })
    expect(sessionScratchpads('sess-2', root)).toEqual([])
  })
})

describe('whose scratchpads a kill cleans', () => {
  // A stand-in is running unless stamped dead (occupancy() asks its adapter).
  const rec = (over: Record<string, unknown>) => ({ sessionId: 'x', tmuxName: 'x', threadId: 't', sessionType: 'thread_owner', adapter: { liveness: (i: any) => i.deadAt ? 'dead' : 'alive', isConnected: () => false }, ...over }) as any
  const history = [{ claudeSessionId: 'pred-1' }, {}, { claudeSessionId: 'pred-2' }, { claudeSessionId: 'me' }]

  test('a thread owner: itself plus its handoff predecessors', () => {
    const me = rec({ claudeSessionId: 'me' })
    expect(scratchSessionIds(me, [me], history).sort()).toEqual(['me', 'pred-1', 'pred-2'])
  })

  test('never a live session\'s scratchpad (e.g. a still-running predecessor id)', () => {
    const me = rec({ claudeSessionId: 'me' }), other = rec({ sessionId: 'y', claudeSessionId: 'pred-2' })
    expect(scratchSessionIds(me, [me, other], history).sort()).toEqual(['me', 'pred-1'])
  })

  test('a guest: only its own', () => {
    const guest = rec({ claudeSessionId: 'g', sessionType: 'thread_guest' })
    expect(scratchSessionIds(guest, [guest], history)).toEqual(['g'])
  })

  test('splitOwnFromHistory: force-cleanup opt-in must scope to only the killed session\'s own id, never a handoff predecessor\'s', () => {
    const me = rec({ claudeSessionId: 'me' })
    const all = scratchSessionIds(me, [me], history) // ['me', 'pred-1', 'pred-2']
    const { own, history: hist } = splitOwnFromHistory(all, me.claudeSessionId)
    expect(own).toEqual(['me'])
    expect(hist.sort()).toEqual(['pred-1', 'pred-2'])
  })

  test('splitOwnFromHistory: no own id (killed before discovery) — everything falls into history, nothing is forced', () => {
    const { own, history: hist } = splitOwnFromHistory(['pred-1', 'pred-2'], undefined)
    expect(own).toEqual([])
    expect(hist.sort()).toEqual(['pred-1', 'pred-2'])
  })
})

describe('Hydra worktrees: kept work is never destroyed later', () => {
  function workspace() {
    const base = mkdtempSync(join(root, 'ws-'))
    return { base, repo: repoWithOrigin(base, 'app') }
  }

  test('a name reused after its worktree was kept: the new one steps aside, the commit survives', async () => {
    const { base, repo } = workspace()
    const cfg = { repoName: 'app', spawnCwd: base, branchName: 'wt/vale', dirSuffix: 'app-vale' }
    const first = await createWorktree(cfg)
    gitCommit(first.worktreePath, 'unpushed work', '--allow-empty')
    const sha = git(first.worktreePath, 'rev-parse', 'HEAD')
    expect(await destroyWorktree(repo, first.worktreePath, cfg.branchName)).toContain('unpushed')
    const second = await createWorktree(cfg)
    expect(second.worktreePath).toBe(first.worktreePath + '-2')
    expect(second.branch).toBe('wt/vale-2')
    expect(git(repo, 'rev-parse', cfg.branchName)).toBe(sha)
    expect(existsSync(first.worktreePath)).toBe(true)
  })

  test('a person\'s lock keeps a hydra worktree even from a forced destroy, and a new spawn steps aside', async () => {
    const { base, repo } = workspace()
    const cfg = { repoName: 'app', spawnCwd: base, branchName: 'wt/pl', dirSuffix: 'app-pl' }
    const first = await createWorktree(cfg)
    git(repo, 'worktree', 'lock', '--reason', 'keep me', first.worktreePath)
    expect(await destroyWorktree(repo, first.worktreePath, cfg.branchName, true)).toContain('locked (keep me)')
    expect(existsSync(first.worktreePath)).toBe(true)
    expect((await createWorktree(cfg)).worktreePath).toBe(first.worktreePath + '-2')
  })

  // A leftover folder's databases (treasury) are freed only by its hook; reusing the name must run it.
  test('a spawn that reuses a leftover folder runs its cleanup hook first', async () => {
    const { base, repo } = workspace()
    const marker = join(base, 'hook-ran')
    mkdirSync(join(repo, 'bin', 'dev'), { recursive: true })
    writeFileSync(join(repo, 'bin', 'dev', 'on-worktree-remove.sh'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 })
    git(repo, 'add', '.'); gitCommit(repo, 'hook'); git(repo, 'push', '-q', 'origin', 'main')
    const cfg = { repoName: 'app', spawnCwd: base, branchName: 'wt/ro', dirSuffix: 'app-ro' }
    const first = await createWorktree(cfg)
    git(repo, 'worktree', 'lock', '--reason', 'bin/dev/on-worktree-remove.sh unlocks', first.worktreePath)
    expect((await createWorktree(cfg)).worktreePath).toBe(first.worktreePath)
    expect(existsSync(marker)).toBe(true)
  })

  test('all five names hold kept work → createWorktree throws, touching none of them', async () => {
    const { base, repo } = workspace()
    const cfg = { repoName: 'app', spawnCwd: base, branchName: 'wt/full', dirSuffix: 'app-full' }
    // Seed the five kept worktrees with plain git, where createWorktree would put them. Building
    // them through createWorktree re-checked 1+2+3+4+5 names (~80 git processes), which ran past
    // bun's 5s test timeout under suite load; only the sixth call is under test.
    const branches = ['wt/full', 'wt/full-2', 'wt/full-3', 'wt/full-4', 'wt/full-5']
    const shas = branches.map((b, i) => {
      const path = join(base, '.worktrees', `app-full${i ? `-${i + 1}` : ''}`)
      git(repo, 'worktree', 'add', '-q', '-b', b, path, 'main')
      gitCommit(path, `kept ${i}`, '--allow-empty')
      return git(path, 'rev-parse', 'HEAD')
    })
    await expect(createWorktree(cfg)).rejects.toThrow(/all hold kept work/)
    expect(branches.map(b => git(repo, 'rev-parse', b))).toEqual(shas)
  })

  test('destroyWorktree keeps uncommitted changes and work on a branch the session switched to', async () => {
    const { base, repo } = workspace()
    const dirty = await createWorktree({ repoName: 'app', spawnCwd: base, branchName: 'wt/d', dirSuffix: 'app-d' })
    writeFileSync(join(dirty.worktreePath, 'wip.txt'), 'x')
    expect(await destroyWorktree(repo, dirty.worktreePath, 'wt/d')).toBe('uncommitted changes')
    expect(existsSync(dirty.worktreePath)).toBe(true)

    const switched = await createWorktree({ repoName: 'app', spawnCwd: base, branchName: 'wt/s', dirSuffix: 'app-s' })
    git(switched.worktreePath, 'switch', '-q', '-c', 'feature')
    gitCommit(switched.worktreePath, 'on another branch', '--allow-empty')
    expect(await destroyWorktree(repo, switched.worktreePath, 'wt/s')).toBe('1 unpushed commit(s)')

    const clean = await createWorktree({ repoName: 'app', spawnCwd: base, branchName: 'wt/c', dirSuffix: 'app-c' })
    expect(await destroyWorktree(repo, clean.worktreePath, 'wt/c')).toBeNull()
    expect(existsSync(clean.worktreePath)).toBe(false)
  })

  test('destroyWorktree with force=true removes uncommitted/unpushed work instead of keeping it', async () => {
    const { base, repo } = workspace()
    const dirty = await createWorktree({ repoName: 'app', spawnCwd: base, branchName: 'wt/fd', dirSuffix: 'app-fd' })
    writeFileSync(join(dirty.worktreePath, 'wip.txt'), 'x')
    expect(await destroyWorktree(repo, dirty.worktreePath, 'wt/fd', true)).toBeNull()
    expect(existsSync(dirty.worktreePath)).toBe(false)

    const unpushed = await createWorktree({ repoName: 'app', spawnCwd: base, branchName: 'wt/fu', dirSuffix: 'app-fu' })
    gitCommit(unpushed.worktreePath, 'unpushed work', '--allow-empty')
    expect(await destroyWorktree(repo, unpushed.worktreePath, 'wt/fu', true)).toBeNull()
    expect(existsSync(unpushed.worktreePath)).toBe(false)
  })
})

describe('killSession: forceWorktreeCleanup wiring', () => {
  const tick = () => new Promise(r => setTimeout(r, 0))

  test('reaches destroyWorktree, and the own scratch pass, but never the handoff-predecessor scratch pass', async () => {
    const destroyCalls: Array<{ force: boolean | undefined }> = []
    const scratchCalls: Array<{ ids: string[]; force: boolean | undefined }> = []
    const destroySpy = spyOn(worktreeManager, 'destroyWorktree').mockImplementation((async (_repo: string, _path: string, _branch: string, force?: boolean) => {
      destroyCalls.push({ force }); return null
    }) as any)
    const cleanSpy = spyOn(worktreeManager, 'cleanScratchWorktrees').mockImplementation((async (dirs: string[], force?: boolean) => {
      scratchCalls.push({ ids: dirs, force }); return { removed: [], kept: [] }
    }) as any)

    const threadId = 'kfc-thread'
    threadRegistry.set(threadId, {
      threadId, topic: 't', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0,
      sessionHistory: [{ sessionId: 'pred', tmuxName: 'pred', originType: 'spawn', startedAt: 1, messageCount: 0, claudeSessionId: 'pred-1' }],
    } as any)

    const info = {
      sessionId: 'kfc-me', tmuxName: 'kfc', threadId, createdAt: Date.now(), lastActive: Date.now(),
      listening: false, engine: 'claude', sessionType: 'thread_owner', ephemeral: true,
      adapter: { stop: async () => {}, liveness: (i: any) => i.deadAt ? 'dead' : 'alive', isConnected: () => false }, claudeSessionId: 'me-2',
      worktree: { repo: '/fake/repo', path: '/fake/repo/../.worktrees/kfc', branch: 'wt/kfc' },
      forceWorktreeCleanup: true,
    } as unknown as SessionInfo

    try {
      await killSession(info, 'test')
      await tick(); await tick()

      expect(destroyCalls).toEqual([{ force: true }])
      // killSession invokes cleanScratchWorktrees(own, force) then cleanScratchWorktrees(history)
      // in that array-literal order — Promise.all preserves it, so index pins own vs. history.
      expect(scratchCalls.length).toBe(2)
      expect(scratchCalls[0].force).toBe(true)   // own (info.claudeSessionId): forced
      expect(scratchCalls[1].force).toBeUndefined() // history (the handoff predecessor): never forced
    } finally {
      destroySpy.mockRestore()
      cleanSpy.mockRestore()
      threadRegistry.threads.delete(threadId)
    }
  })
})

describe('createWorktree base', () => {
  test('a checkout on a local-only branch still gives a worktree on origin\'s default tip, with no inherited commits', async () => {
    const base = mkdtempSync(join(root, 'base-'))
    const repo = repoWithOrigin(base, 'app')
    const remoteMain = git(repo, 'rev-parse', 'main')
    git(repo, 'checkout', '-q', '-b', 'local-experiment')
    gitCommit(repo, 'local only', '--allow-empty')
    const wt = await createWorktree({ repoName: 'app', spawnCwd: base, branchName: 'wt/fresh', dirSuffix: 'app-fresh' })
    expect(wt.baseBranch).toBe('origin/main')
    expect(git(wt.worktreePath, 'rev-parse', 'HEAD')).toBe(remoteMain)
    // The worker made no commits: killing it keeps nothing.
    expect(await destroyWorktree(repo, wt.worktreePath, 'wt/fresh')).toBeNull()
  })

  test('origin moved on: the worktree starts from the fetched tip, not the stale local main', async () => {
    const base = mkdtempSync(join(root, 'base-'))
    const repo = repoWithOrigin(base, 'app')
    const other = join(base, 'other')
    git(base, 'clone', '-q', '-b', 'main', join(base, 'app-remote.git'), other)
    gitCommit(other, 'newer', '--allow-empty')
    git(other, 'push', '-q', 'origin', 'main')
    const tip = git(other, 'rev-parse', 'HEAD')
    const wt = await createWorktree({ repoName: 'app', spawnCwd: base, branchName: 'wt/tip', dirSuffix: 'app-tip' })
    expect(git(wt.worktreePath, 'rev-parse', 'HEAD')).toBe(tip)
  })

  test('a pushed feature branch keeps its context: the worktree starts from that branch on the remote', async () => {
    const base = mkdtempSync(join(root, 'base-'))
    const repo = repoWithOrigin(base, 'app')
    git(repo, 'checkout', '-q', '-b', 'feature')
    gitCommit(repo, 'feature work', '--allow-empty')
    git(repo, 'push', '-q', '-u', 'origin', 'feature')
    const tip = git(repo, 'rev-parse', 'HEAD')
    const wt = await createWorktree({ repoName: 'app', spawnCwd: base, branchName: 'wt/feat', dirSuffix: 'app-feat' })
    expect(wt.baseBranch).toBe('origin/feature')
    expect(git(wt.worktreePath, 'rev-parse', 'HEAD')).toBe(tip)
    expect(await destroyWorktree(repo, wt.worktreePath, 'wt/feat')).toBeNull()
  })

  test('a branch with a remote twin but local-only commits on top (the checkout runs ahead): the remote default, not the twin', async () => {
    const base = mkdtempSync(join(root, 'base-'))
    const repo = repoWithOrigin(base, 'app')
    const remoteMain = git(repo, 'rev-parse', 'main')
    git(repo, 'checkout', '-q', '-b', 'live')
    git(repo, 'push', '-q', '-u', 'origin', 'live')
    gitCommit(repo, 'local only', '--allow-empty')
    const wt = await createWorktree({ repoName: 'app', spawnCwd: base, branchName: 'wt/ahead', dirSuffix: 'app-ahead' })
    expect(wt.baseBranch).toBe('origin/main')
    expect(git(wt.worktreePath, 'rev-parse', 'HEAD')).toBe(remoteMain)
  })

  test('no remote: falls back to the current branch', async () => {
    const base = mkdtempSync(join(root, 'base-'))
    const repo = join(base, 'solo')
    gitInit(repo, '-b', 'main')
    gitCommit(repo, 'init', '--allow-empty')
    const wt = await createWorktree({ repoName: 'solo', spawnCwd: base, branchName: 'wt/solo', dirSuffix: 'solo-x' })
    expect(wt.baseBranch).toBe('main')
  })
})
