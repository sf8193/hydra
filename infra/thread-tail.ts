import { newerMessage } from '../shared/rolling-notes.js'

// The newest message each thread is known to hold: the latest one the daemon posted there or heard of, by the gateway's `onMessageSeen`.
// The rolling session note (app/rolling-notes.ts) asks it whether anything was posted below the note, so the note moves to where the operator is looking.
// Kept in memory, and only ever moves forward: a late or out-of-order report of an older message changes nothing.
// After a restart a thread has none until a message in it is seen or sent.

const tails = new Map<string, string>()

/** `messageId` was seen in `threadId`; it is the newest only if it is newer than the one held. */
export function noteTail(threadId: string, messageId: string): void {
  const held = tails.get(threadId)
  if (held === undefined || newerMessage(messageId, held)) tails.set(threadId, messageId)
}

/** The newest message known in `threadId`, if any. */
export const tailOf = (threadId: string): string | undefined => tails.get(threadId)

export function _resetTails(): void {
  tails.clear()
}
