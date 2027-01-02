import type { DeliverExit, DeliverFailure, DeliverOutcome } from '../../../app/targets.js'

/** A delivery that landed, as targets.ts answers one: for a test whose connector only needs the message to go. */
export const LANDED: Extract<DeliverOutcome, { ok: true }> = { ok: true, status: 'delivered', sessionId: 's-1', sessionName: 'session', threadId: 'thread-1', revived: false }

const KIND_FOR_EXIT: Record<DeliverExit, Exclude<DeliverFailure['kind'], 'uncertain-gone' | 'unknown'>> = { 3: 'gone', 4: 'orphaned', 5: 'deferred', 6: 'failed', 7: 'in-flight', 8: 'no-specialist' }

/** A refusal, as targets.ts answers one. Exit 6 (failed) unless the test needs another. */
export const refused = (reason: string, exit: DeliverExit = 6): DeliverOutcome => ({ ok: false, failure: { kind: KIND_FOR_EXIT[exit], reason } })
