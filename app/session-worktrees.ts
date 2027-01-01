// The worktrees a session made itself with `git worktree add` (SessionInfo.adoptedWorktrees): taking one on, who else is
// using a folder (and so who takes over a dying session's own worktree), and the `hydra worktrees` list. Removal at kill is in kill.ts, through infra/worktree-manager.ts.
import { occupancy } from '../sessions/session-reachability.js'
import { registry, type SessionInfo, type SessionWorktree } from '../sessions/registry.js'
import { hosts } from '../infra/host/pool.js'
import { claimUsesWorktree, real } from '../infra/worktree-manager.js'
import type { AuditItem, HostName, WorktreeClaim } from '../shared/host-protocol.js'
import { confinedToWorkdir } from '../sessions/tool-surface.js'

const normRemote = (p: string): string => p.replace(/\/+$/, '') || '/'
export const pathResolverFor = (host: HostName): ((p: string) => string) => host === hosts.localName ? real : normRemote

/** adopt_worktree: record the folder against the calling session. git, not the caller, says what the folder is (the host's `adopt`), so a wrong path is refused. */
export async function adoptWorktree(sessionId: string | undefined, path: string): Promise<string> {
  const info = sessionId ? registry.get(sessionId) : undefined
  if (!info) throw new Error('adopt_worktree needs a session of its own')
  const found = await hosts.of(info).worktree({ kind: 'adopt', path })
  if (!found.ok) throw new Error(found.reason)
  const wt = found.worktree
  const resolvePath = pathResolverFor(hosts.nameOf(info))
  if (info.worktree && resolvePath(info.worktree.path) === wt.path) throw new Error(`${wt.path} is this session's own worktree, which hydra already tracks`)
  // A folder another record names (a live session's, or one that ended and may be resumed) is not this session's to take, and one
  // older than this session was not made by it: a mistaken or hostile call must not hand B the folder A uses.
  const users = await sessionsNaming(wt.path, info)
  if (users.length) throw new Error(`${wt.path} is already named by session ${users.join(', ')}`)
  if (wt.birthtimeMs < info.createdAt) throw new Error(`${wt.path} is older than this session, so it did not make it`)
  // The same path again replaces its entry: the branch or the folder may be new.
  info.adoptedWorktrees = [...(info.adoptedWorktrees ?? []).filter(w => resolvePath(w.path) !== wt.path), wt]
  registry.persist()
  return `adopted ${wt.path} (branch ${wt.branch})`
}

/**
 * The other sessions whose record names this folder: as their own worktree, one they made, or the directory they work in (a fork
 * starts where its source ran, so it can sit inside the source's worktree with no claim of its own). The one definition kill, the list
 * and adoption share. An adopted entry for a folder since removed and created again names nothing. `liveOnly`: kill and the list ask
 * only about live sessions (a dead record's claim must not keep a folder); adoption asks about all. A working directory counts only for
 * a live session in every case: it is no claim, and a dead fork's old one must not block a newer folder made at a reused path.
 * Only sessions on `host` count: the same path string on another machine is another folder.
 */
export function sessionsUsing(host: HostName, path: string, self: SessionInfo | undefined, { liveOnly }: { liveOnly?: boolean } = {}): SessionInfo[] {
  const isLocal = host === hosts.localName
  const resolvePath = pathResolverFor(host)
  const isStale = isLocal ? undefined : () => null
  return [...registry.values()].filter(s => {
    if (s === self || hosts.nameOf(s) !== host) return false
    const live = occupancy(s) !== 'dead'
    return (live || !liveOnly) && claimUsesWorktree({
      ownPath: s.worktree?.path,
      cwd: live ? s.sessionMetadata?.cwd : undefined,
      adopted: s.adoptedWorktrees,
    }, path, resolvePath, isStale)
  })
}

/** The names of sessionsUsing's sessions. */
export async function sessionsNaming(path: string, self: SessionInfo, opts: { liveOnly?: boolean } = {}): Promise<string[]> {
  return sessionsUsing(hosts.nameOf(self), path, self, opts).map(s => s.tmuxName)
}

/**
 * What kill does with a session's own worktree that other live sessions use: keep it (`kept`, why, for the thread and the list), and
 * leave it to `heir`, one of them that holds it as its own already or holds no worktree and may hold one (a restricted or write-confined
 * session never runs in a git worktree). The heir's end removes it under this same rule: the last session out removes it. No heir
 * when none of them can hold it. Null when no other live session uses it: kill removes it if no work is at risk.
 */
export function worktreeSuccession(wt: SessionWorktree, self: SessionInfo): { kept: string; heir?: SessionInfo } | null {
  const host = hosts.nameOf(self)
  const users = sessionsUsing(host, wt.path, self, { liveOnly: true })
  if (!users.length) return null
  const resolvePath = pathResolverFor(host)
  const mayHold = (s: SessionInfo) => s.worktree ? resolvePath(s.worktree.path) === resolvePath(wt.path) : !confinedToWorkdir(s)
  return { kept: workingIn(users), heir: users.find(mayHold) }
}

/** Why a folder must stay for the live sessions working in it ("<names> is working in it"), or null when none is. */
export function keptFor(path: string): string | null {
  const users = sessionsUsing(hosts.localName, path, undefined, { liveOnly: true })
  return users.length ? workingIn(users) : null
}

/** Live sessions' worktree claims on `host`, resolved against the owning host's disk (`real`, `staleReason`) during `create`. */
export function worktreeClaimsFor(host: HostName): WorktreeClaim[] {
  const claims: WorktreeClaim[] = []
  for (const s of registry.values()) {
    if (hosts.nameOf(s) !== host || occupancy(s) === 'dead') continue
    if (!s.worktree && !s.sessionMetadata?.cwd && !s.adoptedWorktrees?.length) continue
    claims.push({
      sessionName: s.tmuxName,
      ...(s.worktree ? { ownPath: s.worktree.path } : {}),
      ...(s.sessionMetadata?.cwd ? { cwd: s.sessionMetadata.cwd } : {}),
      ...(s.adoptedWorktrees?.length ? { adopted: s.adoptedWorktrees } : {}),
    })
  }
  return claims
}

const workingIn = (users: readonly SessionInfo[]): string => `${users.map(s => s.tmuxName).join(', ')} ${users.length > 1 ? 'are' : 'is'} working in it`

/** `reason`: what would keep the worktree at kill, null when a kill would remove it. */
export type WorktreeRow = { session: string; dead: boolean; kind: 'own' | 'made'; path: string; branch: string; reason: string | null }

/**
 * One row per worktree each session holds, with the decision a kill would take. A session's own worktree goes through worktreeSuccession
 * and destroyWorktree (work at risk); the ones it made go through adoptedKeepReason, as kill does, without kill's wait for a process to exit.
 */
export async function worktreeRows(): Promise<WorktreeRow[]> {
  const rows: WorktreeRow[] = []
  const byHost = new Map<ReturnType<typeof hosts.of>, { rows: WorktreeRow[]; items: AuditItem[] }>()
  const add = (s: SessionInfo, row: WorktreeRow, item: AuditItem) => {
    const batch = byHost.get(hosts.of(s)) ?? { rows: [], items: [] }
    byHost.set(hosts.of(s), batch)
    batch.rows.push(row); batch.items.push(item)
    rows.push(row)
  }
  for (const s of registry.values()) {
    const dead = occupancy(s) === 'dead'
    if (s.worktree) add(s, { session: s.tmuxName, dead, kind: 'own', path: s.worktree.path, branch: s.worktree.branch, reason: null }, { kind: 'own', repo: s.worktree.repo, path: s.worktree.path, branch: s.worktree.branch, keptBy: worktreeSuccession(s.worktree, s)?.kept ?? null })
    for (const w of s.adoptedWorktrees ?? []) add(s, { session: s.tmuxName, dead, kind: 'made', path: w.path, branch: w.branch, reason: null }, { kind: 'made', worktree: w, usedBy: sessionsUsing(hosts.nameOf(s), w.path, s, { liveOnly: true }).map(u => u.tmuxName) })
  }
  for (const [host, batch] of byHost) {
    const reasons = await host.worktree({ kind: 'audit', items: batch.items })
    batch.rows.forEach((row, i) => { row.reason = reasons[i]! })
  }
  return rows
}

export function formatWorktrees(rows: readonly WorktreeRow[]): string {
  if (rows.length === 0) return 'no session holds a worktree'
  return rows.map(r => `${r.session}${r.dead ? ' (ended)' : ''}  ${r.kind}  ${r.path}  [${r.branch}]  ${r.reason ?? 'safe'}`).join('\n')
}
