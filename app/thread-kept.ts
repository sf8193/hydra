// What a thread keeps for whoever works in it next (its holds, its waits, its open items): a session that starts there is told of them, and when
// the work goes on in another thread (a revive whose thread is gone, a start whose thread id cannot be addressed) they move with it.
import { gateway } from '../infra/config.js'
import { nowMs } from '../shared/clock.js'
import { formatHoldsNotice } from '../shared/holds.js'
import { formatItemsNotice } from '../shared/items.js'
import { formatWaitsNotice } from '../shared/waits.js'
import { moveItems } from '../sessions/items.js'
import { threadRegistry, type SessionInfo, type ThreadMetadata } from '../sessions/registry.js'
import { moveWaits } from '../sessions/waits.js'
import { moveThreadHolds } from './holds.js'

/** The start notice of what `thread` keeps, or undefined when it keeps nothing to tell. */
export const keptNotice = (thread: ThreadMetadata): string | undefined =>
  [thread.holds?.length ? formatHoldsNotice(thread.holds) : undefined, formatWaitsNotice(thread.waits, nowMs()), formatItemsNotice(thread.items ?? [], nowMs())].filter(Boolean).join('\n\n') || undefined

/** A start or resume prompt with what the session's thread keeps; a guest's is not its host's to be told. */
export function withKept(prompt: string, owner: Pick<SessionInfo, 'sessionType' | 'threadId'>): string {
  const thread = owner.sessionType === 'thread_guest' ? undefined : threadRegistry.get(owner.threadId)
  return [prompt, thread && keptNotice(thread)].filter(Boolean).join('\n\n')
}

export function moveKept(fromThreadId: string, toThreadId: string, sessionLabel: string): void {
  const from = threadRegistry.get(fromThreadId)
  if (!from || fromThreadId === toThreadId) return
  moveThreadHolds(from, toThreadId, sessionLabel)
  moveWaits(fromThreadId, toThreadId)
  moveItems(fromThreadId, toThreadId)
}

/** Points a dead session's record at the thread its failed resume was rehomed to. */
export function rehomeRecord(dead: SessionInfo, threadId: string): void {
  const thread = threadRegistry.get(threadId)
  dead.threadId = threadId
  dead.threadUrl = thread?.threadUrl
  dead.anchorMessageId = thread?.anchorMessageId; dead.anchorChannelId = thread?.anchorChannelId
}

/** A start took over `from`, whose id cannot be addressed, in the new thread `to`: what was kept goes along, and `to` answers for the old id. */
export function rehomeThread(from: string, to: string, sessionLabel: string): void {
  const made = threadRegistry.get(to)!
  made.formerThreadIds = [from, ...threadRegistry.get(from)?.formerThreadIds ?? []]
  moveKept(from, to, sessionLabel)
  threadRegistry.persist()
}

/** `to` was deleted before anything ran in it: the old id is asked for itself again. What had moved there ended with it, as with any deleted thread (app/destroy.ts). */
export function unlinkRehomed(to: string): void {
  const thread = threadRegistry.get(to)
  if (!thread?.formerThreadIds) return
  delete thread.formerThreadIds
  threadRegistry.persist()
}

/** The thread an id the gateway cannot address goes on in: the latest one that took it over, else itself. */
export const recordHome = (threadId: string): string =>
  gateway.isThreadId(threadId) ? threadId : [...threadRegistry.values()].findLast(t => t.formerThreadIds?.includes(threadId))?.threadId ?? threadId
