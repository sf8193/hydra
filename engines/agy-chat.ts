// The chat, read from agy's transcript, as claude-chat.ts reads a Claude log. hydra pastes each message into agy inside Claude's channel
// envelope (formatNotification), so who wrote it and in which chat are read exactly. A step names no tool call: each result follows its
// call's step, one to a call, in order.

import { latestStatusEnabled } from '../infra/hydra-config.js'
import { BRIDGE_MCP_SERVER_KEY } from '../infra/plugin-manifest.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import { activityOf, finished, stepOf, type Step } from './claude-activity.js'
import { closed, hydraCall, pasted, POSTS, statusAfter, wholeLines, type ToolInput } from './claude-chat.js'
import type { SaidProgress, SessionChat } from './engine-adapter.js'

type Args = Record<string, unknown> & { ServerName?: string; ToolName?: string; Arguments?: Record<string, unknown> }
type Line = { step_index?: number; type?: string; status?: string; created_at?: string; content?: string; tool_calls?: { name?: string; args?: Args }[] }
type Call = { id: string; step: Step | null; tool?: string; input: ToolInput; timer?: true }

/** hydra's envelopes in one input: a busy agy queues what is pasted and records several in one request. */
const ENVELOPES = /<channel source="hydra"(?: [\w-]+="[^"]*")*>\n[\s\S]*?\n<\/channel>/g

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
  if (name === 'schedule') return { ...made(name, {}), timer: true }
  return name === 'manage_task' ? { id, step: null, input: {} } : made(name, {})
}

/** Pure. `conversation` names a step's message: agy gives steps only their number. */
export function agyChatFrom(lines: readonly string[], conversation: string, chat: string, wakes = false): SessionChat {
  const out: SessionChat = { messages: [], edits: [], deletes: [] }
  const work = activityOf(chat, true)
  const said: SaidProgress[] = []
  let calls: Call[] = []
  let person = false, unanswered = false, replied = false, woken = false, posted = false
  /** agy is in a turn: `work` counts one only from its first step, and a timer's check may take none. */
  let open = false
  /** The task ids of the timers it set. */
  const timers = new Set<string>()
  let latest: ChatMessage | undefined
  for (const raw of lines) {
    let line: Line
    try { line = JSON.parse(raw) as Line } catch { continue }
    const at = line?.created_at
    if (!at) continue
    // A restarted agy numbers steps over again.
    const id = `agy-${conversation}-${line.step_index}-${at}`
    if (line.type === 'USER_INPUT') {
      // A pasted input starts with an envelope; one that only quotes one (a kickoff's task) is not a message.
      const delivered = !!line.content?.startsWith('<USER_REQUEST>\n<channel source="hydra"')
      const all = (delivered ? line.content!.match(ENVELOPES) ?? [] : []).flatMap((raw, i) => pasted(raw, `${id}-${i}`, at) ?? [])
      // Queued onto a turn under way, only a message of this chat moves the work.
      if (!work.running()) { work.start(at, (all.find(g => g.chat === chat) ?? all[0])?.chat); person = unanswered = replied = false }
      if (!open) { woken = delivered; posted = false }
      else if (all.some(g => g.chat === chat)) woken = true
      open = true
      if (!delivered && wakes) latest = undefined
      for (const got of all) {
        if (got.chat !== chat) continue
        work.cut(at)
        latest = undefined
        out.messages.push(got.message)
        if (got.person) person = unanswered = true
      }
    } else if (wakes && line.type === 'SYSTEM_MESSAGE' && !open) {
      open = true
      // Woken after its turn ended. A timer's check was asked by nobody; a finished task goes on with the turn before.
      person = unanswered = replied = posted = false
      if (timers.has(/ sender=(\S+)/.exec(line.content ?? '')?.[1] ?? '')) woken = false
    } else if (line.type === 'PLANNER_RESPONSE') {
      work.line(at)
      calls = (line.tool_calls ?? []).map((c, i) => call(`${id}-${i}`, c.name ?? '', c.args ?? {}))
      for (const c of calls) if (c.step) work.step(c.id, c.step, at)
      const text = line.content?.trim()
      if (calls.length || !text) continue
      open = false
      work.end()
      const answer: ChatMessage = { id, at, from: { who: 'session' }, text, files: [] }
      latest = statusAfter(latest, answer, { person, replied, posted, woken: woken && work.here(), wakes })
      if (unanswered) { work.cut(at); out.messages.push({ ...answer, unsent: true }); unanswered = false }
    } else if (line.type === 'GENERIC') {
      work.line(at)
      const c = calls.shift()
      if (line.status === 'CANCELED') open = false
      const timer = c?.timer && /task id: (\S+)/.exec(line.content ?? '')?.[1]
      if (timer) timers.add(timer)
      // A command left running has only this result: it is the call's, with nothing known yet.
      if (!c || line.status === 'RUNNING') continue
      const result = line.content ?? ''
      const failed = line.status !== 'DONE'
      if (c.step) finished(c.step, failed, result)
      if (!c.tool || failed) continue
      const { input, tool } = c
      if (wakes && (tool === 'reply' || POSTS.has(tool))) posted = true
      if (wakes && POSTS.has(tool) && work.here()) latest = undefined
      if (hydraCall({ out, said, chat, work }, tool, input, result, at, c.id)) {
        unanswered = false
        replied = true
        latest = undefined
      }
    }
  }
  return closed({ out, said, work }, latest)
}

export function readAgyChat(path: string, conversation: string, chat: string, visitor?: true): SessionChat | null {
  const lines = wholeLines(path)
  return lines && agyChatFrom(lines, conversation, chat, !visitor && latestStatusEnabled())
}
