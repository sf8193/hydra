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
