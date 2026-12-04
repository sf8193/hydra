import { gateway } from '../infra/config.js'
import { operatorIds } from '../sessions/access.js'
import type { SessionInfo } from '../sessions/registry.js'

/** An operator's message a session cited by id, as hydra read it from the chat. */
export type OperatorRelay = { operatorId: string; text: string }

/** How many of the newest messages in the sender's thread a citation may reach. */
const REACH = 100

/**
 * The relay a `send_to_thread` cites with `operator_message`, or undefined when it cites none. The id is proof, not the sender's claim:
 * hydra reads the message from the sender's own thread and accepts it only if an operator wrote it. A message that is absent or
 * not the operator's refuses the whole send, so nothing is posted or delivered.
 */
export async function operatorRelayFor(
  messageId: string | undefined,
  sender: SessionInfo | undefined,
  to: { private: boolean; restricted: boolean },
): Promise<OperatorRelay | undefined> {
  if (!messageId) return undefined
  if (!sender) throw new Error('operator_message: only a session can cite an operator message')
  if (to.private) throw new Error('operator_message: a private send cannot carry one; leave visibility out')
  if (to.restricted) throw new Error('operator_message: a restricted session is not sent one')
  const found = (await gateway.fetchMessages(sender.threadId, REACH)).find(m => m.id === messageId)
  if (!found || !operatorIds().includes(found.authorId)) {
    throw new Error(`operator_message: ${messageId} is not an operator message among the last ${REACH} in your thread. Nothing was sent.`)
  }
  return { operatorId: found.authorId, text: found.content }
}

/** The block hydra appends to the delivered text: the operator's words as read from the chat, apart from the sender's own. */
export const relayBlock = (relay: OperatorRelay | undefined, senderName: string): string =>
  relay ? `\n\n[operator message, read by hydra from ${senderName}'s thread, written by ${relay.operatorId}: ${JSON.stringify(relay.text)}]` : ''
