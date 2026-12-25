// Acts on a person's reaction in a session's thread: delivers it to that session when app/reactions.ts says so.
import { gateway } from '../infra/config.js'
import { currentHydraConfig } from '../infra/hydra-config.js'
import { registry, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { transport } from '../sessions/bridge-transport.js'
import { operatorIds, heardIn, channelAllowed } from '../sessions/access.js'
import type { ReactionEvent } from '../gateways/gateway.js'
import { gatewayProfile } from '../shared/gateways/index.js'
import { occupancy } from '../sessions/session-reachability.js'
import { occupied } from '../sessions/occupancy.js'
import { reserveUserIngress } from './user-ingress.js'
import { heldFor } from '../sessions/relaunch-hold.js'
import { noteHeard } from './recover-idle.js'
import { nowMs, nowDate } from '../shared/clock.js'
import { REACTION_META, ReactionLedger, messageFate, reactionFate, reactionsAt, reactionText, type ReadMessage } from './reactions.js'

/** The reactions taken up so far, so each is delivered once and one person cannot flood a session. */
const reactionLedger = new ReactionLedger()

const refused = (event: ReactionEvent, why: string): void => {
  process.stderr.write(`daemon: reaction ${event.emoji} by ${event.userId} on ${event.messageId} not delivered: ${why}\n`)
}

/**
 * A person's reaction in a session's thread, delivered to that session where the place hears reactions (`[places]` `reactions`).
 * The message it is on is read only once the reaction would otherwise go through: to tell whose it is and to quote its first line.
 * It goes straight to the session's channel, never typed into its terminal as a turn, and is not kept as the turn a login outage
 * would resend; it is owed no reply (the reply guard skips it, app/reply-guard.ts).
 */
export async function deliverReaction(event: ReactionEvent): Promise<void> {
  if (!gatewayProfile(gateway.platform).reactionsInThreads || !channelAllowed(event)) return
  const mode = reactionsAt(currentHydraConfig().places, gateway.platform, [event.channelId, event.parentChannelId])
  if (mode === 'off') return
  // Its session is being relaunched: the reaction waits for the new launch (or is dropped, with why, if none starts).
  const held = await heldFor({ threadId: event.channelId })
  if (held) return refused(event, held)
  const sessionId = registry.getByThread(event.channelId)
  const info = sessionId ? registry.get(sessionId) : undefined
  const mark = ReactionLedger.mark(event.messageId, event.emoji, event.userId)
  const operator = operatorIds().includes(event.userId)
  const fate = reactionFate<SessionInfo>({
    mode, held: info && occupied(occupancy(info)) ? info : undefined,
    heard: operator || threadRegistry.isSenderAllowed(event.channelId, event.userId) || heardIn(event, event.userId),
    seen: reactionLedger.seen(mark), recent: reactionLedger.recent(event.userId, nowMs()),
  })
  if (!fate.deliver) return refused(event, fate.why)
  reactionLedger.claim(mark)
  const message: ReadMessage = await gateway.fetchMessageById(event.channelId, event.messageId)
    .then(m => m ? { authorId: m.authorId, content: m.content } : { unread: 'it was not found' }, (err: unknown) => ({ unread: err instanceof Error ? err.message : String(err) }))
  const onMessage = messageFate(mode, message, gateway.botId)
  if (onMessage) { reactionLedger.release(mark); return refused(event, onMessage.why) }
  if ('unread' in message) process.stderr.write(`daemon: reaction ${event.emoji} on ${event.messageId} delivered without a quote: the message could not be read (${message.unread})\n`)
  reactionLedger.count(event.userId, nowMs())
  const session = fate.to
  noteHeard(session.threadId)
  const content = reactionText(event.emoji, 'unread' in message ? null : message.content, event.messageId)
  const meta: Record<string, string> = {
    chat_id: session.threadId, message_id: event.messageId, user: event.userName, user_id: event.userId,
    ...(operator && { operator: 'true' }), ts: nowDate().toISOString(), [REACTION_META]: event.emoji,
  }
  await reserveUserIngress(session.sessionId, async () => {
    transport.sendOrQueue(session.sessionId, { type: 'notification', content, allowPiggyback: true, deferUntilTurnComplete: true, meta })
  })
}
