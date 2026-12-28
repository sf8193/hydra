// What the report guard (app/reply-guard.ts) does about a session that owes its parent a report: decided here, carried out there.

import type { SessionInfo } from '../sessions/registry.js'

/** The silent wait before a guard acts on a turn it cannot tell is over: the chat guard's and this one's. */
export const ESCALATION_GRACE_MS = 2 * 60_000
// A report due while the parent has no live record (a handoff between its kill and its successor's start) waits
// this long for one, then is dropped with a line in the session's thread.
export const PARENT_GONE_HOLD_MS = 5 * 60_000
// A turn that ends unreported while work it started still runs is held this long, then the parent is told once (the report stays
// owed): work that never ends (a hung watch, a stuck subagent) must not leave the parent hearing nothing.
export const BACKGROUND_HOLD_MS = 20 * 60_000

/**
 * When the waits a session set since an ask ended (the `waits:ended` event), as both guards keep it: undefined while none has. The answer is asked
 * from then on (afterWaits in app/reply-guard.ts), since what came before was said before it went on.
 */
export type WaitsEnded = {
  waitEndedAt?: number      // the latest that ended, delivered or cancelled
  wokenAt?: number          // the latest that was delivered: the turn it starts is the one that answers
}

/** A report a session owes, and what the guard has seen and said of it since. */
export type ReportOwed = WaitsEnded & {
  sessionId: string
  owedSince: number         // the record's reportOwedSince: the ask the report answers
  activitySeenAfterDelivery: boolean
  // Armed by an ask this daemon saw. A carried or boot-re-armed debt never reads idle as a turn end: a resumed session's
  // status may still be its predecessor's.
  idleTrusted: boolean
  activeAt?: number         // the latest activity known to come after the ask (its own time)
  idleSince?: number        // first look that found the session idle after that activity: idle must hold to a later look
  heldSince?: number        // first look that found work it started still running: how long background work has held the turn
  holdNoticeSent?: true     // the parent was told of this hold (BACKGROUND_HOLD_MS); cleared when the hold ends
  silentSince?: number      // first silence with the turn not known to be over: starts the grace wait
  parentGoneSince?: number  // first due relay that found no live parent
  waitNoticeSent?: true     // the parent was told what holds the session up (a dialog, or a hang); the relay at turn end is still owed
}

/** What to tell the parent at turn end: the session's last message, or that it left none. */
export type Relay = { kind: 'last message'; text: string } | { kind: 'no text' }

/**
 * The turn as the report guard reads it. `background`: work the session started still runs (a background shell: CI, a reviewer).
 * `hung`: nothing says it works, sits at its prompt, waits on a dialog or on its own work. `stillMs`: how long its screen has not
 * changed, or null when unknown.
 */
export type ReportTurn = { over: boolean; text: string | null; waitingOn: string | null; background: boolean; hung: boolean; stillMs: number | null }

/**
 * What the report guard does now: wait (starting a clock or not), tell the parent what the session waits on or that it has gone
 * still mid-turn (the report stays owed), relay at turn end, or drop a relay whose parent stayed gone. Decides only;
 * handleReportSilence acts.
 */
export type ReportStep =
  | { act: 'wait'; start?: 'silence' | 'parent gone' }
  | { act: 'tell waiting'; waitingOn: string; to: SessionInfo }
  | { act: 'tell still'; stillMs: number | null; to?: SessionInfo }
  | { act: 'tell held'; relay: Relay; heldMs: number; to?: SessionInfo }
  | { act: 'relay'; relay: Relay; to: SessionInfo }
  | { act: 'drop' }

export function decideReport(r: Readonly<ReportOwed>, turn: ReportTurn, parent: SessionInfo | undefined, now: number, onlyConfirmed: boolean): ReportStep {
  const certain = turn.over || !!turn.waitingOn
  if (onlyConfirmed && !certain) return { act: 'wait' }
  // Without certainty, the chat guard's grace: a silent pane may be a long tool call.
  if (!certain) {
    if (r.silentSince === undefined) return { act: 'wait', start: 'silence' }
    if (now - r.silentSince < ESCALATION_GRACE_MS) return { act: 'wait' }
    // Past the grace, no message and hung: told once, as a dialog is; with no live parent, only its thread is told.
    if (!turn.text && turn.hung) return r.waitNoticeSent ? { act: 'wait' } : { act: 'tell still', stillMs: turn.stillMs, ...(parent && { to: parent }) }
  }
  if (turn.waitingOn) return r.waitNoticeSent || !parent ? { act: 'wait' } : { act: 'tell waiting', waitingOn: turn.waitingOn, to: parent }
  // A model reads the relay as the session's word, so it needs a finished message or a known turn end: never a pane capture.
  const relay: Relay | undefined = turn.text ? { kind: 'last message', text: turn.text } : turn.over ? { kind: 'no text' } : undefined
  // Work it started still runs: a turn that ends waiting on it (CI, a reviewer) is not its last word. Held until the work ends,
  // then decided as usual; held past BACKGROUND_HOLD_MS, the parent is told once, and the report stays owed. Background work is
  // between turns, so the turn has ended: with no message, it left none.
  if (turn.background) {
    const heldMs = now - (r.heldSince ?? now)
    if (r.holdNoticeSent || heldMs < BACKGROUND_HOLD_MS) return { act: 'wait' }
    return { act: 'tell held', relay: relay ?? { kind: 'no text' }, heldMs, ...(parent && { to: parent }) }
  }
  if (!relay) return { act: 'wait' }
  if (parent) return { act: 'relay', relay, to: parent }
  if (r.parentGoneSince === undefined) return { act: 'wait', start: 'parent gone' }
  return now - r.parentGoneSince < PARENT_GONE_HOLD_MS ? { act: 'wait' } : { act: 'drop' }
}
