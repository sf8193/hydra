// The exit codes hydra's own tools speak, and the one word each means. docs/reference.md "Exit codes and result words" is the
// reader's table; this file is where the code reads it.
//
// The word is the schedule `Result` vocabulary (shared/jobs.ts): `deferred` is "try again later, nothing is wrong".

import type { Result } from './jobs.js'

/**
 * deferred for the scripts an operator writes: a guard's verdict and a schedule `check`'s result. `jobs run` exits with it too, `hydra progress`
 * when the daemon did not answer (the progress may or may not have been applied; it is last-write-wins, so the script's next write retries), and `hydra deliver`
 * to a Slack conversation when its post is not confirmed (sent with no clear answer from Slack): a retry with the same key finds it or posts once.
 */
export const EX_TEMPFAIL = 75

/** What `hydra deliver` reports, as a word. */
export type DeliverWord = Extract<Result, 'done' | 'failed' | 'deferred'>

/**
 * `hydra deliver`'s exit codes (0-8, and 75 for a post into a Slack conversation that is not confirmed), each with the word it means. 2 is a
 * duplicate key: the message already landed (for a conversation, found in its thread). 5, 7 and 75 are deferred. 75 is an unknown outcome
 * like 6, but deferred, unlike 6 (failed): the key is in the thread, so a retry with it finds the post or posts once.
 */
export const DELIVER_WORD = {
  0: 'done',
  1: 'failed',
  2: 'done',
  3: 'failed',
  4: 'failed',
  5: 'deferred',
  6: 'failed',
  7: 'deferred',
  8: 'failed',
  [EX_TEMPFAIL]: 'deferred',
} as const satisfies Record<number, DeliverWord>

/** How a deliver refusal says its session is stuck on a dialog: exit 5, but it does not clear by waiting, so it is `failed`. */
export const STUCK_PREFIX = 'stuck:'

/** The word for a deliver exit code. Any other code is `failed`. `error` is the refusal's text (only a stuck session's changes the word). */
export function deliverWord(exit: number, error?: string): DeliverWord {
  if (exit === 5 && error?.startsWith(STUCK_PREFIX)) return 'failed'
  return (DELIVER_WORD as Record<number, DeliverWord>)[exit] ?? 'failed'
}

export type DeliverExit = 3 | 4 | 5 | 6 | 7 | 8
export type DeliverFailureFlags = { permanent?: true; wait?: true; malformed?: true; uncertain?: true }

/**
 * Tagged failure union for `DeliverOutcome` (matching `ReviveFailure` in `app/revive-thread.ts`).
 * Exit codes, result words, and CLI wire flags are derived solely by the helpers below.
 * - `permanent`: message exceeds `DELIVER_MAX_MESSAGE_BYTES`; drop it, alert, never retry.
 * - `gone`: dead, missing, withdrawn, contested/held elsewhere, held schedule names, or non-retryable rejection.
 * - `uncertain-gone`: non-retryable rejection that may have landed (`mayHaveLanded`); exit 3, wire `{ uncertain: true }`.
 * - `orphaned`: running with no bridge connected (or `main` disconnected).
 * - `wait`: per-conversation specialist at `max_sessions`, or older Slack waiters ahead.
 * - `deferred`: booting, unreachable, settling, still ending, or retryable rejection.
 * - `stuck`: waiting on a dialog or prompt on screen (`STUCK_PREFIX`); exit 5, result word `failed` (waiting does not clear it).
 * - `failed`: backing off, relaunch hold, died during delivery, broken socket, bridge absent after reachability check, or thrown deliver.
 * - `unknown`: delivery outcome unknown (may have landed); exit 6, wire `{ uncertain: true }`.
 * - `in-flight`: a delivery with this idempotency key is still pending.
 * - `no-specialist`: declared target names no specialist record.
 * - `malformed`: target string could not be parsed.
 */
export type DeliverFailure =
  | { kind: 'permanent'; reason: string }
  | { kind: 'gone'; reason: string; cause?: string }
  | { kind: 'uncertain-gone'; reason: string; cause: string }
  | { kind: 'orphaned'; reason: string }
  | { kind: 'wait'; reason: string }
  | { kind: 'deferred'; reason: string; cause?: string }
  | { kind: 'stuck'; reason: string; cause?: string }
  | { kind: 'failed'; reason: string; cause?: string }
  | { kind: 'unknown'; reason: string; cause: string }
  | { kind: 'in-flight'; reason: string }
  | { kind: 'no-specialist'; reason: string }
  | { kind: 'malformed'; reason: string }

/** A delivery its sender took back (`DeliverOpts.wanted`) before anyone was started or told. */
export const WITHDRAWN = { ok: false, failure: { kind: 'gone', reason: 'withdrawn by its sender' } } as const satisfies { ok: false; failure: DeliverFailure }

/** Single owner of the CLI/delivery exit code for a failed delivery. */
export function deliverFailureExit(failure: DeliverFailure): DeliverExit {
  switch (failure.kind) {
    case 'permanent':
    case 'gone':
    case 'uncertain-gone': return 3
    case 'orphaned': return 4
    case 'wait':
    case 'deferred':
    case 'stuck': return 5
    case 'failed':
    case 'unknown': return 6
    case 'in-flight': return 7
    case 'no-specialist':
    case 'malformed': return 8
  }
}

/** Single owner of the `DeliverWord` for a failed delivery, without sniffing `STUCK_PREFIX`. */
export function deliverFailureWord(failure: DeliverFailure): DeliverWord {
  switch (failure.kind) {
    case 'wait':
    case 'deferred':
    case 'in-flight': return 'deferred'
    case 'permanent':
    case 'gone':
    case 'uncertain-gone':
    case 'orphaned':
    case 'stuck':
    case 'failed':
    case 'unknown':
    case 'no-specialist':
    case 'malformed': return 'failed'
  }
}

/** Single owner of the optional flag payload sent over the CLI wire for a failed delivery. */
export function deliverFailureFlags(failure: DeliverFailure): DeliverFailureFlags | undefined {
  switch (failure.kind) {
    case 'permanent': return { permanent: true }
    case 'wait': return { wait: true }
    case 'malformed': return { malformed: true }
    case 'uncertain-gone':
    case 'unknown': return { uncertain: true }
    case 'gone':
    case 'orphaned':
    case 'deferred':
    case 'stuck':
    case 'failed':
    case 'in-flight':
    case 'no-specialist': return undefined
  }
}

/** Whether the message may have landed despite the failure, so a sender must not repeat it blindly. */
export const isUncertainDeliverFailure = (failure: DeliverFailure): failure is Extract<DeliverFailure, { kind: 'uncertain-gone' | 'unknown' }> =>
  failure.kind === 'uncertain-gone' || failure.kind === 'unknown'
