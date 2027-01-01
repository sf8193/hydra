// Stages downloaded Slack files for write-confined local specialists and remote-host recipients.

import { INBOX_LIMITS } from '../../config/write-confinement.js'
import { readPlainFile } from '../../infra/confined-inbox.js'
import { hosts, putFilesToHost } from '../../infra/host/pool.js'
import { isSessionThread } from '../../routing/route.js'
import { occupied } from '../../sessions/occupancy.js'
import { registry, type SessionInfo } from '../../sessions/registry.js'
import { occupancy } from '../../sessions/session-reachability.js'
import { getSpecialist, isOwnSessionOf } from '../../sessions/specialists.js'
import { MAX_ATTACHMENT_BYTES } from '../../shared/constants.js'
import type { HostName } from '../../shared/host-protocol.js'

/**
 * A downloaded file's path for a write-confined specialist: copies it into `<workdir>/.inbox`,
 * or returns `undefined` when the download's path stands. Rejects with the host's reason on refusal.
 */
export async function placeFileFor(
  specialist: { canOnlyWriteTo?: unknown; workdir: string } | undefined,
  src: string,
  name: string,
): Promise<string | undefined> {
  if (!specialist?.canOnlyWriteTo) return undefined
  const paths = await putFilesToHost(
    hosts.local,
    { mode: 'confined', workdir: specialist.workdir, limits: INBOX_LIMITS },
    [{ name, data: readPlainFile(src, INBOX_LIMITS.maxFileBytes) }],
  )
  return paths[0]
}

function liveInThread(threadId: string | undefined): SessionInfo | undefined {
  const sid = threadId ? registry.getByThread(threadId) : undefined
  const s = sid ? registry.get(sid) : undefined
  return s && occupied(occupancy(s)) ? s : undefined
}

function recipientSession(to: string, conversation?: string): { host?: HostName } | undefined {
  if (isSessionThread(to)) return liveInThread(to)
  if (conversation) {
    for (const s of registry.values()) {
      if (isOwnSessionOf(s, to, conversation) && occupied(occupancy(s))) return s
    }
  }
  return liveInThread(getSpecialist(to)?.threadId)
}

/**
 * Stages a downloaded Slack file for `to`: into `<workdir>/.inbox` for a write-confined specialist,
 * onto a remote host's shared inbox when the recipient session runs off-host, else returns `undefined`.
 */
export async function placeFileForRecipient(
  to: string,
  specialist: { canOnlyWriteTo?: unknown; workdir: string } | undefined,
  src: string,
  name: string,
  conversation?: string,
): Promise<string | undefined> {
  if (specialist?.canOnlyWriteTo) return placeFileFor(specialist, src, name)
  const session = recipientSession(to, conversation)
  if (!session) return undefined
  const host = hosts.of(session)
  if (host === hosts.local) return undefined
  const paths = await putFilesToHost(host, { mode: 'shared' }, [{ name, data: readPlainFile(src, MAX_ATTACHMENT_BYTES) }])
  return paths[0]
}
