// When a session's words last went to a chat: its `reply` (the mod's relay is one) or the reply guard's relay. Neither relay is in the
// session's log, so `[threads] latest_status` asks here (app/latest-status.ts).

import { nowMs } from '../shared/clock.js'

// ponytail: in memory, one number a session.
const sentAt = new Map<string, number>()
export const noteWordsSent = (sessionId: string, now: number = nowMs()): void => { sentAt.set(sessionId, now) }
export const wordsSentAt = (sessionId: string): number => sentAt.get(sessionId) ?? 0
export const _resetWordsSentForTesting = (): void => { sentAt.clear() }
