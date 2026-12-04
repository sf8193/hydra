import type { BlockingState } from '../engines/engine-adapter.js'
import { confirmedStuckState, sessionVerdict } from './pane-probe.js'

/**
 * What the pane probe has confirmed a session is stuck on, while that reading is current (sessionVerdict's age limit):
 * a probe loop that stopped claims nothing. What occupancy and delivery ask (`paneProbe.stuckState`, wired in daemon.ts).
 */
export function currentStuckState(tmuxName: string, now?: number): BlockingState | null {
  return sessionVerdict(tmuxName, 0, now).verdict?.verdict === 'stuck' ? confirmedStuckState(tmuxName) : null
}
