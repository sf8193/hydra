// `[threads] latest_status`: a turn that ended without posting is shown in the session's thread as one quiet message, so what the
// session last said is visible without it having to post. The mod reports the text (`report_unposted`, mod/hooks/register.ts).

import { gateway } from '../infra/config.js'
import { registry } from '../sessions/registry.js'
import { safeSend } from '../infra/util.js'
import { owesChatReply } from './reply-guard.js'
import { defuseAt } from '../shared/text.js'

/** Room for the header under the shortest message limit a gateway takes. */
const MAX_CHARS = 1500

// ponytail: in memory, so the first post after a restart leaves the older message standing; persist if that shows.
const posted = new Map<string, string[]>()
const chains = new Map<string, Promise<unknown>>()

/** Queued, never awaited: a slow platform must not hold the session's turn open. */
export function postLatestStatus(sessionId: string | undefined, text: string): string {
  const info = sessionId ? registry.get(sessionId) : undefined
  if (!info) return 'no thread: nothing shown'
  // A reply still owed: the reply guard relays this text itself.
  if (owesChatReply(info.sessionId)) return 'not shown: a reply is owed'
  // The text was never written for a chat: a mention in it must not ping.
  const safe = defuseAt(text.trim())
  const body = `Latest from ${info.tmuxName} (not sent as a message):\n${safe.length > MAX_CHARS ? `${safe.slice(0, MAX_CHARS)}…` : safe}`
  const show = async () => {
    // Posted again, silently, so it is always the bottom message; the older one goes only once the new one is up.
    const old = posted.get(info.threadId) ?? []
    // Formatting can split it: every part is tracked, and one that cannot be deleted is tried again at the next post.
    const ids = await safeSend(info.threadId, body, { silent: true, unfurl: false })
    if (!ids.length) return
    const left: string[] = []
    for (const id of old) await gateway.delete(info.threadId, id).catch(err => {
      if (gateway.messageLost?.(err) === 'gone') return
      left.push(id); process.stderr.write(`daemon: latest status: could not delete ${id}: ${err}\n`)
    })
    posted.set(info.threadId, [...left, ...ids])
  }
  chains.set(info.threadId, (chains.get(info.threadId) ?? Promise.resolve()).then(show).catch(err => process.stderr.write(`daemon: latest status: ${err}\n`)))
  return 'queued'
}

/** Resolves once every queued post has run. For tests. */
export const _latestSettled = async (): Promise<void> => { await Promise.all(chains.values()) }
