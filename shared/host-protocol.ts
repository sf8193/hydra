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

/** A session to create: its tmux name, the shell command its first process runs, and the name of that first window when it has one (`-n`). */
export type StartSpec = { tmuxName: string; command: string; firstWindow?: string }

/** `stop`'s answer: gone, or why the host cannot say it is: tmux did not answer in time, or the session is still there after the kill failed. */
export type StopOutcome = 'stopped' | 'unreachable' | 'still running'
