// The posts deleted from a thread, by id, on its record: the one writer of `ThreadMetadata.deletedPosts`. A chat's history shows no gap where a
// post was, so whoever reads the thread back (app/operator-quote.ts) asks here. Noted where every gateway tells of a delete (app/router.ts,
// `onMessageDelete`): hydra's own, a session's `delete_message`, a person's. An id tells when its post was made, so no time is kept.

import { isMessageId, newerMessage } from '../shared/rolling-notes.js'
import { threadRegistry } from './registry.js'

/** How many a thread keeps, the newest posts. */
const KEPT = 100

/** Notes a deleted post; a delete told twice is noted once. An id that says no time (the web chat's) is not kept. */
export function noteDeletedPost(threadId: string, id: string): void {
  const thread = threadRegistry.get(threadId)
  if (!thread || !isMessageId(id) || thread.deletedPosts?.includes(id)) return
  thread.deletedPosts = [...(thread.deletedPosts ?? []), id].sort((a, b) => newerMessage(a, b) ? 1 : -1).slice(-KEPT)
  threadRegistry.persist()
}

/**
 * Whether a post made before the message `before`, and after the message `after` if there is one, was deleted. A full list has let its oldest posts
 * go: for a message older than all it keeps nobody can tell, and the answer is yes.
 */
export function deletedBetween(threadId: string, after: string | undefined, before: string): boolean {
  const ids = threadRegistry.get(threadId)?.deletedPosts ?? []
  return ids.some(id => newerMessage(before, id) && (!after || newerMessage(id, after))) || (ids.length === KEPT && newerMessage(ids[0], before))
}
