import { existsSync } from 'fs'
import type { SessionInfo, SessionWorktree } from '../sessions/registry.js'
import { hosts } from '../infra/host/pool.js'

/** Why a revive was refused for its worktree: `unavailable`, the folder could not be put back just now (its branch is still
 *  there); `gone`, the folder and its branch are both gone and the caller named no folder for a fresh start. */
export type WorktreeRefusal = 'unavailable' | 'gone'

/** Where a revived session works: `ready`, its worktree (on disk now) or none (it never had one); `fresh`, a new start in the
 *  caller's folder, its worktree and branch being gone; `refused`, nowhere, with why. */
export type RevivePlace =
  | { kind: 'ready'; worktree?: SessionWorktree }
  | { kind: 'fresh' }
  | { kind: 'refused'; refusal: WorktreeRefusal; reason: string }

/**
 * The one place that decides where a revived session works. A session that had a worktree works there and nowhere else: a
 * folder pruned while it was dead is put back on its branch; if that cannot be done just now (the branch is still there) the
 * revive is refused and can be tried again. If the branch is gone too, there is nothing to continue: a caller that names a folder
 * for a fresh start (`freshIn`, a specialist's workdir) gets a fresh start there, and any other is refused. Never the main
 * checkout, where a fresh agent would edit the shared tree. It changes nothing: a refusal leaves everything as it was.
 */
export async function resolveWorktree(dead: SessionInfo | undefined, name: string, freshIn?: string): Promise<RevivePlace> {
  const wt = dead?.worktree
  if (!dead || !wt || existsSync(wt.path)) return { kind: 'ready', worktree: wt }
  const st = await hosts.of(dead).worktree({ kind: 'reattach', repo: wt.repo, path: wt.path, branch: wt.branch })
  if (st === 'attached') return { kind: 'ready', worktree: wt }
  if (st === 'failed') {
    process.stderr.write(`daemon: revive ${name}: worktree ${wt.path} is missing and could not be put back on ${wt.branch} just now — not revived\n`)
    return { kind: 'refused', refusal: 'unavailable', reason: `the session's worktree ${wt.path} is missing and could not be put back just now (branch ${wt.branch} is still there), so it was not revived. It is never started in the main checkout instead: try again shortly` }
  }
  if (freshIn) {
    process.stderr.write(`daemon: revive ${name}: worktree ${wt.path} and branch ${wt.branch} are gone — a fresh start in ${freshIn}\n`)
    return { kind: 'fresh' }
  }
  process.stderr.write(`daemon: revive ${name}: worktree ${wt.path} and branch ${wt.branch} are gone — not revived\n`)
  return { kind: 'refused', refusal: 'gone', reason: `the session's worktree ${wt.path} and branch ${wt.branch} are both gone (merged or pruned?), so it was not revived: a session that worked in a worktree is never restarted in the main checkout. Spawn a new session for further work` }
}
