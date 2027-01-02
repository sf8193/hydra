// A pane a failed revive started and could not confirm stopped: it may still run the conversation the revive was continuing.
// The revive keeps its name on the record it restores (`unstoppedPane`); the next revive of that record stops it before anything
// starts and refuses while it runs, and a kill of the record stops it too. Every message about it ends with what to do.
import { hosts } from '../infra/host/pool.js'
import { killSessionCommand } from '../infra/tmux.js'
import { registry } from '../sessions/registry.js'
import { nameHeldByAnother } from '../sessions/occupancy.js'
import type { SessionInfo } from '../sessions/registry.js'
import type { StopOutcome } from '../shared/host-protocol.js'

type Pane = NonNullable<SessionInfo['unstoppedPane']>

/** The next step while such a pane may still run: stop it by hand, then resume. */
export const killThenResume = (pane: Pane): string =>
  `Run \`${killSessionCommand(pane.tmuxName)}\`${hosts.nameOf(pane) === hosts.localName ? '' : ` on ${hosts.nameOf(pane)}`}, then \`resume\` in its thread.`

/** Keep the pane a failed revive of `dead` left running on its record, if the revive put that record back (another session may hold the thread). */
export function keepUnstoppedPane(dead: SessionInfo | undefined, pane: Pane): void {
  const restored = registry.get(dead?.sessionId ?? '')
  if (restored) { restored.unstoppedPane = pane; registry.persist() }
}

/**
 * Stop the pane an earlier revive of `rec` left running. Undefined when there is none, or it is gone now (the record forgets it); else why it
 * could not be stopped. A pane whose name a record not given up on now holds is gone: tmux gave its name to that session, which is not stopped.
 */
async function stopUnstoppedPane(rec: SessionInfo): Promise<string | undefined> {
  const pane = rec.unstoppedPane
  if (!pane) return undefined
  // The record, given up on, under the pane's name and host: occupancy's own rule says whether a successor holds that name.
  const renamed = nameHeldByAnother({ ...rec, ...pane }, [...registry.values()].filter(s => hosts.nameOf(s) === hosts.nameOf(pane)))
  let outcome: StopOutcome | string
  try { outcome = renamed ? 'stopped' : await hosts.of(pane).stop(pane.tmuxName) } catch (err) { outcome = err instanceof Error ? err.message : String(err) }
  if (outcome !== 'stopped') return outcome === 'unreachable' ? 'tmux is not responding' : outcome === 'still running' ? 'it is still running' : outcome
  delete rec.unstoppedPane
  registry.persist()
  process.stderr.write(`daemon: ${rec.tmuxName}: stopped ${pane.tmuxName}, which an earlier resume left running\n`)
  return undefined
}

const couldNotStop = (pane: Pane, why: string): string => `the session ${pane.tmuxName}, which an earlier resume started, could not be stopped: ${why}.`

/** Asked by every revive before anything starts, and before its back-off so the refusal always says what to do: undefined to go on (no such pane, or it is stopped now), else the refusal, with the next step. */
export async function unstoppedPaneRefusal(dead: SessionInfo | undefined): Promise<string | undefined> {
  const pane = dead?.unstoppedPane
  const why = pane && await stopUnstoppedPane(dead)
  return why ? `${couldNotStop(pane, why)} Nothing new was started beside it. ${killThenResume(pane)}` : undefined
}

/** Asked by a kill of `info`, which goes through either way: undefined when no such pane runs now, else the warning for its thread. */
export async function unstoppedPaneAtKill(info: SessionInfo): Promise<string | undefined> {
  const pane = info.unstoppedPane
  const why = pane && await stopUnstoppedPane(info)
  return why ? `⚠️ ${couldNotStop(pane, why).replace(/^t/, 'T')} It may still be running the same conversation. ${killThenResume(pane)}` : undefined
}
