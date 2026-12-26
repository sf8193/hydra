// The chat, read from a Codex thread's rollout, as claude-chat.ts reads a Claude log. A rollout marks no sender and no chat on what a
// session was sent: the words are what hydra typed or queued, so who wrote them is read from how hydra wraps them. Only the finished
// items are read (`item_completed`): the model-facing lines also hold what Codex itself injects.

import { readFileSync } from 'fs'
import { BRIDGE_MCP_SERVER_KEY } from '../infra/plugin-manifest.js'
import { progressField } from '../shared/text.js'
import { PROGRESS_IGNORED } from '../shared/tool-args.js'
import type { ChatAuthor, ChatMessage } from '../shared/chat-entry.js'
import { activityOf, finished, stepOf, type Step } from './claude-activity.js'
import type { SaidProgress, SessionChat } from './engine-adapter.js'

type Item = {
  type?: string; id?: string; content?: { text?: unknown }[]
  server?: string; tool?: string; arguments?: Record<string, unknown>; status?: string; result?: { content?: { text?: unknown }[]; isError?: boolean }
  command?: unknown; parsed_cmd?: { type?: string; path?: unknown }[]; exit_code?: number
  changes?: Record<string, unknown>; path?: unknown; kind?: string; agent_path?: string
}
type Line = { timestamp?: string; type?: string; payload?: { type?: string; item?: Item } }

const textOf = (content: unknown): string =>
  Array.isArray(content) ? content.map((b: { text?: unknown }) => (typeof b?.text === 'string' ? b.text : '')).join('') : ''

/** What hydra says on its own account. */
const NOTICE = /^\[(system|PR Feedback|Delegated Build|Adversarial Review)\b/
/** A kickoff, as hydra wraps it (shared/prompts/request.ts). What it was asked is the thread's task, which the chat already shows. */
const KICKOFF = '<hydra-prompt>'
/** A message from another session (bridge-dispatch.ts, send_to_thread). */
const FROM_SESSION = /^\[(?:private )?(?:progress|question|result) from ([\w-]+)(?: · [^\n]*?)?\] /
const ANSWER_HOW = /\nRespond via send_to_thread\(target="[^\n]*\)\.$/
const ATTACHED = /\n\n\[attachments: ([^\n]*)\]$/
/** Last of all, on a message with files (codex-engine-adapter.ts). */
export const messageIdLine = (id: string): string => `\n\n[message id: ${id}]`
const MESSAGE_ID = /\n\n\[message id: ([\w-]+)\]$/
const REPLYING = /\n\n\[in reply to [^\n]*\]$/
/** Ahead of a message: the PR notices kept back to ride with it (sessions/codex-piggyback.ts). */
const RIDDEN = /^\[PR Feedback\][\s\S]*\n\n---\n\n/

/** Who wrote what the session was sent, and their words without hydra's wrapping; null for hydra's own notices. */
function received(sent: string): { id?: string; from: ChatAuthor; text: string; files: string[] } | null {
  const id = MESSAGE_ID.exec(sent)?.[1]
  let text = sent.replace(MESSAGE_ID, '').replace(RIDDEN, '')
  if (NOTICE.test(text)) return null
  const files = ATTACHED.exec(text)?.[1]!.split('; ') ?? []
  text = text.replace(ATTACHED, '').replace(REPLYING, '')
  const session = FROM_SESSION.exec(text)
  if (session) return { ...(id && { id }), from: { who: 'other', name: session[1]! }, text: text.slice(session[0].length).replace(ANSWER_HOW, ''), files }
  return { ...(id && { id }), from: { who: 'operator' }, text: text === '(attachment)' && files.length ? '' : text, files }
}

/** The tool calls one finished item stands for, as claude-activity names them. */
function calls(item: Item): { id: string; step: Step; failed: boolean; result: string }[] {
  const one = (name: string, input: Record<string, unknown>, failed: boolean, result = '', id = item.id!) => {
    const step = stepOf(name, input)
    return step ? [{ id, step, failed, result }] : []
  }
  const failed = item.status === 'failed'
  switch (item.type) {
    case 'CommandExecution': {
      const read = item.parsed_cmd?.length === 1 && item.parsed_cmd[0]!.type === 'read' ? item.parsed_cmd[0]!.path : undefined
      return read !== undefined ? one('Read', { file_path: read }, failed) : one('Bash', { command: Array.isArray(item.command) ? item.command.at(-1) : item.command }, failed)
    }
    case 'FileChange': return Object.keys(item.changes ?? {}).flatMap((file_path, i) => one('Edit', { file_path }, failed, '', `${item.id}-${i}`))
    case 'McpToolCall': {
      const server = item.server === 'hydra' ? BRIDGE_MCP_SERVER_KEY.replaceAll(':', '_') : item.server
      return one(`mcp__${server}__${item.tool}`, item.arguments ?? {}, failed || !!item.result?.isError, textOf(item.result?.content))
    }
    case 'ImageView': return one('Read', { file_path: String(item.path ?? '').replace(/^file:\/\//, '') }, false)
    case 'SubAgentActivity': return item.kind === 'started' ? one('Agent', { description: item.agent_path }, false) : []
    case 'Extension': return item.kind === 'web.search' ? one('WebSearch', {}, false) : []
    default: return []
  }
}

/** Pure. A Codex session has one chat, its own thread's: `chat` only sorts out replies and steps sent elsewhere. */
export function codexChatFrom(lines: readonly string[], chat: string): SessionChat {
  const out: SessionChat = { messages: [], edits: [], deletes: [] }
  const work = activityOf(chat, true)
  const said: SaidProgress[] = []
  // The turn so far.
  let person = false, unanswered = false, replied = false
  let answer: ChatMessage | undefined, latest: ChatMessage | undefined
  for (const raw of lines) {
    // Most of a rollout is reasoning and token counts, none of it read.
    if (!raw.includes('"event_msg"')) continue
    let line: Line
    try { line = JSON.parse(raw) as Line } catch { continue }
    const at = line?.timestamp
    if (line?.type !== 'event_msg' || !at) continue
    const event = line.payload?.type
    if (event === 'task_started') { work.start(at, undefined); person = unanswered = replied = false; answer = undefined; continue }
    if (event === 'turn_aborted') { work.end(); continue }
    if (event === 'task_complete') {
      work.line(at)
      work.end()
      latest = answer && person && replied ? { ...answer, latest: true } : undefined
      if (answer && unanswered) { work.cut(answer.at); out.messages.push({ ...answer, unsent: true }) }
      continue
    }
    const item = event === 'item_completed' ? line.payload!.item : undefined
    if (!item?.id) continue
    work.line(at)
    if (item.type === 'UserMessage') {
      const text = textOf(item.content)
      // A kickoff with a task in it was asked by someone: an answer that was never sent is shown.
      if (text.startsWith(KICKOFF)) { unanswered = text.includes('<request>'); continue }
      const got = received(text)
      if (!got) continue
      work.cut(at)
      latest = undefined
      out.messages.push({ id: item.id, at, ...got })
      person = unanswered = true
    } else if (item.type === 'AgentMessage') {
      const text = textOf(item.content).trim()
      answer = text ? { id: item.id, at, from: { who: 'session' }, text, files: [] } : undefined
    } else {
      for (const call of calls(item)) {
        finished(call.step, call.failed, call.result)
        work.step(call.id, call.step, at)
      }
      if (item.type !== 'McpToolCall' || item.server !== 'hydra' || item.status === 'failed' || item.result?.isError) continue
      const input = (item.arguments ?? {}) as { chat_id?: string; text?: string; files?: unknown; message_id?: string; progress?: { in_flight?: unknown } | null }
      const result = textOf(item.result?.content)
      const doing = progressField(input.progress?.in_flight)
      if (doing && (item.tool === 'set_progress' ? work.here() : item.tool === 'reply' && input.chat_id === chat) && !result.includes(PROGRESS_IGNORED)) said.push({ at: Date.parse(at), doing })
      if (item.tool === 'reply') {
        if (input.chat_id) work.replied(input.chat_id)
        if (input.chat_id !== chat) continue
        unanswered = false
        replied = true
        work.cut(at)
        const id = /\(ids?: ([^,)\s]+)/.exec(result)?.[1]
        if (id) out.messages.push({ id, at, from: { who: 'session' }, text: input.text ?? '', files: Array.isArray(input.files) ? input.files as string[] : [] })
      } else if (input.message_id && item.tool === 'delete_message') out.deletes.push(input.message_id)
      else if (input.message_id && item.tool === 'edit_message') out.edits.push({ id: input.message_id, text: input.text ?? '' })
    }
  }
  if (latest) out.messages.push(latest)
  const activity = work.result(latest?.at)
  if (activity.length) out.activity = activity
  if (said.length) out.said = said
  return out
}

/** Whole lines only: a half-written last line waits for the next read. Null when the file cannot be opened. */
export function readCodexChat(path: string, chat: string): SessionChat | null {
  let text: string
  try { text = readFileSync(path, 'utf8') } catch { return null }
  return codexChatFrom(text.slice(0, text.lastIndexOf('\n') + 1).split('\n'), chat)
}
