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
 * serialized action. `pinned`: the pane is pinned (id and process) before the text, `ready` runs once pinned with the pane's id (a throw
 * sends nothing), and no key goes to a pane that was replaced or respawned in between. `paste`: bracketed paste of `text` (any length) through a
 * tmux buffer the host names uniquely per call; the caller sends its own Enter. `interrupt`: Escape, not queued behind other actions on the pane.
 */
export type InteractAction =
  | { kind: 'keys'; keys: string[] }
  | { kind: 'literal'; text: string; trailingKey?: string; /**
   * Known gap, to resolve in step 8: `ready` runs the daemon's own tmux (Codex's composer wait) between pin and send, so a remote host
   * cannot do pin+send in one call; the 250 ms settle and the 'Codex key target' error text are Codex quirks in the generic LocalHost.
   * Step 8 expresses readiness as data (prompt prefix, min cursor x, deadline, settle ms).
   */
  pinned?: { ready: (paneId: string) => Promise<void> } }
  | { kind: 'paste'; text: string }
  | { kind: 'interrupt' }
