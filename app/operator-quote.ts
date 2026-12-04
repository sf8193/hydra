import { gateway } from '../infra/config.js'
import { engineProfile } from '../shared/engines/index.js'
import { operatorIds } from '../sessions/access.js'
import type { SessionInfo } from '../sessions/registry.js'
import { isRestrictedSession } from '../sessions/tool-surface.js'

/** What an operator wrote, as hydra read it from the chat: the words, their author and when. */
export type OperatorQuote = { operatorId: string; text: string; at: string }

/** How many links of one message hydra reads: each is a read of the chat. */
const LINKS_READ = 5

/**
 * The operator's words behind a link in a message one session sends another, or undefined. Hydra reads the linked message from the
 * sender's own thread and keeps it only if an operator wrote it, so the words are the operator's whatever the sender says they were.
 * Only a recipient whose instructions explain `operator_quote` gets one. A link that is not an operator's message is no quote, never an error.
 */
export async function operatorQuoteIn(text: string, sender: SessionInfo | undefined, to: SessionInfo): Promise<OperatorQuote | undefined> {
  if (!sender || isRestrictedSession(to.sessionId) || !to.engine || !engineProfile(to.engine).distrustsMidTurnChannel) return undefined
  let left = LINKS_READ
  for (const url of new Set(text.match(/https:\/\/[^\s<>()[\]"']+/g)?.map(u => u.replace(/[.,;:!?]+$/, '')))) {
    if (left-- <= 0) return undefined
    const m = await gateway.readLinkedMessage(url, sender.threadId)
    if (m && operatorIds().includes(m.authorId)) return { operatorId: m.authorId, text: m.content, at: m.createdAt.toISOString() }
  }
  return undefined
}
