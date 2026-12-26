// A web chat as the page reads it, put together when asked: each session the thread has had is read by its engine, and how each one
// ended is added from the thread's history.

import type { EngineAdapter, SessionChat } from '../engines/engine-adapter.js'
import type { ThreadSessionEntry } from '../sessions/registry.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import type { ChatResponse, PanelResponse } from '../shared/web-api.js'

export type ChatRecord = Pick<ThreadSessionEntry, 'sessionId' | 'tmuxName' | 'engine' | 'claudeSessionId' | 'startedAt' | 'endedAt' | 'endedAs'> & {
  /** Not one of the chat's own sessions: what it said is shown under its name, and nothing is noted when it can't be read. */
  visitor?: true
  /** Main's: its log talks in several chats. */
  main?: true
  /** A conversation the session has left (/clear): if its log is gone, that is said, whether or not the session runs. */
  past?: true
}

/** The sessions' messages as one chat, oldest first. A resumed session repeats earlier deliveries, so a message counts once, by id. */
function merge(chats: readonly SessionChat[]): ChatMessage[] {
  const byId = new Map<string, ChatMessage>()
  for (const chat of chats) for (const m of chat.messages) if (!byId.has(m.id)) byId.set(m.id, m)
  // After every message is in: a later session may have edited or deleted an earlier one's. A session's words only: nobody rewrites a person's.
  const own = (id: string) => byId.get(id)?.from.who === 'session'
  for (const { id, text } of chats.flatMap(c => c.edits)) if (own(id)) byId.set(id, { ...byId.get(id)!, text, edited: true })
  for (const id of chats.flatMap(c => c.deletes)) if (own(id)) byId.delete(id)
  const all = [...byId.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  // A status is old news once any conversation of the chat has said something later.
  const last = all.findLast(m => m.from.who === 'session')
  return all.filter(m => !m.latest || m === last)
}

/** `records`: the thread's sessions, oldest first, and any visitor. A session whose history can't be shown says so, so it never looks like an empty chat. */
export function chatOf(thread: string, records: readonly ChatRecord[], engineOf: (engine: ChatRecord['engine']) => Pick<EngineAdapter, 'chat'>, task?: ChatMessage, pending = new Map<string, ChatMessage>()): ChatResponse {
  const chats: SessionChat[] = []
  const visiting = new Map<string, string>()   // message id to the visitor who said it
  const supplied = new Set<string>()   // ids an earlier record already holds: a fork repeats its parent's
  const notices: ChatResponse['notices'] = []
  const notice = (id: string, at: number, text: string) => notices.push({ id, at: new Date(at).toISOString(), text })
  const activity = new Map<string, ChatResponse['activity'][number]>()
  // Only a conversation a session is in now can be at work: a crashed or left one reads as mid-turn for good.
  const live = new Set(records.filter(r => r.endedAt == null && !r.past).map(r => r.claudeSessionId))
  // A resumed session is listed again under the same conversation, which is read once.
  const read = new Set<string>()
  for (const r of records) {
    if (!r.claudeSessionId || !read.has(r.claudeSessionId)) {
      const engine = engineOf(r.engine)
      const chat = engine.chat?.(r, thread)
      if (chat) chats.push(chat)
      // A session still running with no log yet has said nothing.
      else if (!r.visitor && (!engine.chat || r.endedAt != null || r.past)) notice(`unread-${r.sessionId}-${r.claudeSessionId}`, r.startedAt, engine.chat ? `${r.past ? 'part of ' : ''}the history of ${r.tmuxName} is gone` : `the history of ${r.tmuxName} can't be shown: hydra can't read ${r.engine} chats`)
      // A visitor's work would read as the chat's own session's.
      // A fork repeats its parent's lines and may add to a stretch, under the same id: the longer one is kept.
      if (!r.visitor) for (const { running, ...a } of chat?.activity ?? []) if (a.to >= (activity.get(a.id)?.to ?? '')) activity.set(a.id, { ...a, ...(running && live.has(r.claudeSessionId) && { running }) })
      for (const m of chat?.messages ?? []) {
        if (r.visitor && m.from.who === 'session' && !supplied.has(m.id)) visiting.set(m.id, r.tmuxName)
        supplied.add(m.id)
      }
    }
    if (r.claudeSessionId) read.add(r.claudeSessionId)
    if (r.endedAt != null) notice(`end-${r.sessionId}`, r.endedAt, `${r.tmuxName} ${r.endedAs ?? 'ended'}`)
  }
  // A sent message is kept only until a log holds it.
  for (const id of supplied) pending.delete(id)
  const messages = merge([...chats, { messages: [...task ? [task] : [], ...pending.values()], edits: [], deletes: [] }])
  return { messages: messages.map(m => visiting.has(m.id) ? { ...m, from: { who: 'other', name: visiting.get(m.id)! } } : m), notices, activity: [...activity.values()].sort((a, b) => Date.parse(a.from) - Date.parse(b.from)) }
}

/** What the chat's own sessions said they were on, one after another. A fork or a resumed session repeats earlier lines, which come out once. */
export function stepsOf(thread: string, records: readonly ChatRecord[], engineOf: (engine: ChatRecord['engine']) => Pick<EngineAdapter, 'chat'>): Pick<PanelResponse, 'steps' | 'next' | 'waitsOn'> {
  const conversations = new Map(records.filter(r => !r.visitor).map(r => [r.claudeSessionId, r]))
  const said = [...conversations.values()].flatMap(r => engineOf(r.engine).chat?.(r, thread)?.said ?? []).sort((a, b) => a.at - b.at)
  const steps: PanelResponse['steps'] = []
  for (const { doing, at } of said) if (doing && doing !== steps.at(-1)?.text) steps.push({ text: doing, at })
  const last = said.at(-1)
  return { steps, ...(last?.next && { next: last.next, waitsOn: last.waitsOn }) }
}
