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

/** A delivery its sender took back (`DeliverOpts.wanted`) before anyone was started or told. */
export const WITHDRAWN = { ok: false, exit: 3, reason: 'withdrawn by its sender' } as const
