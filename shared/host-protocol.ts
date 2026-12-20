// these three types move into shared/ when the SSH-host slice defines the wire form.
import type { ReattachResult, LinkedWorktree } from '../infra/worktree-manager.js'
import type { AdoptedWorktree } from '../sessions/registry.js'

/**
 * What a session's host says about the session's execution. 'unreachable' means the host could not answer (a hung
 * tmux): it concludes nothing, and is never read as 'dead'.
 */
export type SessionLiveness = 'alive' | 'dead' | 'unreachable'

/** A session is gone only when its host says dead. 'unreachable' is not dead: callers act on dead for good (mark dead, recover over), while this at worst waits for the next look. */
export const notKnownDead = (l: SessionLiveness): boolean => l !== 'dead'

/** What a host says about its sessions. Liveness comes from the host's own tmux, never from a guess. */
export interface HostView {
  liveness(tmuxName: string): SessionLiveness
}

/** A pane: a session's tmux name, and a window of it when the engine keeps its chat in one (Codex's `hydra-chat`). */
export type PaneTarget = { tmuxName: string; window?: string }

/** `lines`: that many lines of scrollback above the visible screen. `ansi`: keep colors. `joinWrapped`: rejoin wrapped lines. */
export type ScreenOpts = { lines?: number; ansi?: boolean; joinWrapped?: boolean }

/**
 * A write into a pane. `keys`: tmux key names, as named. `literal`: typed text, then `trailingKey` (default Enter) in the same
 * serialized action. `pinned`: the pane is pinned (id and process) before the text, `ready` runs once pinned with the pane's id and may wait on the pane (a throw
 * sends nothing), and no key goes to a pane that was replaced or respawned in between. `paste`: bracketed paste of `text` (any length) through a
 * tmux buffer the host names uniquely per call; the caller sends its own Enter. `interrupt`: Escape, not queued behind other actions on the pane, but it waits for an unpinned `literal` already typing so it never lands between the text and its key.
 */
export type InteractAction =
  | { kind: 'keys'; keys: string[] }
  | { kind: 'literal'; text: string; trailingKey?: string; pinned?: { ready: (paneId: string) => Promise<void> } }
  | { kind: 'paste'; text: string }
  | { kind: 'interrupt' }

/** The hosts there are. One value until a second machine exists: a name no host answers to cannot be written. */
export type HostName = 'local'

/** A session to create: its tmux name and the shell command its first process runs. */
export type StartSpec = { tmuxName: string; command: string }

/** `stop`'s answer: gone, or why the host cannot say it is: tmux did not answer in time, or the session is still there after the kill failed. */
export type StopOutcome = 'stopped' | 'unreachable' | 'still running'

/**
 * One row of an `audit`: a worktree to judge, with what the daemon's own records already decided. `own`: a session's own worktree;
 * `keptBy` is its succession verdict (other live sessions work in it), and only when null does the host check for work at risk.
 * `made`: one the session made itself; `usedBy` names the other live sessions whose records claim the folder, and the host adds
 * what only it can see (a lock, a process inside it, work at risk).
 */
export type AuditItem =
  | { kind: 'own'; repo: string; path: string; branch: string; keptBy: string | null }
  | { kind: 'made'; worktree: AdoptedWorktree; usedBy: readonly string[] }

/**
 * A question about a git worktree on the host's disk. One kind per question; `WorktreeAnswer` types each answer.
 * `reattach`: put a pruned folder back on its existing branch. `adopt`: what git says the folder is. `unpushed`: commits on the
 * branch no remote has; its own kind because boot recovery asks it alone, for one branch.
 * `audit`: why each item would be kept at kill, or null; the host reads its process list once for the whole call.
 */
export type WorktreeOp =
  | { kind: 'reattach'; repo: string; path: string; branch: string }
  | { kind: 'adopt'; path: string }
  | { kind: 'unpushed'; repo: string; branch: string }
  | { kind: 'audit'; items: readonly AuditItem[] }

/**
 * `reattach`: 'failed' is also the answer when the repo cannot be read (a volume not mounted, git timing out), so a caller
 * refuses the revive as unavailable, never 'branch-gone'. 'present': the folder is already there, so the host owns the question
 * and a caller never reads the folder from its own disk. A host that cannot answer in time must answer 'failed' too (no host does yet, local git calls aside). `unpushed`: -1 is "could not tell" (a git error with the branch
 * present), never a count. `audit`: one entry per item, in order.
 */
export type WorktreeAnswer = {
  reattach: ReattachResult
  adopt: LinkedWorktree
  unpushed: number
  audit: (string | null)[]
}
