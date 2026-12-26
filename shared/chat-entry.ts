/** Who wrote a message, as the log shows it. */
export type ChatAuthor = { who: 'operator' } | { who: 'session' } | { who: 'other'; name: string; /** A session writing to the chat's own, not someone answering here. */ toSession?: true }
export type ChatMessage = {
  /** Stable: the same message read twice, or from a later offset, has the same id. */
  id: string
  at: string            // ISO 8601, when it was sent
  from: ChatAuthor
  text: string
  files: string[]       // their names; a path as an engine's log has it, until the web server names them (infra/web-files.ts)
  edited?: true
  /** The session ended its turn with this and sent no reply: it never posted it itself. */
  unsent?: true
  /** Said after the session's reply, as the turn ended: status, not an answer. Only the newest in a chat is kept. */
  latest?: true
  /** A Claude session's message of a finished turn: the log line the turn ended on, where a fork of it can be cut. */
  cut?: string
  /** A command typed to hydra, which answers it itself: no session is waited for. */
  command?: true
}
