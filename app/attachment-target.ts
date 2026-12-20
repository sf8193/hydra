// Where the files people send a session are saved, and under what limits: the one answer, for a message arriving (router.ts) and for the `download_attachment` tool.
import { INBOX_LIMITS } from '../config/write-confinement.js'
import type { InboxStore } from '../gateways/gateway.js'
import { hosts } from '../infra/host/pool.js'
import { registry } from '../sessions/registry.js'
import { isWriteConfinedSession } from '../sessions/tool-surface.js'
import type { InboxTarget } from '../shared/host-protocol.js'

/**
 * The store a gateway saves one message's files with: the session's host saves them all or none (`put` `inbox_batch`) and says why when it refuses. A write-confined session (its record says so, or its bridge
 * declared it) reads only its own folder, and the shared inbox is under the state folder, which it is denied: its files go to `<workdir>/.inbox`, which the host makes and checks itself
 * (infra/confined-inbox.ts; a link or file in its place is refused, and the caller says why instead of saving). A confined session with no record has no folder to name, so nothing is saved (throws,
 * before the gateway is asked for anything). Every other session, and none named, gets the shared inbox.
 */
export function attachmentStore(sessionId: string | undefined): InboxStore {
  const record = sessionId ? registry.get(sessionId) : undefined
  let target: InboxTarget = { mode: 'shared' }
  if (sessionId && isWriteConfinedSession(sessionId)) {
    const w = record?.policy?.canOnlyWriteTo
    if (!w) throw new Error('this session is write-confined but has no record to say where its files go, so nothing is saved')
    target = { mode: 'confined', workdir: w.workdir, limits: INBOX_LIMITS }
  }
  // A message with no session has only the daemon's machine until the SSH-host slice.
  const host = record ? hosts.of(record) : hosts.local
  return async files => {
    const saved = await host.put({ kind: 'inbox_batch', target, files })
    if (!saved.ok) throw new Error(saved.reason)
    return saved.paths
  }
}

/** Whether a failure to save is told to the session: a confined session is told why (a full or replaced inbox is its own folder's to fix); the shared inbox's failures stay in the log. */
export const tellsSaveFailure = (sessionId: string | undefined): boolean => !!sessionId && isWriteConfinedSession(sessionId)
