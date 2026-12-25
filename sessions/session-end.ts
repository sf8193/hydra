import { nowMs } from '../shared/clock.js'

/** What a history entry keeps of its end. `endedAs` is written with `endedAt` by every close and absent on an end nobody classified and on an entry from before it was recorded; `endSeen`: the operator wrote in the thread after the end (endIsTrouble). */
export type SessionEndRecord = { endedAt?: number; endedAs?: SessionEnd; endSeen?: true; /** Closed at boot, found dead with its tmux gone: a host that went down ends many at once, and the board shows them as one item (each on its own line where `eachCrash`). */ hostDown?: true }

/** How a session ended, as killSession classifies it: the verb in the parent's notice, and what a history entry keeps (`endedAs`). `died` alone is what an end nobody classified says. */
export type SessionEnd = 'killed' | 'killed & destroyed' | 'killed by hydra' | 'died from crash' | 'finished' | 'handed off'

/** Whether an ended session's end is trouble until the operator has seen it: a crash, the bridge gone or the process lost. Every other end is on purpose or was never classified (an entry from before the end was recorded has no `endedAs`), and is not. A crash nobody has seen in a week is no longer news (CRASH_EXPIRY_MS: a fact that nothing clears must expire). The one place that says so. */
export const endIsTrouble = (e: SessionEndRecord, now: number = nowMs()): boolean => e.endedAt !== undefined && e.endedAs === 'died from crash' && !e.endSeen && now - e.endedAt < CRASH_EXPIRY_MS

/** How long an unseen crash stays on the board when nothing else clears it. */
export const CRASH_EXPIRY_MS = 7 * 24 * 60 * 60_000

/** The operator has seen this entry's end: set `endSeen` on an end that is trouble. True when that changed it (the caller persists). */
export function seeEnd(entry: SessionEndRecord | undefined): boolean {
  if (!entry || !endIsTrouble(entry)) return false
  entry.endSeen = true
  return true
}
