// Whether a write hydra asked Slack for (a post, a file upload) may have happened. The clients that write never retry, so a failed write either
// did not happen, and Slack's answer says so, or its outcome is unknown and a resend could make it twice.


/** Errors that say a write did not happen: a platform refusal (`An API error occurred: …`), a rate limit, no connection. */
const CLEANLY_REFUSED = /An API error occurred|rate.?limit|not connected/i

/** Anything but a clean refusal (fatal_error, a 5xx, a timeout, a dropped socket) may have half succeeded. */
export const outcomeUnknown = (why: string): boolean => !CLEANLY_REFUSED.test(why) || /fatal_error/.test(why)

/** One post's deadline (the posting client's: it never retries). Past it the post's outcome is unknown: it may have landed. */
export const POST_TIMEOUT_MS = 30_000
/** A post's backstop, past the posting client's own deadline (it neither retries nor waits longer). */
export const POST_BACKSTOP_MS = POST_TIMEOUT_MS + 5_000

/** A write given up at `ms`: it rejects with `timeout` then, an unknown outcome (the write may still land). */
export function deadline<T>(write: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([write, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms) })]).finally(() => clearTimeout(timer))
}
