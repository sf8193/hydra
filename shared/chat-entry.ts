/** Who wrote a message, as the log shows it. */
export type ChatAuthor = { who: 'operator' } | { who: 'session' } | { who: 'other'; name: string }
export type ChatMessage = {
  /** Stable: the same message read twice, or from a later offset, has the same id. */
  id: string
  at: string            // ISO 8601, when it was sent
  from: ChatAuthor
  text: string
  files: string[]       // absolute paths
  edited?: true
  /** The session ended its turn with this and sent no reply: it never posted it itself. */
  unsent?: true
}
