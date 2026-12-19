/**
 * What a session's host says about the session's execution. 'unreachable' means the host could not answer (a hung
 * tmux, later a mini that is down): it concludes nothing, and is never read as 'dead'.
 */
export type SessionLiveness = 'alive' | 'dead' | 'unreachable'
