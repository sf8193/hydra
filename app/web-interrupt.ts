// The web chat's Interrupt button: ends the turn a session is in, as a `!` message does, and says nothing to it.

import { claudeTurnOutcome } from '../engines/claude-transcript.js'
import { defaultTurnSources } from '../engines/codex-observation.js'
import { DEFAULT_SESSION_CHANNEL } from '../infra/config.js'
import { hosts } from '../infra/host/pool.js'
import { mainSubject, mainTmux } from '../sessions/main.js'
import { sessionLiveAsync } from '../sessions/session-activity.js'
import { liveOccupant } from '../sessions/session-reachability.js'
import { nowMs } from '../shared/clock.js'
import { clearPendingReply, noteReportOwed } from './reply-guard.js'

/** A call that ends the turn of what runs in `thread`; undefined when `session` is no longer it, or it is between turns. */
async function interrupterOf(thread: string, session: string): Promise<(() => Promise<void>) | undefined> {
  if (thread === DEFAULT_SESSION_CHANNEL) {
    if (session !== 'main' || claudeTurnOutcome({ ...mainSubject(), sessionId: 'main' }, 0, defaultTurnSources).live !== 'working') return undefined
    return () => hosts.local.interact({ tmuxName: mainTmux(), exact: true }, { kind: 'interrupt' })
  }
  const s = liveOccupant(thread)
  // Only the engine's own word: a terminal that moved lately may be a turn that just ended. So omp, which has none, is never interrupted.
  if (!s || s.sessionId !== session || s.paused || (await sessionLiveAsync(s)).live !== 'working') return undefined
  return async () => {
    await s.adapter.interrupt(s)
    // Idle alone must not now relay this turn to its spawner. Codex still reports it: an interrupted turn completes, as after `!`.
    if (s.reportOwedSince !== undefined) noteReportOwed(s, nowMs(), 'carried')
  }
}

/** The session in `thread` whose turn an Interrupt would end now; the page shows the button by it. */
export async function workingIn(thread: string): Promise<string | undefined> {
  const session = thread === DEFAULT_SESSION_CHANNEL ? 'main' : liveOccupant(thread)?.sessionId
  return session && await interrupterOf(thread, session) ? session : undefined
}

/** A string says why it may not have been interrupted. A press that comes too late does nothing. */
export async function interruptTurn(thread: string, session: string): Promise<string | undefined> {
  try {
    const interrupt = await interrupterOf(thread, session)
    if (!interrupt) return undefined
    await interrupt()
    // The operator ended this turn, so no answer is owed for their message in this chat. Other chats' still are.
    // A message queued behind it in this chat loses its guard too: there is one a chat.
    clearPendingReply(session, thread)
  } catch (err) {
    process.stderr.write(`daemon: web: could not interrupt ${session}: ${err instanceof Error ? err.message : err}\n`)
    return 'it could not be interrupted'
  }
}
