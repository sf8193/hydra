// The worktrees a session made itself with `git worktree add` (SessionInfo.adoptedWorktrees): taking one on, who else is
// using one, and the `hydra worktrees` list. Removal at kill is in kill.ts, through infra/worktree-manager.ts.
import { occupancy } from '../sessions/session-reachability.js'
import { registry, type SessionInfo } from '../sessions/registry.js'
import { adoptedKeepReason, linkedWorktreeAt, processCwds, real, staleReason, workAtRisk } from '../infra/worktree-manager.js'

/** adopt_worktree: record the folder against the calling session. git, not the caller, says what the folder is (linkedWorktreeAt), so a wrong path is refused. */
export async function adoptWorktree(sessionId: string | undefined, path: string): Promise<string> {
  const info = sessionId ? registry.get(sessionId) : undefined
  if (!info) throw new Error('adopt_worktree needs a session of its own')
  const found = await linkedWorktreeAt(path)
  if (!found.ok) throw new Error(found.reason)
  const wt = found.worktree
  if (info.worktree && real(info.worktree.path) === wt.path) throw new Error(`${wt.path} is this session's own worktree, which hydra already tracks`)
  // A folder another record names (a live session's, or one that ended and may be resumed) is not this session's to take, and one
  // older than this session was not made by it: a mistaken or hostile call must not hand B the folder A uses.
  const users = await claimants(wt.path, info)
  if (users.length) throw new Error(`${wt.path} is already named by session ${users.join(', ')}`)
  if (wt.birthtimeMs! < info.createdAt) throw new Error(`${wt.path} is older than this session, so it did not make it`)
  // The same path again replaces its entry: the branch or the folder may be new.
  info.adoptedWorktrees = [...(info.adoptedWorktrees ?? []).filter(w => real(w.path) !== wt.path), wt]
  registry.persist()
  return `adopted ${wt.path} (branch ${wt.branch})`
}

/** Names of the other live sessions whose record names this folder, as their own worktree or one they made: a dead record's claim must not keep a folder at kill. */
export function sessionsNaming(path: string, self: SessionInfo): string[] {
  return [...registry.values()]
    .filter(s => s !== self && occupancy(s) !== 'dead' && [s.worktree, ...(s.adoptedWorktrees ?? [])].some(w => w && real(w.path) === real(path)))
    .map(s => s.tmuxName)
}

/** Names of the other sessions, ended ones included, whose record still names this folder: an adopted entry for a folder since removed and created again does not count. */
async function claimants(path: string, self: SessionInfo): Promise<string[]> {
  const names: string[] = []
  for (const s of registry.values()) {
    if (s === self) continue
    if (s.worktree && real(s.worktree.path) === real(path)) names.push(s.tmuxName) // its own: the session may have switched branches in it, which is its right
    else for (const w of s.adoptedWorktrees ?? []) if (real(w.path) === real(path) && !await staleReason(w)) names.push(s.tmuxName)
  }
  return names
}

/** `reason`: what would keep the worktree at kill, null when a kill would remove it. */
export type WorktreeRow = { session: string; dead: boolean; kind: 'own' | 'made'; path: string; branch: string; reason: string | null }

/**
 * One row per worktree each session holds, with the decision a kill would take. A session's own worktree goes through destroyWorktree
 * (work at risk only); the ones it made go through adoptedKeepReason, as kill does, without kill's wait for a process to exit.
 */
export async function worktreeRows(): Promise<WorktreeRow[]> {
  const rows: WorktreeRow[] = []
  let cwds: Promise<string[] | undefined> | undefined
  const cwdsOnce = () => cwds ??= processCwds()
  for (const s of registry.values()) {
    const dead = occupancy(s) === 'dead'
    if (s.worktree) rows.push({ session: s.tmuxName, dead, kind: 'own', path: s.worktree.path, branch: s.worktree.branch, reason: await workAtRisk(s.worktree.repo, s.worktree.path, s.worktree.branch) })
    for (const w of s.adoptedWorktrees ?? []) rows.push({ session: s.tmuxName, dead, kind: 'made', path: w.path, branch: w.branch, reason: await adoptedKeepReason(w, sessionsNaming(w.path, s), undefined, cwdsOnce) })
  }
  return rows
}

export function formatWorktrees(rows: readonly WorktreeRow[]): string {
  if (rows.length === 0) return 'no session holds a worktree'
  return rows.map(r => `${r.session}${r.dead ? ' (ended)' : ''}  ${r.kind}  ${r.path}  [${r.branch}]  ${r.reason ?? 'safe'}`).join('\n')
}
