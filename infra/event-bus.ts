// Typed event bus — decouples producers from consumers across the daemon.
//
// Protocols emit events (review lifecycle, session replies, deaths).
// Any module can subscribe without importing the emitter.
// Each listener is isolated: a throw logs and continues to the next.
// Listeners may be sync or async — async rejections are caught and logged
// with full stack traces, or routed to a caller-supplied onError handler.
//
// Extensible: other modules can augment EventMap via:
//   declare module './event-bus' { interface EventMap { 'my:event': { ... } } }

import type { Resume } from '../shared/resume.js'
import type { FeedState } from '../shared/feed.js'
import type { Hold, HoldEvent } from '../shared/holds.js'
import type { MergeAskRef, ThreadItem } from '../shared/items.js'
import type { Wait } from '../shared/waits.js'
import type { SessionConversation, SessionInfo } from '../sessions/registry.js'

export interface EventMap {
  'delivery:failed': { sessionId: string; status: 'rejected' | 'unknown'; reason: string; messageId?: string; standing?: true }
  // A session found dead, by any path (a kill, a crash the health poll sees, a lost bridge): fires once, when its deadAt is set.
  'session:marked-dead': { sessionId: string; tmuxName: string; conversation?: SessionConversation }
  // `deliberate`: ended on purpose (a kill), not by a crash, a handoff, a respawn or a resumable idle end.
  'session:death': { deliberate?: boolean; sessionId: string; threadId: string; wasOwner: boolean; tmuxName: string; conversation?: SessionConversation }
  // A session's stored progress was replaced (app/progress.ts applyProgress), or ended by items (app/legacy-progress-adapter.ts clearSaid). `was` is the one before: its own, else the turn the thread's last
  // session ended on; absent when there is neither. `items`: those that session left, on the report where this one first speaks of its items (sessions/ended-progress.ts).
  // `wasAnswered`: set when `was` was the session's own "you" turn and the operator had already answered it (`standingProgress`).
  'session:progress-set': { info: SessionInfo; was?: FeedState; items?: FeedState['overview']; wasAnswered?: true; /** When the turn this one replaces began, ms. */ heldSince?: number }
  // The operator's message reached a session whose standing turn was "you", or they dismissed it, ending that turn (infra/home-status.ts markAnswered, its one writer).
  'session:operator-answered': { sessionId: string; tmuxName: string; threadId: string; at: number } & (
    | { /** What was asked. */ asks: string[]; /** The answering message's id, where the path has one. */ message?: string; dismissed?: never }
    /** The turn was cleared with nothing sent (Done): not an answer. */
    | { dismissed: true; asks?: never; message?: never })
  // The operator's message closed something that waited on them: that turn, a `needs_you` line or hydra's own call (markOperatorWrote, its one writer).
  'session:need-answered': { sessionId: string }
  // One or more thread holds were set, updated, or lifted via progress (app/holds.ts).
  'session:holds-changed': { info: SessionInfo; events: HoldEvent[]; at: number }
  // A thread's items, or what its session says it is doing, changed (sessions/items.ts). `sessionId`, in all three: the guest whose own items they are.
  'items:changed': { threadId: string; sessionId?: string; /** The items before. */ was: readonly ThreadItem[] }
  // Merge asks were made, or made again: each PR's head is to be read and stamped.
  'items:merge-asked': { threadId: string; sessionId?: string; asks: MergeAskRef[] }
  // Items were closed or dismissed (`life` says which, and how), or an open ask gave way to another ask or holder on its item (`withdrawn`): nothing waits on these asks any more.
  'items:closed': { threadId: string; sessionId?: string; items: ThreadItem[]; /** The operator's message that answered them, where it has an id. */ messageId?: string }
  // What GitHub said of a PR: its head while open, or that it ended. `at`: when it was asked, ms.
  'pr:observed': { prUrl: string; state: 'OPEN' | 'MERGED' | 'CLOSED'; sha?: string; title?: string; at: number }
  // A session took the operator's own message to it (infra/home-status.ts operatorReplied): not Done, nor what a tap says for them (a decision card, Merge), nor one it overheard. `at`: when it was sent, ms.
  'operator:replied': { sessionId: string; threadId: string; messageId?: string; at: number }
  // A session was woken by an inbound message while waiting (sessions/message-tally.ts).
  'session:woken': { sessionId: string; wokenAt: number }
  // A thread's waits were set, cancelled, delivered, dropped or moved (sessions/waits.ts).
  'waits:changed': { threadId: string }
  // Waits ended, at `at`. `woke`: they were delivered, so a turn starts from then; false, they were cancelled or dropped, and none does (sessions/waits.ts).
  'waits:ended': { threadId: string; ended: readonly Wait[]; at: number; woke: boolean }
  // A thread was deleted (by `destroy`, or in the chat app with no session left in it), whether or not a session was ever in it: what hangs on the thread (bindings, open decisions, held notices) lets go. `parentChannelId` is known to `destroy`, and to a deletion in the chat app whose thread record or session names its parent.
  'thread:destroyed': { threadId: string; parentChannelId?: string; droppedHolds?: Hold[]; lastSession?: string }
  // A session took ownership of its thread (a restricted session's bridge can register before this: its start is verified first).
  'thread:claimed': { threadId: string; sessionId: string }
  // Fires on every successful bridge registration, including reconnects —
  // subscribers must be idempotent.
  'session:bridge-registered': { sessionId: string; threadId: string }
  'session:notification-written': { sessionId: string; msg: Record<string, unknown> }
  // Main's bridge registered (main has no thread, so it is not a session:bridge-registered); also on every reconnect.
  'main:bridge-registered': Record<string, never>
  // The daemon found the operator's DM channel (Slack only today) after its gateway started.
  'operator-dm:resolved': Record<string, never>
  'review:complete': { threadId: string }
  'review:cancelled': { threadId: string }
  'review:round': { threadId: string; round: number; totalRounds: number; text: string }
  // The daemon's loop ran again after a minute or more without running: the machine slept, most likely (shared/resume.ts).
  // Fired at once, before the OS names the cause, so a check that ends a moment later already sees it.
  'clock:resumed': Resume
}

type Listener<T> = (payload: T) => void | Promise<void>

type ListenerOpts = {
  onError?: (err: unknown) => void
}

type LabeledListener = {
  listener: Listener<never>
  label: string
  onError?: (err: unknown) => void
}

const listeners = new Map<string, Set<LabeledListener>>()

function formatError(err: unknown): string {
  if (err instanceof Error) {
    return err.stack ?? err.message
  }
  return String(err)
}

function handleListenerError(label: string, event: string, err: unknown, verb: string, onError?: (err: unknown) => void): void {
  if (onError) {
    try { onError(err) } catch {}
  } else {
    process.stderr.write(`daemon: event-bus: '${label}' listener for '${event}' ${verb}: ${formatError(err)}\n`)
  }
}

export function on<K extends keyof EventMap>(
  event: K,
  listener: Listener<EventMap[K]>,
  label: string,
  opts?: ListenerOpts,
): () => void {
  if (!listeners.has(event)) listeners.set(event, new Set())
  const set = listeners.get(event)!
  const entry: LabeledListener = { listener, label, onError: opts?.onError }
  set.add(entry)
  return () => { set.delete(entry) }
}

/** Subscribe for exactly one delivery, then auto-unsubscribe. */
export function once<K extends keyof EventMap>(
  event: K,
  listener: Listener<EventMap[K]>,
  label: string,
  opts?: ListenerOpts,
): () => void {
  const unsub = on(event, payload => {
    unsub()
    return listener(payload)
  }, label, opts)
  return unsub
}

export function emit<K extends keyof EventMap>(event: K, payload: EventMap[K]): void {
  const set = listeners.get(event)
  if (!set) return
  // Snapshot: a listener may trigger another emit() for the same event.
  // Re-entrant emits are depth-first — inner emit runs to completion
  // before the outer emit resumes delivering to remaining listeners.
  for (const { listener, label, onError } of [...set]) {
    try {
      const result = listener(payload as never)
      if (result && typeof result.then === 'function') {
        result.then(undefined, (err: unknown) => {
          handleListenerError(label, event, err, 'rejected', onError)
        })
      }
    } catch (err) {
      handleListenerError(label, event, err, 'threw', onError)
    }
  }
}

/** Number of listeners for a specific event, or total across all events. */
export function listenerCount(event?: keyof EventMap): number {
  if (event !== undefined) {
    return listeners.get(event)?.size ?? 0
  }
  let total = 0
  for (const set of listeners.values()) total += set.size
  return total
}

export function getSubscriptions(): Record<string, string[]> {
  const result: Record<string, string[]> = {}
  for (const [event, set] of listeners) {
    result[event] = [...set].map(e => e.label)
  }
  return result
}

export function logSubscriptions(): void {
  const subs = getSubscriptions()
  const entries = Object.entries(subs)
  if (entries.length === 0) return
  process.stderr.write('daemon: event-bus subscriptions:\n')
  for (const [event, labels] of entries) {
    process.stderr.write(`  ${event} → ${labels.join(', ')}\n`)
  }
}

export function _resetForTesting(): void {
  listeners.clear()
}
