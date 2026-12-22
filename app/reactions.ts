// A person's emoji on a message in a session's thread reaches that session, where the place says so (`[places]` `reactions`).
//
// `reactionFate` and `messageFate` decide, over facts app/reaction-delivery.ts gathers, and that module delivers. A reaction is a small
// message from its person: it is heard where a message from them would be, it never starts or revives a session, and it is owed no reply.
// The Slack connector decides its own (connectors/slack/intake.ts): it holds conversations, not session threads.

import { optionsAt, type ChatPlatform, type PlaceOptions } from '../config/types.js'
import { placesFor } from '../shared/link-previews.js'

export type ReactionsMode = PlaceOptions['reactions']

/** The meta key a delivered reaction carries, with its emoji: what the reply guard reads to arm nothing for it. */
export const REACTION_META = 'reaction'

/** One person may have this many reactions delivered in ten minutes; past it a reaction is logged, not delivered (as on Slack). */
export const MAX_REACTIONS_PER_10_MIN = 30
const WINDOW_MS = 10 * 60_000
/** How many delivered reactions are remembered, so each is delivered once. */
const MARKS_KEEP = 2000

/** What hydra.toml says of reactions where a message is: the thread's own place first, then its channel's; none is `off`. */
export function reactionsAt(places: Readonly<Record<string, PlaceOptions>>, platform: ChatPlatform, ids: readonly (string | null)[]): ReactionsMode {
  return optionsAt(places, placesFor(platform, ids.filter((id): id is string => !!id)))?.reactions ?? 'off'
}

export type ReactionFacts<S> = {
  mode: ReactionsMode
  /** The live session that holds the thread the message is in, if one does. */
  held: S | undefined
  /** Whether the person is heard in that thread: the operator, a person the channel allows, or a stranger the thread admitted. */
  heard: boolean
  /** Delivered before: the same person, emoji and message. */
  seen: boolean
  /** How many of the person's reactions were delivered in the last ten minutes. */
  recent: number
}

export type Refusal = { deliver: false; why: string }

/** Whether a reaction goes on to its session, before the message it is on is read: the session it would reach, or why not. */
export function reactionFate<S>(f: ReactionFacts<S>): { deliver: true; to: S } | Refusal {
  if (f.mode === 'off') return { deliver: false, why: 'the place does not hear reactions' }
  if (!f.held) return { deliver: false, why: 'no live session holds this thread' }
  if (!f.heard) return { deliver: false, why: 'the person is not heard here' }
  if (f.seen) return { deliver: false, why: 'already delivered' }
  if (f.recent >= MAX_REACTIONS_PER_10_MIN) return { deliver: false, why: `the person reacted ${f.recent} times in 10 minutes (${MAX_REACTIONS_PER_10_MIN} at most)` }
  return { deliver: true, to: f.held }
}

/** The message as read: its author, or why it could not be read. */
export type ReadMessage = { authorId: string; content: string } | { unread: string }

/** Whether the message a reaction is on lets it through: `bot-messages` takes only hydra's own, which it must have read to know. */
export function messageFate(mode: ReactionsMode, message: ReadMessage, botId: string | null): Refusal | undefined {
  if (mode !== 'bot-messages') return undefined
  if ('unread' in message) return { deliver: false, why: `the message could not be read to tell whether it is hydra's (${message.unread})` }
  if (botId === null || message.authorId !== botId) return { deliver: false, why: 'the message is not hydra\'s, and the place hears reactions on its messages only' }
  return undefined
}

/**
 * What the session reads: the emoji, and the first line of the message it is on, so it knows which step it marks. A Discord subtext
 * line (`-# `, a byline or a quiet notice) is not that line.
 */
export function reactionText(emoji: string, messageText: string | null, messageId: string): string {
  const line = messageText?.split('\n').map(l => l.trim()).find(l => l && !l.startsWith('-# '))
  if (!line) return `reacted ${emoji} to message ${messageId}`
  return `reacted ${emoji} to "${line.length > 120 ? `${line.slice(0, 119)}…` : line}"`
}

/** Which reactions were taken up, and when each person's were delivered: what `reactionFate` reads as `seen` and `recent`. In memory, so a restart forgets it. */
export class ReactionLedger {
  private readonly marks = new Set<string>()
  private readonly times = new Map<string, number[]>()

  static mark(messageId: string, emoji: string, userId: string): string { return `${messageId}:${emoji}:${userId}` }

  seen(mark: string): boolean { return this.marks.has(mark) }

  recent(userId: string, now: number): number {
    const kept = (this.times.get(userId) ?? []).filter(t => now - t < WINDOW_MS)
    this.times.set(userId, kept)
    return kept.length
  }

  /** Taken before the message is read, so a twin of this reaction that arrives meanwhile is `seen`. */
  claim(mark: string): void {
    this.marks.add(mark)
    if (this.marks.size > MARKS_KEEP) this.marks.delete(this.marks.values().next().value!)
  }

  /** Given back when the message turns it away, so it may count once the place hears it. */
  release(mark: string): void { this.marks.delete(mark) }

  /** Counted when it is delivered. */
  count(userId: string, now: number): void {
    this.times.set(userId, [...(this.times.get(userId) ?? []), now])
  }
}
