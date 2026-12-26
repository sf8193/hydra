// What a session's message counts say, and the one place that adds to them.
//
// `messageCount` (on the record and on each thread-history entry) is every message the session received, whatever its path: the
// count is made where a delivery is handed to the session's engine (`countDelivery`, called by `deliverToAdapter`) and where the
// typed-input paste hands one over (app/typed-delivery.ts), the two ways a message reaches a session once it runs (a spawn prompt is counted when the record is made, `launchCounts`). `messageTally` is the rest:
// what the session sent, and the part of both that was exchanged with its owner (the parent session, `isParentOf`).
// A record made before the tally has no `messageTally`: its count is received and nothing else, and it is shown as that.
// The words every surface shows come from `formatMessageCounts`, so none can drift. They count messages, not relay lines: a progress or
// private send posts no 📨/📤 line in any thread and is counted all the same.

import { isParentOf, parentSessionOf, registry, threadRegistry, type SessionInfo } from './registry.js'
import type { Notification } from '../engines/engine-adapter.js'
import { emit } from '../infra/event-bus.js'
import { nowMs } from '../shared/clock.js'

export type MessageTally = {
  /** Whether the session had an owner when it started: the split is told only for a session that could have one. */
  owned: boolean
  /** Of the received, the messages its owner sent it (the spawn prompt included). */
  fromOwner: number
  /** Replies into chat, and messages sent to another session (`send_to_thread`, `hydra deliver` from a session). */
  sent: number
  /** Of the sent, the ones that went to its owner. */
  toOwner: number
  /** Of the sent, the replies into chat: what it said to people. */
  toPeople: number
}

export const newTally = (owned: boolean): MessageTally => ({ owned, fromOwner: 0, sent: 0, toOwner: 0, toPeople: 0 })

type Counted = Pick<SessionInfo, 'messageCount' | 'messageTally'>

/**
 * The counts a session starts with. Its spawn prompt is its first message, and its owner's when its owner session asked for it (`owesReport`:
 * spawn_session, a fork from a session); a person's `fork` gives the source authority but the prompt is the person's. A handoff or a recovery
 * starts with hydra's own prompt, which is no one's message.
 */
export function launchCounts(parentId: string | null | undefined, originType: SessionInfo['originType'], askedByOwner: boolean): Pick<SessionInfo, 'messageCount' | 'messageTally'> {
  const owned = !!parentId
  const asked = originType === 'spawn' || originType === 'fork'
  return { messageCount: asked ? 1 : 0, messageTally: { ...newTally(owned), fromOwner: asked && owned && askedByOwner ? 1 : 0 } }
}

/** `to` took a message, from `from` when another session sent it. */
export function noteReceived(to: SessionInfo, from?: SessionInfo): void {
  to.messageCount = (to.messageCount ?? 0) + 1
  if (to.messageTally && from && isParentOf(from, to)) to.messageTally.fromOwner++
  // Stamp when hydra last delivered an inbound message to a waiting session (woken_at), and notify listeners (board refresh).
  if (to.progress?.waitUntil !== undefined) {
    const wokenAt = nowMs()
    to.progress.wokenAt = wokenAt
    emit('session:woken', { sessionId: to.sessionId, wokenAt })
  }
  const thread = threadRegistry.get(to.threadId)
  if (thread) thread.totalMessages++
  registry.debouncedPersist()
}

/** `from` sent a message, to `to` when it went to another session. A record from before the tally counts no sends. */
export function noteSent(from: SessionInfo | undefined, to?: SessionInfo): void {
  if (!from?.messageTally) return
  from.messageTally.sent++
  if (to && isParentOf(to, from)) from.messageTally.toOwner++
  registry.debouncedPersist()
}

/** A reply into chat: a send, one to people, and to the owner when it went into the owner's own thread (a Slack conversation never is). */
export function noteReply(from: SessionInfo | undefined, chatId: string): void {
  if (!from) return
  if (from.messageTally) from.messageTally.toPeople++
  const owner = parentSessionOf(from)
  noteSent(from, owner && owner.threadId === chatId && chatId !== from.threadId ? owner : undefined)
}

/**
 * A notice hydra wrote to the session (a nudge, a handoff request, a resume notice, a connector's word about a binding). Hydra's own senders
 * mark one `user_id: 'system'` in the meta, and the ones that deliver through `hydra deliver`'s path (no such meta) open the text with `[system]`
 * or `[hydra]`. The relay of a worker's last message to its spawner (`[last message from …, relayed by hydra`) is the worker's words, so it counts.
 */
const isSystemNotice = (msg: Notification): boolean =>
  msg.meta?.user_id === 'system' || (typeof msg.content === 'string' && /^\[(system|hydra)\]/.test(msg.content))

/**
 * Whether an accepted delivery is a message from a person or another session (new work), rather than hydra's own
 * notice (system notices, redeliveries, PR watches, binding notices, reactions).
 */
export function isWorkMessage(msg: Notification): boolean {
  if (typeof msg.content !== 'string' || !msg.content) return false
  if (msg.again === true) return false
  if (msg.heardFrom !== undefined) return true
  if (isSystemNotice(msg)) return false
  const source = msg.meta?.source
  if (source === 'pr-watch' || source === 'config-propose' || source === 'welcome') return false
  if (msg.meta?.reaction) return false
  return true
}

// Codex deferred work turns queued behind a running turn: stamped again when the deferred turn actually starts,
// so a message queued before the running turn marked `phase: "complete"` still counts as new work once it runs.
const pendingDeferredWork = new Map<string, string[]>()

/** Record a work message queued for a future Codex turn (`via: 'queued-turn'`). */
export function noteDeferredWorkQueued(sessionId: string, content: string): void {
  const list = pendingDeferredWork.get(sessionId) ?? []
  if (list.length >= 50) list.shift()
  list.push(content)
  pendingDeferredWork.set(sessionId, list)
}

/** A deferred Codex turn started: if it carries a queued work message, re-stamp `lastWorkAt` now. */
export function noteDeferredWorkStarted(sessionId: string, text: string): boolean {
  const list = pendingDeferredWork.get(sessionId)
  if (!list?.length) return false
  const idx = list.findIndex(item => text.includes(item))
  if (idx === -1) return false
  list.splice(idx, 1)
  if (list.length === 0) pendingDeferredWork.delete(sessionId)
  const info = registry.get(sessionId)
  if (!info) return false
  info.lastWorkAt = Math.max(info.lastWorkAt ?? 0, nowMs())
  registry.debouncedPersist()
  return true
}

/**
 * One notification the session's engine accepted. `again`: the same message handed over a second time (a login outage's redelivery),
 * never a second message. A notice from hydra is no message. `sender` is the session that sent it, when one did.
 */
export function countDelivery(msg: Notification, to: SessionInfo): void {
  if (typeof msg.content !== 'string' || !msg.content) return
  if (isWorkMessage(msg)) to.lastWorkAt = Math.max(to.lastWorkAt ?? 0, nowMs())
  // A protocol turn hands a session's words on in a notice of hydra's: the receiver's message, its sender's send already counted where it posted.
  if (msg.heardFrom !== undefined && msg.again !== true) { noteReceived(to, registry.get(String(msg.heardFrom))); return }
  if (msg.again === true || isSystemNotice(msg)) return
  const from = typeof msg.sender === 'string' ? registry.get(msg.sender) : undefined
  noteReceived(to, from)
  if (from) noteSent(from, to)
}

/** How a surface reads the line: `viewer: 'owner'` where the owner is the reader ("from me"), else `owner` names who the owner is; `ctx` where the surface prints no context of its own. */
export type CountsView = { viewer?: 'owner'; owner?: string; ctx?: string }

/** A direction's owner share: none when it was none of them or the session has no owner, `from me` when all of them, else the count in parentheses. */
function ownerPart(t: MessageTally, total: number, share: number, dir: 'from' | 'to', who: string): string {
  if (!t.owned || share === 0) return ''
  return share === total ? ` ${dir} ${who}` : ` (${dir} ${who} ${share})`
}

/** The counts as every surface says them. */
export function formatMessageCounts(c: Counted, v: CountsView = {}): string {
  const received = c.messageCount ?? 0
  const t = c.messageTally
  const ctx = v.ctx === undefined ? '' : ` · ctx ${v.ctx}`
  if (!t) return `📨 ${received} · 📤 unknown${ctx}`
  const who = v.viewer === 'owner' ? 'me' : v.owner ?? 'owner'
  return `📨 ${received}${ownerPart(t, received, t.fromOwner, 'from', who)} · 📤 ${t.sent}${ownerPart(t, t.sent, t.toOwner, 'to', who)} · 💬 ${t.toPeople} · ${received + t.sent} total${ctx}`
}

/** A live session's counts, with its owner named for a reader who is not the owner. */
export const countsOf = (info: SessionInfo, v: Omit<CountsView, 'owner'> = {}): string => formatMessageCounts(info, { ...v, owner: parentSessionOf(info)?.tmuxName })
