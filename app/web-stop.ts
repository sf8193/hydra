// The web chat's Interrupt button: ends the turn a session is in, as a `!` message does, and says nothing to it.

import { claudeTurnOutcome } from '../engines/claude-transcript.js'
import { defaultTurnSources } from '../engines/codex-observation.js'
import { DEFAULT_SESSION_CHANNEL } from '../infra/config.js'
import { hosts } from '../infra/host/pool.js'
import { mainSubject, mainTmux } from '../sessions/main.js'
import type { SessionInfo } from '../sessions/registry.js'
import { sessionLiveAsync } from '../sessions/session-activity.js'
import { liveOccupant } from '../sessions/session-reachability.js'
import { clearPendingReply } from './reply-guard.js'

/** The turn's end of what runs in `thread`; undefined when `session` is no longer it, or it is between turns. */
async function atWork(thread: string, session: string): Promise<(() => Promise<void>) | undefined> {
  if (thread === DEFAULT_SESSION_CHANNEL) {
    if (session !== 'main' || claudeTurnOutcome({ ...mainSubject(), sessionId: 'main' }, 0, defaultTurnSources).live !== 'working') return undefined
    return () => hosts.local.interact({ tmuxName: mainTmux(), exact: true }, { kind: 'interrupt' })
  }
  const s: SessionInfo | undefined = liveOccupant(thread)
  if (!s || s.sessionId !== session || s.paused) return undefined
  const { live, working } = await sessionLiveAsync(s)
  // A turn gone quiet is still one to stop; only an engine that can't say is judged by its terminal's movement.
  return live === 'working' || (live === null && working) ? () => s.adapter.interrupt(s) : undefined
}

/** A string says why it may not have stopped. A press that comes too late does nothing. */
export async function stopTurn(thread: string, session: string): Promise<string | undefined> {
  try {
    const stop = await atWork(thread, session)
    if (!stop) return undefined
    await stop()
    // The operator ended this turn, so no answer is owed for their message in this chat. Other chats' still are.
    clearPendingReply(session, thread)
  } catch (err) {
    process.stderr.write(`daemon: web: could not interrupt ${session}: ${err instanceof Error ? err.message : err}\n`)
    return 'it could not be interrupted'
  }
}
