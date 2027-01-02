// A PR's end is told to a session once, whoever sees it first: the poll, a merge from Home, or the ask that closed. This is the one record of who was told.

import { checkIdempotency, clearIdempotency, listIdempotencyEntries, registerIdempotency } from '../../infra/idempotency.js'
import { nowMs } from '../../shared/clock.js'
import { prKey } from '../../shared/pr-url.js'

/** `to`: the thread told, or the session of a guest in one. */
export type PrEnd = { prUrl: string; how: 'merged' | 'closed'; to: string }

const TOLD_TTL_MS = 7 * 24 * 60 * 60_000
const keyOf = ({ prUrl, how, to }: PrEnd): string => `pr-ended:${prKey(prUrl)}:${how}:${to}`
const telling = new Map<string, { since: number; done: Promise<boolean> }>()

export const prEndedTold = (end: PrEnd): boolean => checkIdempotency(keyOf(end)).blocked

/** Runs `tell` unless `to` has been told. Another caller telling it now is waited for, and its failure leaves this one to tell. True: `tell` landed. */
export async function tellPrEndedOnce(end: PrEnd, tell: () => Promise<boolean>): Promise<boolean> {
  const key = keyOf(end)
  for (let other = telling.get(key); other; other = telling.get(key)) if (await other.done) return false
  if (prEndedTold(end)) return false
  const ours = (): boolean => telling.get(key)?.done === done   // not once forgotten: a close since then is another
  const run = tell().then(landed => { if (landed && ours()) registerIdempotency(key, '', TOLD_TTL_MS, 'completed'); return landed }).finally(() => { if (ours()) telling.delete(key) })
  const done = run.catch(() => false)
  telling.set(key, { since: nowMs(), done })
  return run
}

/** The PR was open, or its merge was asked for again, at `at`: its next close is news to everyone. A close told since then stands: an answer can come late. */
export function forgetPrClosed(prUrl: string, at: number): void {
  const closed = keyOf({ prUrl, how: 'closed', to: '' })
  for (const e of listIdempotencyEntries()) if (e.key.startsWith(closed) && e.createdAt <= at) clearIdempotency(e.key)
  for (const [key, t] of telling) if (key.startsWith(closed) && t.since <= at) telling.delete(key)
}
