// The chat, read from a Claude session's own log: hydra stores no copy of a message.
// In comes each channel delivery hydra made; out goes each reply, edit_message and delete_message that succeeded, and the last words
// of a turn that took a person's message in and sent no reply, which hydra posts for the session on Discord and Slack.

import { closeSync, fstatSync, openSync, readSync } from 'fs'
import type { ChatAuthor, ChatMessage } from '../shared/chat-entry.js'
import { endsTurn } from './conversation-forensics.js'

/** What new log lines say about the chat. `edits` and `deletes` name messages that may have been read earlier. */
export type ChatDelta = { messages: ChatMessage[]; edits: { id: string; text: string }[]; deletes: string[] }

type ToolInput = { chat_id?: string; text?: string; files?: string[]; message_id?: string }
type Call = { tool: 'reply' | 'edit_message' | 'delete_message'; input: ToolInput }
export type ChatReadState = Readonly<{
  /** The calls whose result is not in the log yet, by tool_use id: a call counts only once it succeeded. */
  calls?: Readonly<Record<string, Call>>
  /** A person wrote in the chat and no reply has gone to it since. */
  unanswered?: true
}>

/** The channel hydra delivers on. Only its own mark on a delivery makes a message the operator's. */
const CHANNEL = 'plugin:discord:discord'
const TOOL = /^mcp__plugin_discord_discord__(reply|edit_message|delete_message)$/
const HEADER = /^<channel ((?:[\w-]+="[^"]*"\s*)*)>\n/

type Block = { type?: string; id?: string; name?: string; input?: ToolInput; tool_use_id?: string; is_error?: boolean; content?: unknown; text?: string }
type Line = {
  type?: string; isSidechain?: boolean; uuid?: string; timestamp?: string
  origin?: { kind?: string; server?: string }
  attachment?: { type?: string; prompt?: unknown; origin?: { kind?: string; server?: string } }
  message?: { content?: unknown; stop_reason?: unknown }
  isApiErrorMessage?: boolean
}

const ENTITIES: Record<string, string> = { quot: '"', apos: "'", lt: '<', gt: '>', amp: '&' }
const unescape = (s: string): string => s.replace(/&(quot|apos|lt|gt|amp);/g, (_, e: string) => ENTITIES[e]!)

/** Who wrote a delivery, or null for what is not a chat message: a reaction, or hydra's own notice. */
function authorOf(meta: Record<string, string>): ChatAuthor | null {
  if (meta.reaction) return null
  if (meta.operator === 'true') return { who: 'operator' }
  if (meta.initiator?.startsWith('sends_to:')) return { who: 'other', name: meta.initiator.slice('sends_to:'.length) }
  if (!meta.user_id || meta.user_id === 'system' || !meta.user) return null
  return { who: 'other', name: meta.user }
}

/** A message delivered to the session: a user line between turns, a queued_command attachment mid-turn. `person`: no session wrote it. */
function received(line: Line): { message: ChatMessage; chat: string | undefined; person: boolean } | null {
  const attached = line.type === 'attachment' && line.attachment?.type === 'queued_command'
  const origin = attached ? line.attachment!.origin : line.type === 'user' ? line.origin : undefined
  const raw = attached ? line.attachment!.prompt : line.message?.content
  if (origin?.kind !== 'channel' || origin.server !== CHANNEL || typeof raw !== 'string') return null
  const head = HEADER.exec(raw)
  if (!head) return null
  const meta: Record<string, string> = Object.fromEntries([...head[1]!.matchAll(/([\w-]+)="([^"]*)"/g)].map(m => [m[1]!, unescape(m[2]!)]))
  const from = authorOf(meta)
  const id = meta.message_id || line.uuid
  const at = meta.ts || line.timestamp
  if (!from || !id || !at) return null
  const body = raw.slice(head[0].length).replace(/\n<\/channel>\s*$/, '')
  const files = meta.downloaded_files?.split('; ') ?? []
  // '(attachment)' is what hydra writes for a message that is only files.
  // As the mod's channelChats has it: only a person is owed an answer.
  const person = from.who === 'operator' || (!!meta.user_id && meta.user_id !== 'session')
  return { message: { id, at, from, text: files.length && body === '(attachment)' ? '' : body, files }, chat: meta.chat_id, person }
}

const textOf = (content: unknown): string =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.map((b: Block) => b?.text ?? '').join('') : ''

/**
 * Pure. One log can talk in several chats (main answers wherever it was asked), so only the messages of `chat` come out, by the chat a
 * delivery or a reply names. A delivery that names none of them (the Home spawn note to main names `home`) is in no chat. `state` is
 * `chat`'s own. Edits and deletes are not sorted: an id names one message.
 */
export function chatFrom(lines: readonly string[], state: ChatReadState, chat: string): { delta: ChatDelta; state: ChatReadState } {
  const delta: ChatDelta = { messages: [], edits: [], deletes: [] }
  const pending: Record<string, Call> = { ...state.calls }
  let unanswered = state.unanswered === true
  for (const raw of lines) {
    let line: Line
    try { line = JSON.parse(raw) as Line } catch { continue }
    if (!line || line.isSidechain) continue
    const got = received(line)
    if (got) {
      if (got.chat === chat) { delta.messages.push(got.message); unanswered ||= got.person }
      continue
    }
    if (line.type === 'user' && textOf(line.message?.content).startsWith('[Request interrupted')) { unanswered = false; continue }
    // Only these two types: an api-request-blob line repeats the calls of the turns before it.
    if ((line.type !== 'assistant' && line.type !== 'user') || !Array.isArray(line.message?.content)) continue
    const blocks = line.message.content as Block[]
    if (unanswered && line.type === 'assistant' && !line.isApiErrorMessage && line.uuid && line.timestamp && endsTurn(line.message.stop_reason, blocks.filter(b => b?.type === 'tool_use').length)) {
      const text = textOf(blocks.filter(b => b?.type === 'text')).trim()
      if (text) {
        delta.messages.push({ id: line.uuid, at: line.timestamp, from: { who: 'session' }, text, files: [], unsent: true })
        unanswered = false
      }
    }
    for (const block of blocks) {
      if (line.type === 'assistant' && block?.type === 'tool_use' && block.id) {
        const tool = TOOL.exec(block.name ?? '')?.[1] as Call['tool'] | undefined
        if (tool && block.input) pending[block.id] = { tool, input: block.input }
      } else if (line.type === 'user' && block?.type === 'tool_result' && block.tool_use_id) {
        const call = pending[block.tool_use_id]
        if (!call) continue
        delete pending[block.tool_use_id]
        if (block.is_error) continue
        const { tool, input } = call
        if (tool === 'reply') {
          // "sent (id: 1)" or "sent 2 parts (ids: 1, 2)": one message, under its first part's id.
          const id = /\(ids?: ([^,)\s]+)/.exec(textOf(block.content))?.[1]
          if (input.chat_id !== chat) continue
          unanswered = false
          if (id && line.timestamp) delta.messages.push({ id, at: line.timestamp, from: { who: 'session' }, text: input.text ?? '', files: Array.isArray(input.files) ? input.files : [] })
        } else if (input.message_id) {
          if (tool === 'delete_message') delta.deletes.push(input.message_id)
          else delta.edits.push({ id: input.message_id, text: input.text ?? '' })
        }
      }
    }
  }
  return { delta, state: { calls: pending, ...(unanswered && { unanswered }) } }
}

/**
 * Reads on from `offset` (bytes), whole lines only: a half-written last line waits for the next read.
 * Null when the file cannot be opened: Claude deletes old logs.
 */
export function readChat(path: string, from: { offset: number; state: ChatReadState }, chat: string): { delta: ChatDelta; offset: number; state: ChatReadState } | null {
  let fd: number
  try { fd = openSync(path, 'r') } catch { return null }
  try {
    const buf = Buffer.alloc(Math.max(0, fstatSync(fd).size - from.offset))
    const got = readSync(fd, buf, 0, buf.length, from.offset)
    const whole = buf.subarray(0, got).lastIndexOf(10) + 1
    return { ...chatFrom(buf.toString('utf8', 0, whole).split('\n'), from.state, chat), offset: from.offset + whole }
  } finally { closeSync(fd) }
}
