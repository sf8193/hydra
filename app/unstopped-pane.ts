// A pane a failed revive started and could not confirm stopped: it may still run the thread's conversation. The revive keeps its name
// on the thread's record (`unstoppedPane`), which outlives any session's; the next revive in the thread stops it before anything starts
// and refuses while it runs, and a kill in the thread stops it too. Every message about it ends with what to do.
import { hosts } from '../infra/host/pool.js'
import { killSessionCommand } from '../infra/tmux.js'
import { registry, threadRegistry } from '../sessions/registry.js'
import { nameHeldLive } from '../sessions/occupancy.js'
import type { SessionInfo, ThreadMetadata } from '../sessions/registry.js'
import type { StopResult } from '../engines/engine-adapter.js'

type Pane = NonNullable<ThreadMetadata['unstoppedPane']>

/** The next step while such a pane may still run: stop it by hand, then resume. */
export const killThenResume = (pane: Pane): string =>
  `Run \`${killSessionCommand(pane.tmuxName)}\`${hosts.nameOf(pane) === hosts.localName ? '' : ` on ${hosts.nameOf(pane)}`}, then \`resume\` in its thread.`

/** Keep the pane a failed revive in `thread` left running on the thread's record; a thread hydra had no record of gets one, so the pane is not forgotten. */
export function keepUnstoppedPane(thread: ThreadMetadata, pane: Pane): void {
  const held = threadRegistry.get(thread.threadId) ?? thread
  held.unstoppedPane = pane
  if (!threadRegistry.has(thread.threadId)) threadRegistry.set(thread.threadId, held)
  threadRegistry.persist()
}

/**
 * Stop the pane an earlier revive in `thread` left running (`already`: a stop of it just made, whose answer is used instead; `killing`: the
 * session being killed, which holds no name for this). Undefined when
 * there is none, or it is gone now (the thread forgets it); else why it could not be stopped. A pane whose name a record not given up on now
 * holds is gone: tmux gave its name to that session, which is not stopped (occupancy's rule).
 */
async function stopUnstoppedPane(thread: ThreadMetadata, already?: StopResult, killing?: string): Promise<string | undefined> {
  const pane = thread.unstoppedPane
  if (!pane) return undefined
  const renamed = nameHeldLive(pane.tmuxName, [...registry.values()].filter(s => hosts.nameOf(s) === hosts.nameOf(pane)), killing)
  let why: string | undefined
  try {
    const outcome = renamed ? 'stopped' : already ? (already.status === 'stopped' ? 'stopped' : already.reason) : await hosts.of(pane).stop(pane.tmuxName)
    if (outcome !== 'stopped') why = outcome === 'unreachable' ? 'tmux is not responding' : outcome === 'still running' ? 'it is still running' : outcome
  } catch (err) { why = err instanceof Error ? err.message : String(err) }
  if (why) return why
  delete thread.unstoppedPane
  threadRegistry.persist()
  process.stderr.write(`daemon: thread ${thread.threadId}: stopped ${pane.tmuxName}, which an earlier resume left running\n`)
  return undefined
}

const couldNotStop = (pane: Pane, why: string): string => `the session ${pane.tmuxName}, which an earlier resume started, could not be stopped: ${why}.`

/**
 * Asked by every revive before anything starts: undefined to go on (no such pane, or it is stopped now), else the refusal, with the next
 * step. A delivery or a specialist's fill checks its back-off first, so while one holds, its message (the failure it keeps) carries the
 * same step and nothing is stopped; a `resume` by hand skips the back-off and tries the stop at once.
 */
export async function unstoppedPaneRefusal(thread: ThreadMetadata): Promise<{ pane: Pane; reason: string } | undefined> {
  const held = threadRegistry.get(thread.threadId) ?? thread
  const pane = held.unstoppedPane
  const why = pane && await stopUnstoppedPane(held)
  return why ? { pane, reason: `${couldNotStop(pane, why)} Nothing new was started beside it. ${killThenResume(pane)}` } : undefined
}

/** Asked by a kill of `info`, which goes through either way (`stopped`: its own pane's stop, reused when the pane has its name and host): undefined when no such pane runs now, else the warning for its thread. */
export async function unstoppedPaneAtKill(info: SessionInfo, stopped: StopResult | undefined): Promise<string | undefined> {
  const thread = threadRegistry.get(info.threadId)
  const pane = thread?.unstoppedPane
  const own = pane && pane.tmuxName === info.tmuxName && hosts.nameOf(pane) === hosts.nameOf(info) ? stopped : undefined
  const why = pane && await stopUnstoppedPane(thread, own, info.sessionId)
  return why ? `⚠️ ${couldNotStop(pane, why).replace(/^t/, 'T')} It may still be running the same conversation. ${killThenResume(pane)}` : undefined
}
