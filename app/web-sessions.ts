// Who has spoken in a web thread: the sessions its history names, each under every conversation it has had, and main. Also the task the
// thread was started with, which no session's log holds as a message.

import { conversationsOf } from '../infra/conversations.js'
import { DEFAULT_SESSION_CHANNEL } from '../infra/config.js'
import { operatorIds } from '../sessions/access.js'
import { resolveEngine } from '../sessions/engine-instances.js'
import { mainTmux } from '../sessions/main.js'
import { registry, threadRegistry } from '../sessions/registry.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import type { ChatRecord } from './web-chat.js'

/** Every conversation of a session that is running (`tmuxName`) or has ended (no `tmuxName`: its name may be another's by now). */
function conversations(key: string, engine: ChatRecord['engine'], recorded: string | undefined, tmuxName?: string): string[] {
  return conversationsOf(key, recorded, tmuxName === undefined ? undefined : resolveEngine(engine).conversationNow?.({ tmuxName }))
}

const mainConversations = (): string[] => conversations('main', 'claude', undefined, mainTmux())

/** Notes what each running session's conversation is now. Run on a timer, so a /clear between two reads of a chat is not missed. */
export function noteConversations(): void {
  mainConversations()
  for (const s of registry.values()) conversations(s.sessionId, s.engine, s.claudeSessionId, s.tmuxName)
}

/** One record per conversation: only the last carries how the session ended. */
function expand(record: ChatRecord, ids: string[]): ChatRecord[] {
  return ids.length ? ids.map((claudeSessionId, i) => ({ ...record, claudeSessionId, ...(i < ids.length - 1 && { endedAt: undefined }) })) : [record]
}

/**
 * The sessions that may have spoken in a thread: its own, oldest first, and main, which is in no thread's history but gets a message
 * no session is there for, and answers it there. Main's own chat is main alone.
 */
export function sessionsOf(thread: string): ChatRecord[] {
  const main = expand({ sessionId: 'main', tmuxName: 'main', engine: 'claude', startedAt: 0 }, mainConversations())
  if (thread === DEFAULT_SESSION_CHANNEL) return main
  const own = (threadRegistry.get(thread)?.sessionHistory ?? []).flatMap(h =>
    expand(h, conversations(h.sessionId, h.engine, h.claudeSessionId, h.endedAt == null ? registry.get(h.sessionId)?.tmuxName : undefined)))
  return [...own, ...main.map(r => ({ ...r, visitor: true as const }))]
}

/** What the thread's first session was asked to do, as a message from whoever asked. A specialist's kickoff is nobody's words. */
export function taskOf(thread: string): ChatMessage | undefined {
  const meta = threadRegistry.get(thread)
  const first = meta?.sessionHistory[0]
  if (!first?.initiator || first.kickoffHash !== undefined || (first.originType !== 'spawn' && first.originType !== 'fork')) return undefined
  const from: ChatMessage['from'] = operatorIds().includes(first.initiator) ? { who: 'operator' } : { who: 'other', name: first.initiator }
  return { id: `task-${first.sessionId}`, at: new Date(first.startedAt).toISOString(), from, text: meta!.topic, files: [] }
}
