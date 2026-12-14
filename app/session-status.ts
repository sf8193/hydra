import type { SessionInfo } from '../sessions/registry.js'
import { transport } from '../sessions/bridge-transport.js'
import { sessionLiveAsync } from '../sessions/session-activity.js'
import { homeRecoverable, homeStatus, type HomeStatus } from '../infra/home-status.js'
import { confirmedStuckState, homeActionable } from './pane-probe.js'
import type { BlockingState } from '../engines/engine-adapter.js'
import { daemonPastOrphanGrace } from '../sessions/occupancy.js'

/** A session's live state as the operator sees it (busy, idle, stuck), and what its Home tab button may do. */
export async function sessionStatus(s: SessionInfo): Promise<{ status: HomeStatus; actionable: boolean; oauthUrl: string | null }> {
  const { live, working } = await sessionLiveAsync(s)
  const stuck = confirmedStuckState(s.tmuxName)
  const status = homeStatus({
    connected: transport.has(s.sessionId),
    live,
    working,
    stuck: stuck?.kind ?? null,
    lastReplyAt: s.lastReplyAt,
    lastUserMessageAt: s.lastUserMessageAt,
  })
  return { status, ...buttonTarget(status, stuck, s.sessionType, daemonPastOrphanGrace()) }
}

function buttonTarget(status: HomeStatus, stuck: BlockingState | null, sessionType: string, daemonWarm: boolean): { actionable: boolean; oauthUrl: string | null } {
  return {
    actionable: status === 'disconnected' ? homeRecoverable(sessionType, stuck, daemonWarm) : !stuck || homeActionable(stuck),
    oauthUrl: status === 'login_required' ? stuck?.oauthUrl ?? null : null,
  }
}

export const __test = process.env.NODE_ENV === 'test' ? { buttonTarget } : undefined
