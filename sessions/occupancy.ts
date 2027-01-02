/**
 * Who is home in a session record, and what that lets a message do. Derived on every read and never stored.
 *
 * A live process is not the same thing as a connected session. The pane can
 * outlive the channel back to the daemon, and when it does the session keeps
 * running with nobody able to talk to it. The remedies are opposites: a
 * connected session must be left alone, and an orphaned one must be torn down
 * before it can be resumed — never revived over, or two sessions race.
 *
 * A session that has not connected yet because a dialog on its screen holds it
 * (the trust dialog on a first start, a login screen) is neither: it is stuck,
 * waiting on a person. Answered, it connects on its own; torn down, it loses its
 * start. The clock cannot tell it from an orphan, so its screen is asked
 * (`paneProbe`). A bridge that connected and dropped does not come back when a
 * dialog is answered, so that session stays orphaned, dialog or not.
 *
 * `deadAt` is history (when it was given up on), not a veto: a record stamped
 * dead whose execution is still running is orphaned.
 *
 * This file takes `connected` as a fact and imports no transport, so the transport itself can ask it
 * (`deliverable`). `occupancy` (session-reachability.ts) is the same question asked of the live registry and transport.
 */
import { registry } from './registry.js'
import { tmuxGraceFrom } from '../infra/tmux.js'
import { hosts } from '../infra/host/pool.js'
import type { HostName, SessionLiveness } from '../shared/host-protocol.js'
import { awakeSince } from '../shared/resume.js'
import { STUCK_PREFIX } from '../shared/exit-codes.js'
import type { BlockingKind, BlockingState } from '../engines/engine-adapter.js'
import { nowMs } from '../shared/clock.js'

/** The one grace window: how long a running session may go without a bridge before it counts as orphaned. */
export const ORPHAN_GRACE_MS = 90_000

/**
 * What the pane probe has confirmed on a session's screen, while that reading is current: the dialog or prompt it is
 * stuck on, or null. Null until the daemon wires the probe in (daemon.ts), so a process without a probe judges by the
 * clock alone.
 */
export const paneProbe: { stuckState: (tmuxName: string) => BlockingState | null } = { stuckState: () => null }

let daemonStartedAtOverride: number | undefined

export function _setDaemonStartedAtForTesting(at: number | undefined): void { daemonStartedAtOverride = at }

function daemonStartedAt(): number {
  return daemonStartedAtOverride ?? nowMs() - process.uptime() * 1000
}

/**
 * A daemon restart restarts the clock: an older session's bridge gets the full window to reconnect. Only awake time
 * counts: a session spawned just before the machine slept gets its whole window after it wakes. A tmux that timed out twice in a row
 * restarts it: a session with no bridge gets its window from the first answer after that hang. One timeout does not, or a blip
 * would hide a real orphan.
 */
export function bridgeWaitMs(createdAt: number, now = nowMs()): number {
  return awakeSince(Math.max(createdAt, daemonStartedAt(), tmuxGraceFrom()), now)
}

export type Occupancy =
  /** No record. */
  | 'none'
  /** Running, no bridge yet, inside the grace window. Booting: leave it be. */
  | 'starting'
  /** Bridge connected. Messages get through, and a bridge is a child of the session, so it is running. */
  | 'connected'
  /**
   * Running, not connected since it started, and a dialog or prompt on its screen holds it. Waiting on a person:
   * answered, it connects on its own. Never torn down for being late. (A connected session on a dialog is still
   * `connected`: its bridge is home, and `senderRefusal` asks `paneProbe` itself.)
   */
  | 'stuck'
  /** Running, no bridge past the grace window (or after it was given up on), and no stuck start. Recoverable only after teardown. */
  | 'orphaned'
  /** Not running, or replaced: a successor holds its name (see nameHeldByAnother). Nothing of its own to tear down. */
  | 'dead'
  /**
   * Not connected, and the host cannot say whether it runs (a tmux that does not answer): nothing is concluded about the
   * session. Not orphaned and not dead: the idle reaper, recovery and the orphan alert leave it alone, and its name and worktree stay held. A phase-budget or done-ephemeral kill still runs.
   */
  | 'unreachable'

/** What the transport knows of a session's bridge: connected now, and when it last dropped (a drop restarts the grace window). */
export type BridgeState = { connected: boolean; droppedAt?: number }

export type OccupancySubject = {
  sessionId: string
  tmuxName: string
  host?: HostName
  createdAt: number
  deadAt?: number
  adapter?: { liveness(info: never): SessionLiveness }
}

export function classifyOccupancy(input: {
  liveness: SessionLiveness
  connected: boolean
  waitMs: number
  givenUp?: boolean
  /** Not connected since it started, and a dialog or prompt on its screen (the pane probe confirmed it). */
  heldAtStart?: boolean
}): Exclude<Occupancy, 'none'> {
  if (input.connected) return 'connected'
  if (input.liveness === 'unreachable') return 'unreachable'
  if (input.liveness === 'dead') return 'dead'
  if (input.heldAtStart && !input.givenUp) return 'stuck'
  return input.givenUp || input.waitMs > ORPHAN_GRACE_MS ? 'orphaned' : 'starting'
}

/**
 * The occupancy of a record, given its bridge and its screen. A bridge that dropped seconds ago (it retries after a few) is as much "starting" as a
 * new session: the grace window runs from the later of the record's start, the daemon's start and the last drop. The execution is the adapter's call (Claude: tmux; Codex: the
 * app-server socket, since its tmux is a replaceable anchor). A connected bridge answers first, with no fork.
 */
export function occupancyOf(
  info: OccupancySubject | undefined,
  bridge: BridgeState,
  now = nowMs(),
  records: Iterable<OccupancySubject> = registry.values(),
): Occupancy {
  if (!info) return 'none'
  if (bridge.connected) return 'connected'
  if (nameHeldByAnother(info, records)) return 'dead'
  const liveness = info.adapter ? info.adapter.liveness(info as never) : hosts.of(info).view().liveness(info.tmuxName)
  return classifyOccupancy({
    liveness,
    connected: false,
    waitMs: bridgeWaitMs(Math.max(info.createdAt, bridge.droppedAt ?? 0), now),
    givenUp: !!info.deadAt,
    // A drop is known for this daemon's run only: after a restart, a session that had connected reads as never having done so.
    heldAtStart: liveness === 'alive' && bridge.droppedAt === undefined && !!paneProbe.stuckState(info.tmuxName),
  })
}

// One name runs one session. A record given up on, whose name a record not given up on now
// holds, is that successor's predecessor: the execution under the name is not its own.
export function nameHeldByAnother(info: OccupancySubject, records: Iterable<OccupancySubject> = registry.values()): boolean {
  return !!info.deadAt && nameHeldLive(info.tmuxName, records, info.sessionId)
}

/** Whether a record not given up on (other than `except`) holds `name`: what runs under that name is that record's. */
export function nameHeldLive(name: string, records: Iterable<Pick<OccupancySubject, 'sessionId' | 'tmuxName' | 'deadAt'>> = registry.values(), except?: string): boolean {
  for (const s of records) if (s.sessionId !== except && s.tmuxName === name && !s.deadAt) return true
  return false
}

/** Someone may be home (booting, connected, stuck, orphaned, or on a host that cannot say): a new session here would race it. */
export function occupied(o: Occupancy): o is 'starting' | 'connected' | 'stuck' | 'orphaned' | 'unreachable' {
  return o === 'starting' || o === 'connected' || o === 'stuck' || o === 'orphaned' || o === 'unreachable'
}

export function daemonPastOrphanGrace(uptimeMs = awakeSince(daemonStartedAt())): boolean {
  return uptimeMs > ORPHAN_GRACE_MS
}

/** A recovery command refuses a session that is fine, still booting, waiting on a dialog (tearing it down would race its own startup), or on a host that cannot say (nothing is known to tear down). */
export function blocksRecovery(o: Occupancy): boolean {
  return o === 'connected' || o === 'starting' || o === 'stuck' || o === 'unreachable'
}

/**
 * Can this session take a message now? The one answer, asked by the transport before any engine's `deliver` and by `deliver`'s
 * own exits. A booting, stuck or unreachable session takes it: its bridge flushes the queue on connect (an unreachable host is a wait, and a booting
 * session during a tmux hold reads unreachable, so its messages must queue as they did before). An orphaned or dead one does not: nothing will
 * ever read the queue, so the sender is told (`why`) instead. An engine reports whether it is alive; it never decides this.
 */
export type Deliverability =
  | { ok: true }
  | { ok: false; why: 'orphaned' | 'dead' | 'none'; reason: string }

export function deliverable(o: Occupancy): Deliverability {
  switch (o) {
    case 'connected':
    case 'starting':
    case 'stuck':
    case 'unreachable': return { ok: true }
    case 'orphaned': return { ok: false, why: 'orphaned', reason: 'orphaned (running, bridge not connected) — resume it in its thread; kill it only if that fails' }
    case 'dead': return { ok: false, why: 'dead', reason: 'gone — revive it (deliver --revive, or resume in its thread)' }
    case 'none': return { ok: false, why: 'none', reason: 'gone — revive it (deliver --revive, or resume in its thread)' }
    default: { const _: never = o; return _ }
  }
}

/**
 * What a sender (`hydra deliver`, `send_to_thread`) is told before anything is sent, or undefined when it may send: a
 * session that cannot take a message (`deliverable`) is exit 3 (gone) or 4 (orphaned). A stuck one could (the queue holds
 * it), and a connected one held by a dialog could take bytes on its bridge, but the sender is told it waits on a person,
 * not a timer: exit 5, `stuck:`, and never "kill it".
 */
export function senderRefusal(info: { tmuxName: string }, o: Occupancy): { exit: 3 | 4 | 5; reason: string; cause?: string } | undefined {
  const can = deliverable(o)
  if (!can.ok) return { exit: can.why === 'orphaned' ? 4 : 3, reason: `${info.tmuxName} is ${can.reason}` }
  if (o !== 'stuck' && o !== 'connected') return undefined
  const stuck = paneProbe.stuckState(info.tmuxName)
  if (o === 'connected' && !stuck) return undefined
  const kind = stuck?.kind ?? 'unknown_dialog'
  const starting = o === 'stuck'
  const cause = `it is waiting on ${WAITING_ON[kind]}`
  return {
    exit: 5,
    reason: `${STUCK_PREFIX} ${kind} — ${info.tmuxName} is ${starting ? 'starting, but ' : ''}waiting on ${WAITING_ON[kind]}: answer it in its pane or as its thread says${starting ? '; it connects on its own' : ''}; do not kill it`,
    cause,
  }
}

/** What a stuck session waits on, in words. */
const WAITING_ON: Record<BlockingKind, string> = {
  unknown_dialog: 'a dialog',
  login_required: 'a login screen',
  plan_mode: 'plan approval',
  resume_prompt: 'a resume prompt',
  usage_limit: 'the usage-limit dialog',
}
