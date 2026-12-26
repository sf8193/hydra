// The chat, read from agy's transcript, as claude-chat.ts reads a Claude log. hydra pastes each message into agy inside Claude's channel
// envelope (formatNotification), so who wrote it and in which chat are read exactly. A step names no tool call: each result follows its
// call's step, one to a call, in order.

import { readFileSync } from 'fs'
import { BRIDGE_MCP_SERVER_KEY } from '../infra/plugin-manifest.js'
import { progressField } from '../shared/text.js'
import { PROGRESS_IGNORED } from '../shared/tool-args.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import { activityOf, finished, stepOf, type Step } from './claude-activity.js'
import { pasted } from './claude-chat.js'
import type { SaidProgress, SessionChat } from './engine-adapter.js'

type Args = Record<string, unknown> & { ServerName?: string; ToolName?: string; Arguments?: Record<string, unknown> }
type Line = { step_index?: number; type?: string; status?: string; created_at?: string; content?: string; tool_calls?: { name?: string; args?: Args }[] }
type Call = { id: string; step: Step | null; tool?: string; input: { chat_id?: string; text?: string; files?: unknown; message_id?: string; progress?: { in_flight?: unknown } | null } }

const REQUEST = /<USER_REQUEST>\n([\s\S]*?)\n<\/USER_REQUEST>/

/** A tool call as claude-activity names it; `tool` is set for hydra's own. */
function call(id: string, name: string, args: Args): Call {
  const made = (as: string, input: Record<string, unknown>): Call => ({ id, step: stepOf(as, input), input: {} })
  if (name === 'run_command') return made('Bash', { command: args.CommandLine, description: args.toolSummary })
  if (name === 'edit_file' || name === 'write_file') return made('Edit', { file_path: args.Path })
  if (name === 'read_file') {
    // agy reads a tool's description before calling it: not work.
    return String(args.Path).includes('/antigravity-cli/mcp/') ? { id, step: null, input: {} } : made('Read', { file_path: args.Path })
  }
  if (name === 'call_mcp_tool') {
    const hydra = args.ServerName === 'hydra'
    const server = hydra ? BRIDGE_MCP_SERVER_KEY.replaceAll(':', '_') : args.ServerName
    return { ...made(`mcp__${server}__${args.ToolName}`, args.Arguments ?? {}), ...(hydra && { tool: args.ToolName, input: args.Arguments ?? {} }) }
  }
  if (name === 'invoke_subagent') return made('Agent', { description: args.toolSummary })
  return name === 'manage_task' ? { id, step: null, input: {} } : made(name, {})
}

/** Pure. `conversation` names a step's message: agy gives steps only their number. */
export function agyChatFrom(lines: readonly string[], conversation: string, chat: string): SessionChat {
  const out: SessionChat = { messages: [], edits: [], deletes: [] }
  const work = activityOf(chat, true)
  const said: SaidProgress[] = []
  let calls: Call[] = []
  let person = false, unanswered = false, replied = false
  let latest: ChatMessage | undefined
  for (const raw of lines) {
    let line: Line
    try { line = JSON.parse(raw) as Line } catch { continue }
    const at = line?.created_at
    if (!at) continue
    const id = `agy-${conversation}-${line.step_index}`
    if (line.type === 'USER_INPUT') {
      const got = pasted(REQUEST.exec(line.content ?? '')?.[1] ?? '', id, at)
      // Queued onto a turn under way, only a message of this chat moves the work.
      if (!work.running()) { work.start(at, got?.chat); person = unanswered = replied = false }
      if (got?.chat !== chat) continue
      work.cut(at)
      latest = undefined
      out.messages.push(got.message)
      if (got.person) person = unanswered = true
    } else if (line.type === 'PLANNER_RESPONSE') {
      work.line(at)
      calls = (line.tool_calls ?? []).map((c, i) => call(`${id}-${i}`, c.name ?? '', c.args ?? {}))
      for (const c of calls) if (c.step) work.step(c.id, c.step, at)
      const text = line.content?.trim()
      if (calls.length || !text) continue
      work.end()
      const answer: ChatMessage = { id, at, from: { who: 'session' }, text, files: [] }
      latest = person && replied ? { ...answer, latest: true } : undefined
      if (unanswered) { work.cut(at); out.messages.push({ ...answer, unsent: true }); unanswered = false }
    } else if (line.type === 'GENERIC' && line.status !== 'RUNNING') {
      work.line(at)
      const c = calls.shift()
      if (!c) continue
      const result = line.content ?? ''
      const failed = line.status === 'ERROR'
      if (c.step) finished(c.step, failed, result)
      if (!c.tool || failed) continue
      const { input, tool } = c
      const doing = progressField(input.progress?.in_flight)
      if (doing && (tool === 'set_progress' ? work.here() : tool === 'reply' && input.chat_id === chat) && !result.includes(PROGRESS_IGNORED)) said.push({ at: Date.parse(at), doing })
      if (tool === 'reply') {
        if (input.chat_id) work.replied(input.chat_id)
        if (input.chat_id !== chat) continue
        unanswered = false
        replied = true
        latest = undefined
        work.cut(at)
        out.messages.push({ id: /\(ids?: ([^,)\s]+)/.exec(result)?.[1] ?? c.id, at, from: { who: 'session' }, text: input.text ?? '', files: Array.isArray(input.files) ? input.files as string[] : [] })
      } else if (input.message_id && tool === 'delete_message') out.deletes.push(input.message_id)
      else if (input.message_id && tool === 'edit_message') out.edits.push({ id: input.message_id, text: input.text ?? '' })
    }
  }
  if (latest) out.messages.push(latest)
  const activity = work.result(latest?.at)
  if (activity.length) out.activity = activity
  if (said.length) out.said = said
  return out
}

/** Whole lines only: a half-written last line waits for the next read. Null when the file cannot be opened. */
export function readAgyChat(path: string, conversation: string, chat: string): SessionChat | null {
  let text: string
  try { text = readFileSync(path, 'utf8') } catch { return null }
  return agyChatFrom(text.slice(0, text.lastIndexOf('\n') + 1).split('\n'), conversation, chat)
}
