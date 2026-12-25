// A web chat as the page reads it, put together when asked: each session the thread has had is read by its engine, and how each one
// ended is added from the thread's history.

import type { EngineAdapter, SessionChat } from '../engines/engine-adapter.js'
import type { ThreadSessionEntry } from '../sessions/registry.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import type { ChatResponse } from '../shared/web-api.js'

export type ChatRecord = Pick<ThreadSessionEntry, 'sessionId' | 'tmuxName' | 'engine' | 'claudeSessionId' | 'startedAt' | 'endedAt' | 'endedAs'> & {
  /** Asked for what it says in this chat, but not one of the chat's own sessions: nothing is noted when it can't be read. */
  visitor?: true
}

/** The sessions' messages as one chat, oldest first. A resumed session repeats earlier deliveries, so a message counts once, by id. */
function merge(chats: readonly SessionChat[]): ChatMessage[] {
  const byId = new Map<string, ChatMessage>()
  for (const chat of chats) for (const m of chat.messages) if (!byId.has(m.id)) byId.set(m.id, m)
  // After every message is in: a later session may have edited or deleted an earlier one's.
  for (const { id, text } of chats.flatMap(c => c.edits)) {
    const m = byId.get(id)
    if (m) byId.set(id, { ...m, text, edited: true })
  }
  for (const id of chats.flatMap(c => c.deletes)) byId.delete(id)
  const all = [...byId.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  // A status is old news once any conversation of the chat has said something later.
  const last = all.findLast(m => m.from.who === 'session')
  return all.filter(m => !m.latest || m === last)
}

/** `records`: the thread's sessions, oldest first, and any visitor. A session whose history can't be shown says so, so it never looks like an empty chat. */
export function chatOf(thread: string, records: readonly ChatRecord[], engineOf: (engine: ChatRecord['engine']) => Pick<EngineAdapter, 'chat'>, task?: ChatMessage): ChatResponse {
  const chats: SessionChat[] = task ? [{ messages: [task], edits: [], deletes: [] }] : []
  const notices: ChatResponse['notices'] = []
  const notice = (id: string, at: number, text: string) => notices.push({ id, at: new Date(at).toISOString(), text })
  // A resumed session is listed again under the same conversation, which is read once.
  const read = new Set<string>()
  for (const r of records) {
    if (!r.claudeSessionId || !read.has(r.claudeSessionId)) {
      const engine = engineOf(r.engine)
      const chat = engine.chat?.(r, thread)
      if (chat) chats.push(chat)
      // A session still running with no log yet has said nothing.
      else if (!r.visitor && (!engine.chat || r.endedAt != null)) notice(`unread-${r.sessionId}`, r.startedAt, engine.chat ? `the history of ${r.tmuxName} is gone` : `the history of ${r.tmuxName} can't be shown: hydra can't read ${r.engine} chats`)
    }
    if (r.claudeSessionId) read.add(r.claudeSessionId)
    if (r.endedAt != null) notice(`end-${r.sessionId}`, r.endedAt, `${r.tmuxName} ${r.endedAs ?? 'ended'}`)
  }
  return { messages: merge(chats), notices }
}
