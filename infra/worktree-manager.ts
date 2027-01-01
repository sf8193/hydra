// Unified worktree create/destroy — extracted from session-lifecycle.ts and build.ts.
// All git operations use async execFile to avoid blocking the event loop.

import { execFile, spawn } from 'child_process'
import { promisify } from 'util'
import { basename, dirname, isAbsolute, join, resolve } from 'path'
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'fs'
import { nowMs } from '../shared/clock.js'
import { shq } from './exported-file.js'
import type { AdoptedWorktree, LinkedWorktree, ReattachResult, SessionWorktree } from '../shared/host-protocol.js'
export type { LinkedWorktree, ReattachResult }

const execAsync = promisify(execFile)

// A fetch while a worktree is made, under the repo lock: short and never prompts: the lock is released when it times out,
// even if a stuck remote leaves a git helper running. A failure leaves the last-known remote ref.
const fetchQuietly = (repoDir: string, ref: string): Promise<unknown> =>
  execAsync('git', ['-C', repoDir, 'fetch', '--quiet', 'origin', ref], { timeout: 10_000, killSignal: 'SIGKILL', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).catch(() => undefined)

// ---------------------------------------------------------------------------
// Per-repo serialization — `git worktree add`/`remove`/`prune` all take the repo's
// worktree admin lock, so concurrent ops on the same repo (e.g. two same-repo sessions
// revived in one recovery wave) race and one fails with a lock error. Chain per-repoDir
// so they run one-at-a-time; different repos still run concurrently.
// ---------------------------------------------------------------------------

const repoLocks = new Map<string, Promise<unknown>>()

function withRepoLock<T>(repoDir: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoLocks.get(repoDir) ?? Promise.resolve()
  const run = prev.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  repoLocks.set(repoDir, tail)
  // Drop the entry once this op settles, but only if nothing newer chained onto it — otherwise
  // the map would pin the last op's closed-over values per repo forever. If a later op already
  // replaced the tail, leave it (that op owns cleanup).
  void tail.then(() => { if (repoLocks.get(repoDir) === tail) repoLocks.delete(repoDir) })
  return run
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type WorktreeConfig = {
  repoName: string      // e.g. "options_bot"
  spawnCwd: string      // e.g. "/Users/sam/trading"
  branchName: string    // e.g. "wt/vale" or "sf/build-topic"
  dirSuffix: string     // e.g. "options_bot-vale" or "options_bot-build-abc123"
  /** Why a folder at a candidate path must stay for a live session working in it, or null: such a folder is stepped aside like kept work, never cleared. */
  inUse?: (path: string) => string | null
}

export type WorktreeResult = {
  repoDir: string       // absolute path to the repo
  worktreePath: string  // absolute path to the worktree dir
  branch: string        // the branch name created
  baseBranch: string    // the ref it was created from (origin/<default> when the repo has a remote)
}

// ---------------------------------------------------------------------------
// Validation — shared by spawn_session and createWorktree
// ---------------------------------------------------------------------------

/**
 * Resolve a worktree target to an absolute repo path and verify it contains a
 * git repo. Single source of truth so a caller's early check and
 * createWorktree's actual creation can never disagree on resolution.
 */
export async function resolveAndValidateRepo(repoName: string, spawnCwd: string): Promise<string> {
  const base = resolve(spawnCwd)
  const repoDir = resolve(base, repoName)
  // Mirror validateWorktreeTarget's bounds check: the target must be strictly
  // nested under SPAWN_CWD, else createWorktree's resolve(repoDir, '..', '.worktrees')
  // escapes above/outside the sandbox. This is the true sink — guard here protects
  // every caller, not just a pre-check.
  if (repoDir === base || !repoDir.startsWith(base + '/')) {
    throw new Error(`worktree target "${repoName}" resolves to ${repoDir}, not a repo nested under SPAWN_CWD (${base}) — the root repo cannot be isolated and out-of-bounds paths are refused`)
  }
  try {
    // Async, off the daemon's loop; 15 s, since a loaded machine has been seen taking 5 s over a rev-parse.
    await execAsync('git', ['-C', repoDir, 'rev-parse', '--git-dir'], { timeout: 15_000, killSignal: 'SIGKILL' })
  } catch (err) {
    if ((err as { killed?: boolean }).killed) throw new Error(`worktree target "${repoName}": git did not answer within 15s at ${repoDir}`)
    throw new Error(`worktree target "${repoName}" is not a git repo at ${repoDir}`)
  }
  return repoDir
}

// ---------------------------------------------------------------------------
// The one "nothing to lose" guard — every path that deletes a worktree or branch
// asks it first: no uncommitted/untracked changes, no rebase/merge/cherry-pick/
// revert/bisect in progress, HEAD and the named branch fully on a remote.
// Gitignored files (node_modules, build output) are disposable. Returns why the
// work is at risk (unverifiable counts as at risk), or null when it's safe to delete.
// ---------------------------------------------------------------------------

export async function workAtRisk(repoDir: string, worktreePath: string, branch?: string): Promise<string | null> {
  try {
    if (existsSync(worktreePath)) {
      const git = (...args: string[]) => execAsync('git', ['-C', worktreePath, ...args], { timeout: 10_000 }).then(r => r.stdout.trim())
      if (await git('status', '--porcelain')) return 'uncommitted changes'
      const gitDir = await git('rev-parse', '--absolute-git-dir') // all these markers are per-worktree
      const midOp = ['rebase-merge', 'rebase-apply', 'sequencer', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG'].filter(f => existsSync(join(gitDir, f)))
      if (midOp.length) return `operation in progress (${midOp.join(', ')})`
      const unpushed = Number(await git('rev-list', '--count', 'HEAD', '--not', '--remotes'))
      if (unpushed > 0) return `${unpushed} unpushed commit(s)`
    }
    if (branch) {
      const n = await checkUnpushedCommits(repoDir, branch)
      if (n > 0) return `${n} unpushed commit(s) on ${branch}`
      if (n < 0) return `could not verify ${branch}`
    }
    return null
  } catch (err) {
    return `could not verify (${err instanceof Error ? err.message.split('\n')[0] : err})`
  }
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

/**
 * Create an isolated git worktree. Cleans up stale worktree/branch from
 * previous runs, resolves the base branch, and creates a new worktree.
 * Throws on failure (caller should handle).
 */
export async function createWorktree(config: WorktreeConfig): Promise<WorktreeResult> {
  const { repoName, spawnCwd, branchName, dirSuffix } = config
  const repoDir = await resolveAndValidateRepo(repoName, spawnCwd)

  // Serialize per-repo so concurrent spawns/recoveries on the same repo don't race the
  // worktree admin lock.
  return withRepoLock(repoDir, async () => {
    // A stale worktree/branch from a previous run is cleaned up — unless it holds work, or a live
    // session works in it (a killed session's worktree is kept then, and its name is free for reuse): step
    // aside to <name>-2, -3, … instead of touching it.
    let wtDir = '', branch = '', free = false, reusedHook: HookDecision | undefined
    for (let n = 1; n <= NAME_TRIES && !free; n++) {
      const suffix = n === 1 ? '' : `-${n}`
      wtDir = resolve(repoDir, '..', '.worktrees', dirSuffix + suffix)
      branch = branchName + suffix
      const inUse = config.inUse?.(wtDir)
      const lock = inUse ? undefined : await inspectLock(repoDir, wtDir)
      const risk = inUse ?? lock?.reason ?? await workAtRisk(repoDir, wtDir, branch)
      if (risk) process.stderr.write(`daemon: worktree: ${wtDir} (${branch}) kept from an earlier session (${risk}); trying the next name\n`)
      else { free = true; reusedHook = lock?.hook }
    }
    if (!free) throw new Error(`worktree ${dirSuffix}: it and -2…-${NAME_TRIES} all hold kept work — remove some`)
    // A folder left at this path still holds its repo's resources (and the hook's lock): the hook frees both.
    if (existsSync(wtDir)) await runCleanupHook(repoDir, wtDir, reusedHook)
    try { await execAsync('git', ['-C', repoDir, 'worktree', 'remove', wtDir, ...(reusedHook?.kind === 'run' ? ['--force', '--force'] : ['--force'])], { timeout: 10_000 }) } catch (err) {
      const nowLocked = reusedHook?.kind === 'run' ? null : (await inspectLock(repoDir, wtDir, true)).reason
      if (nowLocked) throw new Error(`worktree ${wtDir} kept (${nowLocked})`, { cause: err })
    }
    try { await execAsync('git', ['-C', repoDir, 'worktree', 'prune'], { timeout: 5_000 }) } catch {}
    try { await execAsync('git', ['-C', repoDir, 'branch', '-D', branch], { timeout: 5_000 }) } catch {}

    // Base: the current branch as the remote has it, else the remote default (both fetched), else local refs
    const baseBranch = await resolveBaseBranch(repoDir)

    // Create worktree
    try {
      await execAsync('git', ['-C', repoDir, 'worktree', 'add', '--no-track', '-b', branch, wtDir, baseBranch], { timeout: 15_000 })
      process.stderr.write(`daemon: worktree: created ${wtDir} (branch ${branch}) from ${baseBranch}\n`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new Error(`failed to create worktree: ${msg}`)
    }
    return { repoDir, worktreePath: wtDir, branch, baseBranch }
  })
}

// 'present' = the folder is already there (nothing done); 'attached' = worktree now materialized at the path; 'branch-gone' = the branch no
// longer exists (nothing to preserve); 'failed' = the branch DOES exist but `worktree
// add` failed (stale registration, lock, FS hiccup) — transient/retryable, and the
// caller must keep the worktree metadata so the branch isn't orphaned + later reaped.

/**
 * Recovery: re-materialize a worktree dir for an EXISTING branch when the dir was
 * removed while the session was dead but the branch (and its unpushed commits) may
 * still exist. Uses `worktree add <path> <branch>` (no -b) to attach to the existing
 * branch, preserving its commits — never creates a fresh branch.
 */
export async function reattachWorktree(repoDir: string, worktreePath: string, branch: string): Promise<ReattachResult> {
  if (existsSync(worktreePath)) return 'present'
  // Do BOTH the branch-exists check and the `worktree add` under the same per-repo lock, so no
  // concurrent daemon worktree op (createWorktree / destroyWorktree — both lock-serialized) can
  // delete the branch between the check and the add. This closes the daemon-internal TOCTOU; an
  // EXTERNAL `git branch -D` (outside the daemon's lock) is still possible and is classified
  // correctly by the post-add re-verify below.
  return withRepoLock(repoDir, async () => {
    // Branch must exist to reattach — otherwise there's nothing to preserve.
    try {
      await execAsync('git', ['-C', repoDir, 'rev-parse', '--verify', branch], { timeout: 5_000 })
    } catch {
      // rev-parse failed — distinguish "branch genuinely absent" (terminal → branch-gone) from
      // "repo itself unreachable" (dir/volume not ready at boot, lock, timeout → transient
      // 'failed', retryable; don't forget the branch). A false branch-gone is non-destructive:
      // the revive is refused (branch/worktree stay on disk), and recovery drops only the
      // session's re-addable PR watches — never code.
      try { await execAsync('git', ['-C', repoDir, 'rev-parse', '--git-dir'], { timeout: 5_000 }) } catch { return 'failed' }
      return 'branch-gone'
    }
    try { await execAsync('git', ['-C', repoDir, 'worktree', 'prune'], { timeout: 5_000 }) } catch {}
    try {
      await execAsync('git', ['-C', repoDir, 'worktree', 'add', worktreePath, branch], { timeout: 15_000 })
      process.stderr.write(`daemon: worktree: reattached ${worktreePath} → existing branch ${branch}\n`)
      return 'attached'
    } catch (err) {
      // Add failed though the branch verified moments ago under this same lock. No daemon op
      // could have removed it (lock held), so this is either an EXTERNAL `git branch -D` (→ the
      // re-verify sees it gone → branch-gone) or a transient add failure with the branch still
      // present (→ failed, retryable). Re-verify to tell them apart.
      try {
        await execAsync('git', ['-C', repoDir, 'rev-parse', '--verify', branch], { timeout: 5_000 })
      } catch {
        try { await execAsync('git', ['-C', repoDir, 'rev-parse', '--git-dir'], { timeout: 5_000 }) } catch { return 'failed' }
        process.stderr.write(`daemon: worktree: reattach ${worktreePath} — branch ${branch} vanished during add — treating as branch-gone\n`)
        return 'branch-gone'
      }
      // Branch still exists — transient add failure. Retryable.
      process.stderr.write(`daemon: worktree: reattach add failed for ${worktreePath} (${branch} still present, retryable): ${err instanceof Error ? err.message : err}\n`)
      return 'failed'
    }
  })
}

// ---------------------------------------------------------------------------
// Destroy
// ---------------------------------------------------------------------------

// A hook stops and removes a docker database stack, which takes seconds; destroyWorktree holds the
// repo lock meanwhile, so this bounds how long one kill can stall other spawns on the same repo.
export const CLEANUP_HOOK_TIMEOUT_MS = 60_000

// The longest each operation can take, every git call in it running to its own timeout: `WsHost` waits this long (plus a margin) for a remote
// host's answer, so a slow host reports its own failure instead of finishing work the daemon has given up on. A new git call in a step below
// adds its timeout here. Waiting behind another operation on the same repo is not counted.
const LOCK_AND_HOOK_CHECK_MS = 10_000 + 50_000   // inspectLock's list, and cleanupHookDecision's ten reads (made once: for a locked tree in inspectLock, else in runCleanupHook)
const WORK_AT_RISK_MS = 30_000 + 10_000          // its three reads, and checkUnpushedCommits' two
const REMOVE_MS = 40_000                         // worktree remove, the re-read of its lock, rm -rf, prune, branch -D
const RESOLVE_BASE_MS = 65_000                   // resolveBaseBranch: three fetches and seven reads
const NAME_TRIES = 5
export const DESTROY_WORKTREE_BUDGET_MS = WORK_AT_RISK_MS + LOCK_AND_HOOK_CHECK_MS + CLEANUP_HOOK_TIMEOUT_MS + REMOVE_MS
export const CREATE_WORKTREE_BUDGET_MS = 15_000 + NAME_TRIES * (LOCK_AND_HOOK_CHECK_MS + WORK_AT_RISK_MS) + CLEANUP_HOOK_TIMEOUT_MS + REMOVE_MS + RESOLVE_BASE_MS + 15_000
export const REATTACH_WORKTREE_BUDGET_MS = 35_000   // two reads, prune, worktree add, two reads
export const ADOPT_WORKTREE_BUDGET_MS = 30_000      // linkedWorktreeAt's three reads
/** When `cleanScratchWorktrees` stops starting on another folder; the one under way may still take a destroy's time. */
export const CLEAN_SCRATCH_BUDGET_MS = 120_000
/** A repo's own teardown script, run before its worktree is removed. A lock whose reason names it is lifted only when the hook is trusted and executable (`--force --force` runs only when `hook.kind === 'run'`); missing/skipped hooks keep the lock. */
const CLEANUP_HOOK = 'bin/dev/on-worktree-remove.sh'

let cleanupHookTimeoutMs = CLEANUP_HOOK_TIMEOUT_MS
export const _setCleanupHookTimeoutForTesting = (ms?: number): void => { cleanupHookTimeoutMs = ms ?? CLEANUP_HOOK_TIMEOUT_MS }

type WorktreeBlock = { path: string; lines: string[] }
type HookDecision = { kind: 'missing' } | { kind: 'run'; script: string; cwd: string } | { kind: 'skip'; reason: string }

const parseWorktreeBlocks = (stdout: string): WorktreeBlock[] =>
  stdout.split('\0\0').flatMap(b => { const lines = b.split('\0'); return lines[0]?.startsWith('worktree ') ? [{ path: lines[0].slice(9), lines }] : [] })

async function originDefaultCandidates(repoDir: string): Promise<string[]> {
  const sym = await execAsync('git', ['-C', repoDir, 'symbolic-ref', 'refs/remotes/origin/HEAD'], { timeout: 5_000 }).then(r => r.stdout.trim(), () => '')
  return sym ? [sym.replace(/^refs\/remotes\/origin\//, '')] : ['main', 'master']
}

/** Local default-branch ref for trusting hooks (no fetch, never the current branch): origin/HEAD → origin/{main,master}; local {main,master} only with no remotes. `origin`: the repo has one. */
async function defaultBranchRef(repoDir: string): Promise<{ ref: string | null; origin: boolean }> {
  const git = (...args: string[]) => execAsync('git', ['-C', repoDir, ...args], { timeout: 5_000 })
  const remotes = await git('remote').then(r => r.stdout.trim().split('\n').filter(Boolean), () => null)
  if (!remotes) return { ref: null, origin: false }
  const origin = remotes.includes('origin')
  let refs: string[] = []
  if (origin) refs = (await originDefaultCandidates(repoDir)).map(n => `refs/remotes/origin/${n}`)
  else if (remotes.length === 0) refs = ['refs/heads/main', 'refs/heads/master']
  for (const ref of refs) if (await git('rev-parse', '--verify', '--quiet', ref).then(() => true, () => false)) return { ref, origin }
  return { ref: null, origin }
}

/**
 * Git never moves `refs/remotes/origin/HEAD` when the remote renames its default branch, so an old clone compares the hook with a dead
 * branch. The skips that can come from that name the commands that read the remote's default again (the fetch first: set-head needs
 * the new branch's ref here); hydra does not ask the remote itself. Conditional: a branch that edits its hook also "differs", and the ref may be right.
 */
function staleDefaultHint(repoDir: string, ref: string | null): string {
  const git = `git -C ${/^[\w./-]+$/.test(repoDir) ? repoDir : shq(repoDir)}`
  const when = ref ? "if that is no longer origin's default branch" : "to set origin's default branch from the remote"
  return `; ${when}, run \`${git} fetch origin && ${git} remote set-head origin --auto\` so hydra can trust the hook`
}

/** Decide whether running a worktree's cleanup hook is safe (shared by inspectLock and runCleanupHook). Path is executed directly because hooks derive the worktree name from `dirname "$0"`. */
async function cleanupHookDecision(repoDir: string, worktreePath: string, blocks?: WorktreeBlock[]): Promise<HookDecision> {
  const script = join(worktreePath, CLEANUP_HOOK)
  const skip = (reason: string): HookDecision => ({ kind: 'skip', reason })
  let st
  try { st = lstatSync(script) } catch (err) { return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : skip('unreadable') }
  if (!st.isFile() || !(st.mode & 0o111)) return skip('not an executable regular file')
  const realWt = real(worktreePath), realScript = join(realWt, CLEANUP_HOOK)
  if (real(script) !== realScript) return skip('path resolves through a symlink')
  const git = (cwd: string, ...args: string[]) => execAsync('git', ['-C', cwd, ...args], { timeout: 5_000 }).then(r => r.stdout)
  try {
    if (real((await git(worktreePath, 'rev-parse', '--show-toplevel')).trim()) !== realWt) return skip('not a git worktree root')
    await git(worktreePath, 'ls-files', '--error-unmatch', '--', CLEANUP_HOOK)
    if ((await git(worktreePath, 'status', '--porcelain', '--', CLEANUP_HOOK)).trim()) return skip('modified in worktree')
  } catch { return skip('untracked or unreadable in git') }
  try {
    const myBase = basename(realWt)
    const list = blocks ?? parseWorktreeBlocks(await git(repoDir, 'worktree', 'list', '--porcelain', '-z'))
    if (list.some(b => real(b.path) !== realWt && basename(real(b.path)) === myBase)) return skip(`another worktree shares basename "${myBase}"`)
  } catch { return skip('could not list sibling worktrees') }
  const { ref: defaultRef, origin } = await defaultBranchRef(repoDir)
  const hint = origin ? staleDefaultHint(repoDir, defaultRef) : ''
  if (!defaultRef) return skip(`no default branch ref found${hint}`)
  try {
    const match = /^100755 blob ([0-9a-f]+)\t/.exec((await git(repoDir, 'ls-tree', defaultRef, '--', CLEANUP_HOOK)).trim())
    if (!match) return skip(`absent or not executable on ${defaultRef}${hint}`)
    if ((await git(repoDir, 'hash-object', '--no-filters', '--', realScript)).trim() !== match[1]) return skip(`differs from ${defaultRef}${hint}`)
  } catch { return skip(`could not compare with ${defaultRef}`) }
  return { kind: 'run', script: realScript, cwd: realWt }
}

/** Run `script` in its own detached process group with stdio ignored so timeout SIGKILLs the whole tree and settles immediately. */
function execCleanupHook(script: string, cwd: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(script, [], { cwd, detached: true, stdio: 'ignore' })
    let settled = false
    const finish = (err?: Error) => { if (settled) return; settled = true; clearTimeout(timer); err ? reject(err) : resolve() }
    const timer = setTimeout(() => {
      if (child.pid && child.pid > 0) try { process.kill(-child.pid, 'SIGKILL') } catch {}
      finish(new Error(`timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    child.once('error', finish)
    child.once('close', (code, signal) => finish(code === 0 ? undefined : new Error(signal ? `killed by ${signal}` : `exited with code ${code}`)))
  })
}

/**
 * Run the repo's own `bin/dev/on-worktree-remove.sh` (drops the worktree's databases, removes its
 * docker stack) only when it is a clean tracked executable regular file byte-identical to the repo's default
 * branch and no sibling worktree shares this directory's basename. No argument: the script names
 * the worktree from its own directory, as the repo's Makefile does. Skips and failures are logged
 * and removal goes on. A scratch worktree is cleaned before it is removed, so a hook that dirties
 * the tree gets it kept and cleaned again on the next kill.
 */
async function runCleanupHook(repoDir: string, worktreePath: string, prechecked?: HookDecision): Promise<void> {
  const decision = prechecked ?? await cleanupHookDecision(repoDir, worktreePath)
  if (decision.kind === 'missing') return
  if (decision.kind === 'skip') { process.stderr.write(`daemon: worktree: skipped cleanup hook for ${worktreePath} (${decision.reason})\n`); return }
  try {
    await execCleanupHook(decision.script, decision.cwd, cleanupHookTimeoutMs)
    process.stderr.write(`daemon: worktree: ran cleanup hook for ${worktreePath}\n`)
  } catch (err) {
    process.stderr.write(`daemon: worktree: cleanup hook failed for ${worktreePath}, removing it anyway: ${err instanceof Error ? err.message : err}\n`)
  }
}

/**
 * Destroy a worktree: run cleanup hook, remove worktree, prune, delete branch.
 * Best-effort — logs failures but doesn't throw. Safe to call if already gone.
 * Work at risk (see workAtRisk), and a lock other than the cleanup hook's, keep it: returns why, else null.
 * keepBranch: the folder goes and the branch stays (a worktree the session made itself, whose branch is not hydra's to delete).
 */
export async function destroyWorktree(repoDir: string, worktreePath: string, branch: string, force?: boolean, keepBranch?: boolean): Promise<string | null> {
  // Serialize per-repo so a destroy can't race a concurrent add/reattach on the same repo.
  return withRepoLock(repoDir, async () => {
    // A kept branch (keepBranch) loses nothing when it has unpushed commits: only what is in the folder can be lost.
    const risk = force ? null : await workAtRisk(repoDir, worktreePath, keepBranch ? undefined : branch)
    if (risk) {
      process.stderr.write(`daemon: worktree: kept ${worktreePath} (${branch}): ${risk}\n`)
      return risk
    }
    // Skip if worktree dir is genuinely gone (ENOENT); other errors (e.g. EACCES) keep it.
    let gone = false
    try { lstatSync(worktreePath) } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') { const msg = `could not inspect ${worktreePath}: ${code}`; process.stderr.write(`daemon: worktree: kept ${worktreePath} (${branch}): ${msg}\n`); return msg }
      gone = true
    }
    if (gone) {
      process.stderr.write(`daemon: worktree: ${worktreePath} already gone, skipping destroy\n`)
      // Prune skips a locked entry: drop it when the hook's lock is all that holds it (folder gone, so skip cleanupHookDecision).
      if ((await inspectLock(repoDir, worktreePath, true)).hookLocked) try { await execAsync('git', ['-C', repoDir, 'worktree', 'remove', worktreePath, '--force', '--force'], { timeout: 10_000 }) } catch {}
      try { await execAsync('git', ['-C', repoDir, 'worktree', 'prune'], { timeout: 5_000 }) } catch {}
      if (!keepBranch) try { await execAsync('git', ['-C', repoDir, 'branch', '-D', branch], { timeout: 5_000 }) } catch {}
      return null
    }

    // The deciding lock check: under the repo lock, and even when forced.
    const lock = await inspectLock(repoDir, worktreePath)
    if (lock.reason) {
      process.stderr.write(`daemon: worktree: kept ${worktreePath} (${branch}): ${lock.reason}\n`)
      return lock.reason
    }

    await runCleanupHook(repoDir, worktreePath, lock.hook)

    // Remove worktree
    try {
      // Twice only for a trusted hook-locked tree whose hook ran; single --force never lifts an unexpected lock.
      await execAsync('git', ['-C', repoDir, 'worktree', 'remove', worktreePath, ...(lock.hook?.kind === 'run' ? ['--force', '--force'] : ['--force'])], { timeout: 10_000 })
      process.stderr.write(`daemon: worktree: removed ${worktreePath}\n`)
    } catch {
      const nowLocked = lock.hook?.kind === 'run' ? null : (await inspectLock(repoDir, worktreePath, true)).reason
      if (nowLocked) { process.stderr.write(`daemon: worktree: kept ${worktreePath} (${branch}): ${nowLocked}\n`); return nowLocked }
      // Fallback: rm -rf if git remove fails (only for paths inside .worktrees/)
      if (worktreePath.includes('/.worktrees/') && existsSync(worktreePath)) {
        try {
          await execAsync('rm', ['-rf', worktreePath], { timeout: 10_000 })
          process.stderr.write(`daemon: worktree: rm -rf ${worktreePath} (git remove failed)\n`)
        } catch (err) {
          process.stderr.write(`daemon: worktree: rm -rf also failed: ${err instanceof Error ? err.message : err}\n`)
        }
      }
    }

    // Prune stale worktree metadata
    try { await execAsync('git', ['-C', repoDir, 'worktree', 'prune'], { timeout: 5_000 }) } catch {}

    // Delete branch
    if (!keepBranch) try {
      await execAsync('git', ['-C', repoDir, 'branch', '-D', branch], { timeout: 5_000 })
      process.stderr.write(`daemon: worktree: deleted branch ${branch}\n`)
    } catch {}
    return null
  })
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Count unpushed commits on a branch. Returns 0 if the branch has no unpushed commits
 * OR genuinely doesn't exist; returns -1 if the count couldn't be determined (transient
 * git/repo error while the branch DOES exist) so callers can warn conservatively rather
 * than silently treat "unknown" as "safe to delete".
 */
export async function checkUnpushedCommits(repoDir: string, branch: string): Promise<number> {
  try {
    const { stdout } = await execAsync(
      'git', ['-C', repoDir, 'log', branch, '--not', '--remotes', '--oneline'],
      { timeout: 5_000 },
    )
    const lines = stdout.trim().split('\n').filter(Boolean)
    return lines.length
  } catch {
    // Distinguish "branch absent → 0, nothing to lose" from "branch present but the count
    // failed → -1, unknown". If even rev-parse fails, treat as absent (0).
    try {
      await execAsync('git', ['-C', repoDir, 'rev-parse', '--verify', branch], { timeout: 5_000 })
      return -1
    } catch {
      return 0
    }
  }
}

/**
 * The ref a new worktree branches from: what a worker can push and open a pull request against.
 * The checkout's current branch as the remote has it, fetched, when that contains the checkout's tip (a
 * feature branch the operator pushed keeps its context); otherwise the remote's default branch, fetched, so a worker never
 * inherits commits that exist on no remote (a local-only branch the checkout runs). Only a repo with
 * no usable remote falls back to local refs: current branch → main → master.
 */
async function resolveBaseBranch(repoDir: string): Promise<string> {
  const git = (...args: string[]) => execAsync('git', ['-C', repoDir, ...args], { timeout: 5_000 })

  try {
    const current = (await git('branch', '--show-current')).stdout.trim()
    if (current) {
      // A failed fetch (offline) leaves the last-known origin ref.
      await fetchQuietly(repoDir, current)
      await git('merge-base', '--is-ancestor', 'HEAD', `refs/remotes/origin/${current}`)
      return `origin/${current}`
    }
  } catch {}

  for (const name of await originDefaultCandidates(repoDir)) {
    try {
      // A failed fetch (offline) leaves the last-known origin ref, still better than the checkout's branch.
      await fetchQuietly(repoDir, name)
      await git('rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`)
      return `origin/${name}`
    } catch {}
  }

  try {
    const { stdout } = await git('branch', '--show-current')
    if (stdout.trim()) return stdout.trim()
  } catch {}
  try {
    await git('rev-parse', '--verify', 'main')
    return 'main'
  } catch {
    return 'master'
  }
}

// ---------------------------------------------------------------------------
// Session scratchpad worktrees — `git worktree add`s a Claude session made on its
// own under its scratchpad (<tmp>/claude-<uid>/<project>/<session id>/scratchpad).
// Hydra never recorded them, so without this they outlive the session forever.
// ---------------------------------------------------------------------------

export function sessionScratchpads(claudeSessionId: string, root = `/private/tmp/claude-${process.getuid?.() ?? 0}`): string[] {
  try {
    return readdirSync(root).map(p => join(root, p, claudeSessionId, 'scratchpad')).filter(d => existsSync(d))
  } catch { return [] }
}

// Linked worktrees (a `.git` FILE) directly in dir or one level below. Symlinks are
// never followed, and every hit must really live inside dir: nothing outside the
// session's scratchpad can be reached.
export function worktreesIn(dir: string): string[] {
  const found: string[] = []
  let base: string
  try { base = realpathSync(dir) + '/' } catch { return found }
  const visit = (d: string, depth: number) => {
    let names: string[]
    try { names = readdirSync(d) } catch { return }
    for (const n of names) {
      const p = join(d, n)
      try { const st = lstatSync(p); if (st.isSymbolicLink() || !st.isDirectory() || !realpathSync(p).startsWith(base)) continue } catch { continue }
      try { if (statSync(join(p, '.git')).isFile()) { found.push(p); continue } } catch {}
      if (depth < 1) visit(p, depth + 1)
    }
  }
  visit(dir, 0)
  return found
}

/**
 * Remove the worktrees under dirs that hold nothing to lose: no uncommitted or
 * untracked changes, no rebase/merge/cherry-pick/revert/bisect in progress, and every
 * commit on HEAD is on a remote. Anything else is kept and reported. Branches are left
 * alone. Gitignored files (node_modules, build output) are treated as disposable. `skip`: folders another path removes.
 */
export async function cleanScratchWorktrees(
  dirs: string[],
  force?: boolean,
  skip: readonly string[] = [],
  budgetMs = CLEAN_SCRATCH_BUDGET_MS,
): Promise<{ removed: string[]; kept: Array<{ path: string; reason: string }> }> {
  const removed: string[] = []
  const kept: Array<{ path: string; reason: string }> = []
  const skipped = new Set(skip.map(real))
  const deadline = nowMs() + budgetMs
  for (const wt of dirs.flatMap(worktreesIn)) {
    if (skipped.has(real(wt))) continue // a worktree the session adopted goes through removeAdoptedWorktree, which checks who uses it
    if (nowMs() >= deadline) {
      kept.push({ path: wt, reason: 'deferred: clean_scratch deadline exceeded' })
      continue
    }
    try {
      const risk = force ? null : await workAtRisk(wt, wt)
      if (risk) { if (existsSync(wt)) kept.push({ path: wt, reason: risk }); continue } // gone meanwhile: another kill got it
      const commonDir = (await execAsync('git', ['-C', wt, 'rev-parse', '--git-common-dir'], { timeout: 10_000 })).stdout.trim()
      const repo = dirname(resolve(wt, commonDir))
      const locked = await withRepoLock(repo, async () => {
        const lock = await inspectLock(repo, wt)
        if (lock.reason) return lock.reason
        await runCleanupHook(repo, wt, lock.hook)
        // At most one --force here, on purpose: a hook lock the hook did not lift makes git refuse, and the folder is kept.
        await execAsync('git', ['-C', repo, 'worktree', 'remove', ...(force ? ['--force'] : []), wt], { timeout: 10_000 })
        return null
      })
      if (locked) { kept.push({ path: wt, reason: locked }); continue }
      removed.push(wt)
    } catch (err) {
      if (existsSync(wt)) kept.push({ path: wt, reason: `could not verify (${err instanceof Error ? err.message.split('\n')[0] : err})` })
    }
  }
  return { removed, kept }
}

// ---------------------------------------------------------------------------
// Worktrees a session made itself (`git worktree add` in its own shell; the mod reports each: adopt_worktree)
// ---------------------------------------------------------------------------


/**
 * What git says the folder is, never what a caller says: the root of a linked worktree (its `.git` is a file) on a branch, with the
 * main checkout it was cut from. The main checkout, a folder inside a worktree, and a detached HEAD (no branch to keep) are refused.
 */
export async function linkedWorktreeAt(path: string): Promise<LinkedWorktree> {
  if (!isAbsolute(path)) return { ok: false, reason: `${path} is not an absolute path` }
  const git = (cwd: string, ...args: string[]) => execAsync('git', ['-C', cwd, ...args], { timeout: 10_000 }).then(r => r.stdout.trim())
  try {
    const top = await git(path, 'rev-parse', '--show-toplevel')
    if (realpathSync(path) !== realpathSync(top)) return { ok: false, reason: `${path} is inside the worktree ${top}, not its root` }
    if (!statSync(join(top, '.git')).isFile()) return { ok: false, reason: `${path} is a main checkout, not a linked worktree` }
    const branch = await git(top, 'branch', '--show-current')
    if (!branch) return { ok: false, reason: `${path} has a detached HEAD: there is no branch to keep` }
    return { ok: true, worktree: { repo: dirname(resolve(top, await git(top, 'rev-parse', '--git-common-dir'))), path: top, branch, birthtimeMs: statSync(top).birthtimeMs } }
  } catch (err) {
    return { ok: false, reason: `git could not read ${path} as a worktree (${err instanceof Error ? err.message.split('\n')[0] : err})` }
  }
}

/** Working directories of every process, or undefined when lsof cannot be read (a failed read must not look like "nothing is there"). */
export async function processCwds(): Promise<string[] | undefined> {
  try {
    // lsof lives in /usr/sbin on macOS, which a launchd-started daemon's PATH lacks: without it every read fails and every folder is kept.
    const env = { ...process.env, PATH: `${process.env.PATH ?? ''}:/usr/sbin:/sbin` }
    const { stdout } = await execAsync('lsof', ['-a', '-d', 'cwd', '-Fn'], { timeout: 15_000, maxBuffer: 32 * 1024 * 1024, env })
    return stdout.split('\n').filter(l => l.startsWith('n')).map(l => l.slice(1))
  } catch { return undefined }
}

/**
 * Why a worktree must stay though its work is safe, or null: another live session names it (`usedBy`), or a process has its
 * working directory inside it. `cwds` undefined (lsof unreadable) counts as in use: fail closed. `roots` are the folder's names
 * (as written, and with symlinks resolved), since a process reports the resolved one.
 */
export function inUseReason(roots: readonly string[], usedBy: readonly string[], cwds: readonly string[] | undefined): string | null {
  if (usedBy.length) return `in use by session ${usedBy.join(', ')}`
  if (!cwds) return 'could not tell whether a process is using it (lsof failed)'
  return cwds.some(c => roots.some(r => c === r || c.startsWith(r + '/'))) ? 'a running process has its working directory inside it' : null
}

/** A path with symlinks resolved (what git and lsof report), or as written when it does not exist. */
export const real = (p: string): string => { try { return realpathSync(p) } catch { return p } }

/** True when a session's worktree claim refers to `path` on this disk (symlink-resolved; stale adopted entries ignored). */
export function claimUsesWorktree(
  claim: { ownPath?: string; cwd?: string; adopted?: readonly AdoptedWorktree[] },
  path: string,
  resolvePath: (p: string) => string = real,
  isStale: (w: AdoptedWorktree) => string | null = staleReason,
): boolean {
  const root = resolvePath(path)
  const inside = (dir: string | undefined) => !!dir && (resolvePath(dir) === root || resolvePath(dir).startsWith(root + '/'))
  return (!!claim.ownPath && resolvePath(claim.ownPath) === root)
    || !!claim.adopted?.some(w => resolvePath(w.path) === root && !isStale(w))
    || inside(claim.cwd)
}

/** How long a process still exiting is waited for: `tries` reads of lsof, `delayMs` apart. A plain process dies on SIGHUP; a nohup'd one stays and keeps the folder. */
export type Wait = { tries: number; delayMs: number }
export const KILL_WAIT: Wait = Object.freeze({ tries: 3, delayMs: 1000 })
/** removeAdoptedWorktree's longest: adoptedKeepReason's checks (each lsof read up to 15 s), then the destroy. */
export const REMOVE_ADOPTED_BUDGET_MS = LOCK_AND_HOOK_CHECK_MS + KILL_WAIT.tries * (15_000 + KILL_WAIT.delayMs) + WORK_AT_RISK_MS + DESTROY_WORKTREE_BUDGET_MS

/** `wait`: retry while the only reason is a process in the folder (kill passes one; a read-only list does not). An unreadable lsof or another session's record is never retried. */
async function inUseNow(wt: AdoptedWorktree, usedBy: readonly string[], wait: Wait | undefined, cwdsOf: () => Promise<string[] | undefined>): Promise<string | null> {
  const roots = [...new Set([wt.path, real(wt.path)])]
  for (let n = 1; ; n++) {
    const cwds = await cwdsOf()
    const why = inUseReason(roots, usedBy, cwds)
    if (!why || !wait || !cwds || usedBy.length || n >= wait.tries) return why
    await new Promise(r => setTimeout(r, wait.delayMs))
  }
}

/** The folder is the one that was recorded, not one created again at its path: the birthtime says, whatever branch it is on now. */
export function staleReason(wt: AdoptedWorktree): string | null {
  return existsSync(wt.path) && statSync(wt.path).birthtimeMs !== wt.birthtimeMs ? 'is a different folder than the one recorded (removed and created again)' : null
}

/** Why git will not let the folder go: a `git worktree lock` other than a trusted cleanup hook's (rawOnly skips hook verification). */
async function inspectLock(repoDir: string, worktreePath: string, rawOnly = false): Promise<{ reason: string | null; hook?: HookDecision; hookLocked?: boolean }> {
  try {
    const { stdout } = await execAsync('git', ['-C', repoDir, 'worktree', 'list', '--porcelain', '-z'], { timeout: 10_000 })
    const blocks = parseWorktreeBlocks(stdout)
    const lock = blocks.find(b => real(b.path) === real(worktreePath))?.lines.find(l => l === 'locked' || l.startsWith('locked '))
    if (lock === undefined) return { reason: null }
    const reason = lock.slice(7), hookLocked = reason.includes(CLEANUP_HOOK)
    if (!rawOnly && hookLocked) {
      const hook = await cleanupHookDecision(repoDir, worktreePath, blocks)
      if (hook.kind === 'run') return { reason: null, hook, hookLocked }
      if (hook.kind === 'skip') return { reason: `the worktree is locked (${reason}; cleanup hook skipped: ${hook.reason})`, hook, hookLocked }
    }
    return { reason: `the worktree is locked${reason ? ` (${reason})` : ''}`, hookLocked }
  } catch (err) { return { reason: `could not read git's worktree list (${err instanceof Error ? err.message.split('\n')[0] : err})` } }
}
/**
 * The one decision for a worktree a session made itself: why it would be kept, or null when removing it loses nothing. Kill
 * (with a `wait`) and `hydra worktrees` (reading lsof once for all rows, through `cwdsOf`) both ask it. Work at risk is destroyWorktree's own check, run again under the repo lock there.
 */
export async function adoptedKeepReason(wt: AdoptedWorktree, usedBy: readonly string[], wait?: Wait, cwdsOf: () => Promise<string[] | undefined> = processCwds, force?: boolean): Promise<string | null> {
  return staleReason(wt) ?? (await inspectLock(wt.repo, wt.path)).reason ?? await inUseNow(wt, usedBy, wait, cwdsOf) ?? (force ? null : await workAtRisk(wt.repo, wt.path))
}

/** Kill's step for a worktree the session made itself: removed when adoptedKeepReason says nothing keeps it; the branch always stays. `force` (the session's forceWorktreeCleanup) skips only the work-at-risk check: a locked, replaced or used folder is still kept. Returns why it was kept, else null. */
export async function removeAdoptedWorktree(wt: AdoptedWorktree, usedBy: readonly string[], wait: Wait = KILL_WAIT, force?: boolean): Promise<string | null> {
  if (!existsSync(wt.path)) return null // already gone (the session removed it): nothing to keep, nothing to check
  const why = await adoptedKeepReason(wt, usedBy, wait, undefined, force)
  if (why) {
    process.stderr.write(`daemon: worktree: kept ${wt.path} (${wt.branch}): ${why}\n`)
    return why
  }
  const kept = await destroyWorktree(wt.repo, wt.path, wt.branch, force, true)
  // destroyWorktree answers null when git could not remove the folder (e.g. a read-only parent): say so rather than report it gone.
  return kept ?? (existsSync(wt.path) ? 'removal failed: the folder is still there' : null)
}
