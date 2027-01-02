// What Later, Mute and Unmute leave put off and muted: hydra stores it, and the page shows it before hydra answers. Pure.

import type { Quiet, QuietRequest } from './web-api.js'

/** The furthest ahead a time may be; past it a question would be as good as gone. */
export const LATER_MAX_MS = 7 * 24 * 3600_000

/** Whether a quiet timestamp is inside the allowed future snooze/mute window. */
export const isQuietTime = (ms: number, now: number): boolean => Number.isFinite(ms) && ms > now && ms <= now + LATER_MAX_MS

/** What is stored: a Done ends its asks, and is not. */
export type QuietChange = Exclude<QuietRequest, { kind: 'done' | 'snooze' }> | { kind: 'snooze'; askIds: readonly string[]; until: number }

export function quietAfter(quiet: Quiet, change: QuietChange, now: number): Quiet {
  const snoozedUntil = { ...quiet.snoozedUntil }, mutedThreads = { ...quiet.mutedThreads }
  if (change.kind === 'snooze') for (const id of change.askIds) if (change.until > now) snoozedUntil[id] = change.until; else delete snoozedUntil[id]
  if (change.kind === 'mute') mutedThreads[change.thread] = change.until
  if (change.kind === 'unmute') delete mutedThreads[change.thread]
  return { snoozedUntil, mutedThreads }
}
