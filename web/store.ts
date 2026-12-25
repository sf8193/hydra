// What the page knows of a chat, and how an event or a fresh read changes it. Pure.

import type { ChatMessage } from '../shared/chat-entry.js'
import type { ChatResponse, PageEvent } from '../shared/web-api.js'

export type Notice = { notice: true; id: string; at: string; text: string }
export type Entry = ChatMessage | Notice
/** `pending` holds the events that arrived while a read was out, so the read cannot undo them; null when none is out. */
export type Chat = { entries: Entry[]; pending: PageEvent[] | null; loaded: boolean }
export type Chats = Record<string, Chat>
/** A message this page sent. `key` goes with every try, so the server sends it once; `id` is known once it has. */
export type Outgoing = { key: string; thread: string; text: string; state: 'sending' | 'sent' | 'failed'; id?: string; error?: string }

/** By when it was sent: a message can be delivered after a later one. */
function place(entries: Entry[], entry: Entry): Entry[] {
  const at = entries.findIndex(e => e.id === entry.id)
  if (at >= 0) return entries.map((e, i) => i === at ? entry : e)
  const after = entries.findIndex(e => e.at > entry.at)
  return after < 0 ? [...entries, entry] : entries.toSpliced(after, 0, entry)
}

function change(entries: Entry[], event: PageEvent): Entry[] {
  switch (event.type) {
    case 'message': return place(entries, event.message)
    case 'notice': return place(entries, { notice: true, id: event.id, at: event.at, text: event.text })
    case 'edit': return entries.map(e => e.id === event.id ? { ...e, text: event.text, edited: true } : e)
    case 'delete': return entries.filter(e => e.id !== event.id)
    case 'board': case 'reread': return entries
  }
}

export const startLoad = (chat: Chat | undefined): Chat => ({ entries: chat?.entries ?? [], pending: [], loaded: chat?.loaded ?? false })

export const apply = (chat: Chat, event: PageEvent): Chat => ({ ...chat, entries: change(chat.entries, event), pending: chat.pending && [...chat.pending, event] })

/** The read replaces what was held, except live notices: hydra keeps none of those, so the page's copy is the only one. */
export function finishLoad(chat: Chat, { messages, notices }: ChatResponse): Chat {
  const kept = [...chat.entries.filter(e => 'notice' in e), ...notices.map(n => ({ ...n, notice: true as const }))].reduce(place, messages as Entry[])
  return { entries: (chat.pending ?? []).reduce(change, kept), pending: null, loaded: true }
}

/** The sends the chat does not show yet. */
export const unshown = (outbox: Outgoing[], thread: string, entries: Entry[]): Outgoing[] =>
  outbox.filter(o => o.thread === thread && !entries.some(e => e.id === o.id))
