// A PR's end is told to a session once, whoever sees it first: the poll, a merge from Home, or the ask that closed. This is the one record of who was told.

import { checkIdempotency, clearIdempotency, listIdempotencyEntries, registerIdempotency } from '../../infra/idempotency.js'
import { nowMs } from '../../shared/clock.js'
import { prKey } from '../../shared/pr-url.js'

/** `to`: the thread told, or the session of a guest in one. */
export type PrEnd = { prUrl: string; how: 'merged' | 'closed'; to: string }

const TOLD_TTL_MS = 7 * 24 * 60 * 60_000
const keyOf = ({ prUrl, how, to }: PrEnd): string => `pr-ended:${prKey(prUrl)}:${how}:${to}`
/** What came of telling: `retry`, it is still owed; `drop`, it failed in a way no later try mends, or may have landed: whoever waits on it leaves it. Not recorded, so a later poll's watch tries once more and ends. */
export type Telling = 'told' | 'retry' | 'drop'
const telling = new Map<string, { since: number; done: Promise<Telling> }>()
/** When GitHub was last asked about a PR it gave as open, or as merged. */
const openAt = new Map<string, number>()

/** A close GitHub gave when asked at `at` is out of date: the PR has been open since. */
export const reopenedSince = (prUrl: string, at: number): boolean => at < (openAt.get(prKey(prUrl)) ?? 0)

export const prEndedTold = (end: PrEnd): boolean => checkIdempotency(keyOf(end)).blocked

/** Runs `tell` unless `to` has been told. Another caller telling it now is waited for, and its failure leaves this one to tell, or with `leave`, a later call; one it dropped, this one drops too. `at`: when GitHub was asked, so an older answer is known as one however long `tell` takes. `tell` says whether it landed, or `drop`. */
export async function tellPrEndedOnce(end: PrEnd, tell: () => Promise<boolean | 'drop'>, at = nowMs(), ifOtherFails: 'tell' | 'leave' = 'tell'): Promise<Telling> {
  const key = keyOf(end)
  let left: Telling | undefined
  for (let other = telling.get(key); other; other = telling.get(key)) { const came = await other.done; if (came === 'told') return prEndedTold(end) ? 'told' : 'retry'; if (came === 'drop' || ifOtherFails === 'leave') left = came }
  if (prEndedTold(end)) return 'told'
  if (left || (end.how === 'closed' && reopenedSince(end.prUrl, at))) return left ?? 'retry'
  const ours = (): boolean => telling.get(key)?.done === done   // not once forgotten: a close since then is another
  const run = tell().then((landed): Telling => { if (landed === true && ours()) registerIdempotency(key, '', TOLD_TTL_MS, 'completed', at); return landed === true ? 'told' : landed === 'drop' && ours() ? 'drop' : 'retry' }).finally(() => { if (ours()) telling.delete(key) })
  const done = run.catch((): Telling => 'retry')
  telling.set(key, { since: at, done })
  return run
}

/** The PR was open or merged, or its merge was asked for again, at `at`: its next close is news to everyone, or to `to` alone. A close told since then stands: an answer can come late. */
export function forgetPrClosed(prUrl: string, at: number, to?: string): void {
  const closed = keyOf({ prUrl, how: 'closed', to: to ?? '' }), named = (key: string): boolean => to === undefined ? key.startsWith(closed) : key === closed
  if (to === undefined) openAt.set(prKey(prUrl), Math.max(at, openAt.get(prKey(prUrl)) ?? 0))
  for (const e of listIdempotencyEntries()) if (named(e.key) && e.createdAt <= at) clearIdempotency(e.key)
  for (const [key, t] of telling) if (named(key) && t.since <= at) telling.delete(key)
}

export const _resetPrEndsForTesting = (): void => openAt.clear()
