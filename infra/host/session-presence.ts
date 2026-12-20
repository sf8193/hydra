import { notKnownDead } from '../../shared/host-protocol.js'
import { hosts } from './pool.js'

/** Whether the session's tmux may be running: its host does not say it is gone. An unreachable host is not "gone": the one place that rule is written. */
export const hasSession = (session: { tmuxName: string } & Parameters<typeof hosts.of>[0]): boolean => notKnownDead(hosts.of(session).view().liveness(session.tmuxName))
