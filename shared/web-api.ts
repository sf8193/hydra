// What the web page and hydra say to each other, under /api. Writes are JSON; a refused request answers `{ error }` with a 4xx status.

import type { ChatMessage } from './chat-entry.js'
import type { HomeBoard } from './home-board.js'

/** GET /api/board */
export type BoardResponse = {
  board: HomeBoard
  /** The chat of each live session, and of each crashed one on `board.onYou`, by session id. */
  threads: Record<string, string>
  /** The operator's chat with main; empty until the gateway is up. */
  mainThread: string
}
/** POST /api/sessions */
/** `key` is the page's own: the same key again starts nothing and answers as the first did. */
export type SpawnRequest = { topic: string; key: string }
export type SpawnResponse = { threadId: string }
/**
 * GET /api/chats/:thread, oldest first. Live only, or different in history: a reply cut off by a crash; a reply past the gateway's message
 * limit (several ids live, one here); files sent with send_to_thread; and a message typed delivery pasted (HYDRA_TYPED_DELIVERY_MODE).
 */
export type ChatResponse = {
  /** `key`: the page's, on a message the page sent since the daemon started. */
  messages: (ChatMessage & { key?: string })[]
  /** How the thread's sessions ended, to be shown among the messages by `at`. */
  notices: { id: string; at: string; text: string }[]
  /** No session is running here, and writing brings it back, which can take tens of seconds. A `reread` says when this changes. */
  ended?: true
}
/** POST /api/sessions/:sessionId/fix. `shown`: the status the page showed, so a session that has moved on is left alone. */
export type FixRequest = { shown: string }
/** GET /api/ended?q=..., newest first, at most 50. */
export type EndedResponse = { sessions: { name: string; emoji: string; description: string; thread: string; endedAt: string }[] }
/** POST /api/chats/:thread/messages. `key` is the page's own: the same key again to that chat sends nothing and returns the first id. */
export type PostRequest = { key: string; text: string }
export type PostResponse = { id: string }
/** POST /api/sessions/:sessionId/fix. `shown`: the status the page showed, so a session that has moved on is left alone. 200 {} when started. */
export type FixRequest = { shown: string }
/** GET /api/ended?q=...: ended sessions of the last 30 days whose name or description holds `q`, newest first, at most 50. */
export type EndedResponse = { sessions: { name: string; emoji: string; description: string; thread: string; endedAt: string }[] }
export type ErrorResponse = { error: string }

/** GET /api/events, one per `data:` line. A message's id is the same here and in the chat, so the page keeps one of each. Nothing is kept: after a lost connection, read the board and the open chat again. */
export type PageEvent =
  | { type: 'board' }
  /** Read this chat again: it has text that only its log holds. */
  | { type: 'reread'; thread: string }
  /** `key`: the page's, on a message the page sent. */
  | { type: 'message'; thread: string; message: ChatMessage; key?: string }
  /** Hydra's own words (handed off, crashed, an alert), not a session's. */
  | { type: 'notice'; thread: string; id: string; at: string; text: string }
  | { type: 'edit'; thread: string; id: string; text: string }
  | { type: 'delete'; thread: string; id: string }
