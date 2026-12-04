// The worktrees a session made itself with `git worktree add` (SessionInfo.adoptedWorktrees): taking one on, who else is
// using one, and the `hydra worktrees` list. Removal at kill is in kill.ts, through infra/worktree-manager.ts.
import { realpathSync } from 'fs'
import { occupancy } from '../sessions/session-reachability.js'
import { registry, type SessionInfo } from '../sessions/registry.js'
import { adoptedKeepReason, linkedWorktreeAt, workAtRisk } from '../infra/worktree-manager.js'

// git reports a folder with symlinks resolved; a record made by createWorktree has the path as written.
const real = (p: string): string => { try { return realpathSync(p) } catch { return p } }

/** adopt_worktree: record the folder against the calling session. git, not the caller, says what the folder is (linkedWorktreeAt), so a wrong path is refused. */
export async function adoptWorktree(sessionId: string | undefined, path: string): Promise<string> {
  const info = sessionId ? registry.get(sessionId) : undefined
  if (!info) throw new Error('adopt_worktree needs a session of its own')
  const found = await linkedWorktreeAt(path)
  if (!found.ok) throw new Error(found.reason)
  const wt = found.worktree
  if (info.worktree && real(info.worktree.path) === wt.path) throw new Error(`${wt.path} is this session's own worktree, which hydra already tracks`)
  const users = liveSessionsUsing(wt.path, info)
  if (users.length) throw new Error(`${wt.path} is already named by live session ${users.join(', ')}`)
  if (info.adoptedWorktrees?.some(w => w.path === wt.path)) return `already adopted: ${wt.path}`
  info.adoptedWorktrees = [...(info.adoptedWorktrees ?? []), wt]
  registry.persist()
  return `adopted ${wt.path} (branch ${wt.branch})`
}

/** Names of the other live sessions whose record names this folder, as their own worktree or one they made. */
export function liveSessionsUsing(path: string, self: SessionInfo): string[] {
  return [...registry.values()]
    .filter(s => s !== self && occupancy(s) !== 'dead' && [s.worktree, ...(s.adoptedWorktrees ?? [])].some(w => w && real(w.path) === real(path)))
    .map(s => s.tmuxName)
}

/** `reason`: what would keep the worktree at kill, null when a kill would remove it. */
export type WorktreeRow = { session: string; dead: boolean; kind: 'own' | 'made'; path: string; branch: string; reason: string | null }

/**
 * One row per worktree each session holds, with the decision a kill would take. A session's own worktree goes through destroyWorktree
 * (work at risk only); the ones it made go through adoptedKeepReason, as kill does, without kill's wait for a process to exit.
 */
export async function worktreeRows(): Promise<WorktreeRow[]> {
  const rows: WorktreeRow[] = []
  for (const s of registry.values()) {
    const dead = occupancy(s) === 'dead'
    if (s.worktree) rows.push({ session: s.tmuxName, dead, kind: 'own', path: s.worktree.path, branch: s.worktree.branch, reason: await workAtRisk(s.worktree.repo, s.worktree.path, s.worktree.branch) })
    for (const w of s.adoptedWorktrees ?? []) rows.push({ session: s.tmuxName, dead, kind: 'made', path: w.path, branch: w.branch, reason: await adoptedKeepReason(w, liveSessionsUsing(w.path, s), false) })
  }
  return rows
}

export function formatWorktrees(rows: readonly WorktreeRow[]): string {
  if (rows.length === 0) return 'no session holds a worktree'
  return rows.map(r => `${r.session}${r.dead ? ' (ended)' : ''}  ${r.kind}  ${r.path}  [${r.branch}]  ${r.reason ?? 'safe'}`).join('\n')
}
