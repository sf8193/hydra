// A PR's end is told to a session once, whoever sees it first: the poll, a merge from Home, or the ask that closed. This is the one record of who was told.

import { checkIdempotency, clearIdempotency, listIdempotencyEntries, registerIdempotency } from '../../infra/idempotency.js'
import { prKey } from '../../shared/pr-url.js'

/** `to`: the thread told, or the session of a guest in one. */
export type PrEnd = { prUrl: string; how: 'merged' | 'closed'; to: string }

const TOLD_TTL_MS = 7 * 24 * 60 * 60_000
const keyOf = ({ prUrl, how, to }: PrEnd): string => `pr-ended:${prKey(prUrl)}:${how}:${to}`
const telling = new Map<string, Promise<boolean>>()

export const prEndedTold = (end: PrEnd): boolean => checkIdempotency(keyOf(end)).blocked

/** Runs `tell` unless `to` has been told. Another caller telling it now is waited for, and its failure leaves this one to tell. True: `tell` landed. */
export async function tellPrEndedOnce(end: PrEnd, tell: () => Promise<boolean>): Promise<boolean> {
  const key = keyOf(end)
  for (let other = telling.get(key); other; other = telling.get(key)) if (await other) return false
  if (prEndedTold(end)) return false
  const run = tell().then(landed => { if (landed) registerIdempotency(key, '', TOLD_TTL_MS, 'completed'); return landed }).finally(() => telling.delete(key))
  telling.set(key, run.catch(() => false))
  return run
}

/** The PR was seen open, or its merge was asked for again: its next close is news to everyone. */
export function forgetPrClosed(prUrl: string): void {
  const closed = keyOf({ prUrl, how: 'closed', to: '' })
  for (const e of listIdempotencyEntries()) if (e.key.startsWith(closed)) clearIdempotency(e.key)
}
