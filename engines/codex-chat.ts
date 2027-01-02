// The chat, read from a Codex thread's rollout, as claude-chat.ts reads a Claude log. Who wrote what a session was sent is read only
// from the mark the adapter put on it (codex-mark.ts). Only the finished items are read (`item_completed`): the model-facing lines
// also hold what Codex itself injects.

import { BRIDGE_MCP_SERVER_KEY } from '../infra/plugin-manifest.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import { closingAfter, type ClosingTurn } from '../shared/closing-turn.js'
import { activityOf, finished, stepOf, type Step } from './claude-activity.js'
import { closed, hydraCall, isWake, messageOf, POSTS, textOf, wholeLines, type ToolInput } from './claude-chat.js'
import { readMark, unwrapBareMark } from './codex-mark.js'
import type { SaidProgress, SessionChat } from './engine-adapter.js'
import { cachedLogRead } from './log-cache.js'

type Item = {
  type?: string; id?: string; content?: { text?: unknown }[]
  server?: string; tool?: string; arguments?: Record<string, unknown>; status?: string; result?: { content?: { text?: unknown }[]; isError?: boolean }
  command?: unknown; parsed_cmd?: { type?: string; path?: unknown }[]; exit_code?: number
  changes?: Record<string, unknown>; path?: unknown; kind?: string; agent_path?: string
}
type Line = { timestamp?: string; type?: string; payload?: { type?: string; item?: Item } }

/** A kickoff, as hydra wraps it (shared/prompts/request.ts). What it was asked is the thread's task, which the chat already shows. */
const KICKOFF = '<hydra-prompt>'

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

/** Pure. Only the messages of `chat` come out, as for a Claude log: a session that visits another chat brings only what it said there. */
export function codexChatFrom(lines: readonly string[], chat: string): SessionChat {
  const out: SessionChat = { messages: [], edits: [], deletes: [] }
  const work = activityOf(chat, true)
  const said: SaidProgress[] = []
  // The turn so far.
  let person = false, unanswered = false, replied = false, posted = false
  /** Something said to this chat, or to none by name, started or joined the turn. */
  let woken = false
  /** All it was sent this turn is a wait's wake; undefined before anything was. */
  let wake: boolean | undefined
  let answer: ChatMessage | undefined, latest: ChatMessage | undefined
  let closing: ClosingTurn | undefined
  for (const raw of lines) {
    // Most of a rollout is reasoning and token counts, none of it read.
    if (!raw.includes('"event_msg"')) continue
    let line: Line
    try { line = JSON.parse(raw) as Line } catch { continue }
    const at = line?.timestamp
    if (line?.type !== 'event_msg' || !at) continue
    const event = line.payload?.type
    if (event === 'task_started') { work.start(at, undefined); person = unanswered = replied = posted = woken = false; answer = wake = undefined; continue }
    if (event === 'turn_aborted') {
      if (woken && work.here()) closing = closingAfter(closing, { id: `aborted-${at}`, at, text: '', interrupted: true })
      work.end(); continue
    }
    if (event === 'task_complete') {
      work.line(at)
      // A kickoff nobody is owed an answer to has no chat message to mark it.
      if (answer && woken && work.here()) closing = closingAfter(closing, { id: answer.id, at: answer.at, text: answer.text, ...(posted && { posted: true }), ...(wake && { timer: true }) })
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
      wake = (wake ?? true) && isWake(unwrapBareMark(text))
      // A kickoff with a task in it was asked by someone: an answer that was never sent is shown, in the chat the kickoff names.
      if (text.startsWith(KICKOFF)) { unanswered = text.includes('<request>') && text.includes(`chat_id="${chat}"`); woken = true; continue }
      // Bare text is hydra's own, or older than the mark: whose words it is can't be told, but it woke the session.
      const mark = readMark(text)
      if ((mark?.meta.chat_id ?? chat) === chat) woken = true
      const got = mark && messageOf(mark.meta, mark.text, item.id, at)
      if (got?.chat !== chat) continue
      work.cut(at)
      latest = closing = undefined
      out.messages.push(got.message)
      if (got.person) person = unanswered = true
    } else if (item.type === 'AgentMessage') {
      const text = textOf(item.content).trim()
      answer = text ? { id: item.id, at, from: { who: 'session' }, text, files: [] } : undefined
    } else {
      for (const call of calls(item)) {
        finished(call.step, call.failed, call.result)
        work.step(call.id, call.step, at)
      }
      if (item.type !== 'McpToolCall' || item.server !== 'hydra' || item.status === 'failed' || item.result?.isError) continue
      const tool = item.tool ?? '', input = (item.arguments ?? {}) as ToolInput
      if (POSTS.has(tool) || tool === 'reply') posted = true
      if (POSTS.has(tool) && work.here()) closing = undefined
      if (hydraCall({ out, said, chat, work }, tool, input, textOf(item.result?.content), at)) {
        unanswered = false
        replied = true
        closing = undefined
      }
    }
  }
  if (closing) out.closing = closing
  return closed({ out, said, work }, latest)
}

export function readCodexChat(path: string, chat: string): SessionChat | null {
  return cachedLogRead(path, chat, () => {
    const lines = wholeLines(path)
    return lines && codexChatFrom(lines, chat)
  })
}
