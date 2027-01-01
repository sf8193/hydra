import { notKnownDead, type Host } from '../../shared/host-protocol.js'
import { hosts } from './pool.js'

/** Whether the session's tmux may be running: its host does not say it is gone. An unreachable host is not "gone": the one place that rule is written. */
export const hasSession = (session: { tmuxName: string } & Parameters<typeof hosts.of>[0]): boolean => notKnownDead(hosts.of(session).view().liveness(session.tmuxName))

/**
 * Whether the host can say what runs there, so work that waits for it may go on. Not `reading()`: that answers even when the host's tmux did not,
 * and then every session on it is 'unreachable'. Asked of no session in particular: any name will do.
 */
export const hostReadable = (host: Pick<Host, 'view'>): boolean => host.view().liveness('') !== 'unreachable'
