import { gateway } from '../infra/config.js'
import { operatorIds } from '../sessions/access.js'
import type { SessionInfo } from '../sessions/registry.js'

/** An operator's message a session cited by id, as hydra read it from the chat. */
export type OperatorRelay = { operatorId: string; text: string }

/** How many messages of the sender's thread hydra reads when it looks for the cited one (the chat decides which 100). */
const REACH = 100

/**
 * The relay a `send_to_thread` cites with `operator_message`, or undefined when it cites none. The id is proof, not the sender's claim:
 * hydra reads the message from the sender's own thread and accepts it only if an operator wrote it. A message that is absent or
 * not the operator's refuses the whole send. Call it before the target is resolved or started, so a refused citation spawns and posts nothing.
 */
export async function operatorRelayFor(messageId: string | undefined, sender: SessionInfo | undefined, text: string, isPrivate: boolean): Promise<OperatorRelay | undefined> {
  if (!messageId) return undefined
  if (!sender) throw new Error('operator_message: only a session can cite an operator message')
  if (isPrivate) throw new Error('operator_message: a private send cannot carry one; leave visibility out')
  if (text.includes(BLOCK_OPEN)) throw new Error(`operator_message: your text contains "${BLOCK_OPEN}", which only hydra writes. Nothing was sent.`)
  const found = (await gateway.fetchMessages(sender.threadId, REACH)).find(m => m.id === messageId)
  if (!found || !operatorIds().includes(found.authorId)) {
    throw new Error(`operator_message: ${messageId} is not an operator message within the ${REACH} messages hydra reads in your thread. Nothing was sent.`)
  }
  return { operatorId: found.authorId, text: found.content }
}

/** What opens the block; a sender's text may not contain it, so the first block is the only one. */
const BLOCK_OPEN = '[operator message,'

/** The block hydra puts first in the delivered body: the operator's words as read from the chat, ahead of the sender's own text. */
export const relayBlock = (relay: OperatorRelay | undefined, senderName: string): string =>
  relay ? `${BLOCK_OPEN} read by hydra from ${senderName}'s thread, written by ${relay.operatorId}: ${JSON.stringify(relay.text)}]\n\n` : ''
