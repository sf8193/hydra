import { gateway } from '../infra/config.js'
import { engineProfile } from '../shared/engines/index.js'
import { operatorIds } from '../sessions/access.js'
import type { SessionInfo } from '../sessions/registry.js'
import { isRestrictedSession } from '../sessions/tool-surface.js'

/** How many links of one message hydra reads: each is a read of the chat. */
const LINKS_READ = 5

/** How long a send waits for those reads. A slow chat gives no quote; it never holds the message. */
const READ_DEADLINE_MS = 2000

/**
 * The hydra fields for the operator's words behind a link in a message one session sends another, or none. Hydra reads each linked message
 * from the sender's own thread and keeps those an operator wrote with words in them, so the words are the operator's whatever the sender says
 * they were. When several qualify, the latest is kept: the recipient judges recency. Only a recipient whose instructions explain the fields
 * gets them. A link that is not an operator's message is no quote, never an error.
 */
export async function operatorQuoteMeta(text: string, sender: SessionInfo | undefined, to: SessionInfo): Promise<Record<string, string>> {
  if (!sender || isRestrictedSession(to.sessionId) || !to.engine || !engineProfile(to.engine).distrustsMidTurnChannel) return {}
  // A link as agents write it: bare, in backticks, bold or italic, in a markdown link or Slack's <url|label>; the marks around it are not part of it.
  const urls = [...new Set(text.match(/https:\/\/[^\s<>()[\]"'`|*~]+/g)?.map(u => u.replace(/[.,;:!?_]+$/, '')))].slice(0, LINKS_READ)
  const read = Promise.all(urls.map(url => gateway.readLinkedMessage(url, sender.threadId)))
  const found = await Promise.race([read, new Promise<undefined>(done => AbortSignal.timeout(READ_DEADLINE_MS).addEventListener('abort', () => done(undefined)))])
  const ops = (found ?? []).flatMap(m => m && m.content.trim() && operatorIds().includes(m.authorId) ? [m] : [])
  const m = ops.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0]
  return m ? { operator_id: m.authorId, operator_quote: m.content, operator_quote_at: m.createdAt.toISOString() } : {}
}
