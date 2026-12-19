/**
 * What a session's host says about the session's execution. 'unreachable' means the host could not answer (a hung
 * tmux): it concludes nothing, and is never read as 'dead'.
 */
export type SessionLiveness = 'alive' | 'dead' | 'unreachable'

/** The one meaning of the old `tmuxHasSession`: a session is gone only when its host says dead. 'unreachable' is not dead: callers act on dead for good (mark dead, recover over), while this at worst waits for the next look. */
export const notKnownDead = (l: SessionLiveness): boolean => l !== 'dead'

/** What a host says about its sessions. Liveness comes from the host's own tmux, never from a guess. */
export interface HostView {
  liveness(tmuxName: string): SessionLiveness
}
