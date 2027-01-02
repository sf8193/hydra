// The chat, read from a Claude session's own log: hydra stores no copy of a message.
// In comes each channel delivery hydra made; out goes each reply, edit_message and delete_message that succeeded, and the last words
// of a turn a person started: one that sent no reply is the answer (`unsent`), and more said after a reply is the `latest` status.
// `closing` is the last ended turn's words as facts, which `[threads] latest_status` decides on (shared/closing-turn.ts).

import { errorWords } from '../shared/stop-error.js'
import { readFileSync } from 'fs'
import { BRIDGE_MCP_SERVER_KEY } from '../infra/plugin-manifest.js'
import { progressField } from '../shared/text.js'
import { PROGRESS_IGNORED } from '../shared/tool-args.js'
import type { ChatAuthor, ChatMessage } from '../shared/chat-entry.js'
import { closingAfter, type ClosingTurn } from '../shared/closing-turn.js'
import { isWakeText } from '../shared/waits.js'
import { activityOf, finished, inChat, stepOf, type ChatIds, type Step } from './claude-activity.js'
import { isQueuedPrompt, TIMER_WAKEUP_SOURCES } from './claude-transcript.js'
import { endsTurn } from './conversation-forensics.js'
import type { SaidProgress, SessionChat } from './engine-adapter.js'
import { cachedLogRead } from './log-cache.js'

export type ToolInput = Record<string, unknown> & { chat_id?: string; text?: string; files?: string[]; message_id?: string; progress?: { in_flight?: unknown } | null }
type Call = { tool: string; input: ToolInput }
/** The channel hydra delivers on. Only its own mark on a delivery makes a message the operator's. */
const CHANNEL = BRIDGE_MCP_SERVER_KEY
const TOOL = new RegExp(`^mcp__${BRIDGE_MCP_SERVER_KEY.replaceAll(':', '_')}__(reply|edit_message|delete_message|set_progress|decision|act_and_report|advance)$`)
/** A slash command's own lines, `/compact`'s too: nobody wrote to the session. A skill's starts `<command-message>` and is typed. */
const COMMAND = /^<(command-name|local-command-)/
/** Tools besides `reply` that post to the thread. */
export const POSTS: ReadonlySet<string> = new Set(['decision', 'act_and_report', 'advance'])
const HEADER = /^<channel ((?:[\w-]+="[^"]*"\s*)*)>\n/

type Block = { type?: string; id?: string; name?: string; input?: ToolInput; tool_use_id?: string; is_error?: boolean; content?: unknown; text?: string }
type Line = {
  type?: string; isSidechain?: boolean; isMeta?: boolean; isCompactSummary?: boolean; uuid?: string; timestamp?: string
  origin?: { kind?: string; server?: string }
  attachment?: { type?: string; prompt?: unknown; commandMode?: string; isMeta?: boolean; origin?: { kind?: string; server?: string } }
  wakeupSource?: string
  message?: { content?: unknown; stop_reason?: unknown }
  isApiErrorMessage?: boolean
}

const ENTITIES: Record<string, string> = { quot: '"', apos: "'", lt: '<', gt: '>', amp: '&' }
const unescape = (s: string): string => s.replace(/&(quot|apos|lt|gt|amp);/g, (_, e: string) => ENTITIES[e]!)

/** Who wrote a delivery, or null for what is not a chat message: a reaction, or hydra's own notice. */
function authorOf(meta: Record<string, string>): ChatAuthor | null {
  if (meta.reaction) return null
  if (meta.operator === 'true') return { who: 'operator' }
  if (meta.initiator?.startsWith('sends_to:')) return { who: 'other', name: meta.initiator.slice('sends_to:'.length), toSession: true }
  if (!meta.user_id || meta.user_id === 'system' || !meta.user) return null
  return { who: 'other', name: meta.user, ...(meta.user_id === 'session' && { toSession: true as const }) }
}

export const attributes = (head: string): Record<string, string> => Object.fromEntries([...head.matchAll(/([\w-]+)="([^"]*)"/g)].map(m => [m[1]!, unescape(m[2]!)]))

/** hydra's delivery on this line, parsed; null for any other line. */
function delivery(line: Line): { meta: Record<string, string>; raw: string; head: string } | null {
  const attached = line.type === 'attachment' && line.attachment?.type === 'queued_command'
  const origin = attached ? line.attachment!.origin : line.type === 'user' ? line.origin : undefined
  const raw = attached ? line.attachment!.prompt : line.message?.content
  if (origin?.kind !== 'channel' || origin.server !== CHANNEL || typeof raw !== 'string') return null
  const head = HEADER.exec(raw)
  return head && { meta: attributes(head[1]!), raw, head: head[0] }
}

/** A message delivered to the session: a user line between turns, a queued_command attachment mid-turn. */
const received = (line: Line, got: ReturnType<typeof delivery>) =>
  got && messageOf(got.meta, got.raw.slice(got.head.length).replace(/\n<\/channel>\s*$/, ''), line.uuid, line.timestamp)

/** A delivery's words as a chat message; null for one nobody wrote. `person`: no session wrote it. */
export function messageOf(meta: Record<string, string>, body: string, fallbackId: string | undefined, fallbackAt: string | undefined): { message: ChatMessage; chat: string | undefined; person: boolean } | null {
  const from = authorOf(meta)
  const id = meta.message_id || fallbackId
  const at = meta.ts || fallbackAt
  if (!from || !id || !at) return null
  const files = meta.downloaded_files?.split('; ') ?? []
  // As the mod's channelChats has it: only a person is owed an answer.
  const person = from.who === 'operator' || (!!meta.user_id && meta.user_id !== 'session')
  // '(attachment)' is what hydra writes for a message that is only files.
  return { message: { id, at, from, text: files.length && body === '(attachment)' ? '' : body, files }, chat: meta.chat_id, person }
}

/** A message hydra pasted into a session that has no channel: the same envelope, read the same way. */
export function pasted(raw: string, id: string, at: string): ReturnType<typeof received> {
  if (!raw.startsWith('<channel source="hydra"')) return null
  const head = HEADER.exec(raw)
  return head && received({ uuid: id, timestamp: at }, { meta: attributes(head[1]!), raw, head: head[0] })
}

/** Hydra waking the session for a wait of its thread, as a log holds it: in the channel envelope, or bare where the engine has none (Codex). Never another's words. */
export function isWake(raw: string): boolean {
  const head = HEADER.exec(raw)
  return head ? !authorOf(attributes(head[1]!)) && isWakeText(raw.slice(head[0].length)) : isWakeText(raw)
}

export const textOf = (content: unknown): string =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.map((b: Block) => b?.text ?? '').join('') : ''

type Sorting = { out: SessionChat; said: SaidProgress[]; chat: ChatIds; work: ReturnType<typeof activityOf> }

/** What one of hydra's own calls that succeeded did to `chat`. `id`: the reply's, when its result names none. True: it was a reply here. */
export function hydraCall({ out, said, chat, work }: Sorting, tool: string, input: ToolInput, result: string, at: string, id?: string): boolean {
  const doing = progressField(input.now ?? input.progress?.in_flight)
  if (doing && (tool === 'set_progress' ? work.here() : tool === 'reply' && inChat(chat, input.chat_id)) && !result.includes(PROGRESS_IGNORED)) said.push({ at: Date.parse(at), doing })
  if (tool === 'reply') {
    if (input.chat_id) work.replied(input.chat_id)
    if (!inChat(chat, input.chat_id)) return false
    work.cut(at)
    // "sent (id: 1)" or "sent 2 parts (ids: 1, 2)": one message, under its first part's id.
    const sent = /\(ids?: ([^,)\s]+)/.exec(result)?.[1] ?? id
    if (sent && at) out.messages.push({ id: sent, at, from: { who: 'session' }, text: input.text ?? '', files: Array.isArray(input.files) ? input.files : [] })
    return true
  }
  if (input.message_id && tool === 'delete_message') out.deletes.push(input.message_id)
  else if (input.message_id && tool === 'edit_message') out.edits.push({ id: input.message_id, text: input.text ?? '' })
  return false
}

/**
 * Pure. One log can talk in several chats (main answers wherever it was asked), so only the messages of `chat` come out, by the chat a
 * delivery or a reply names. A delivery that names none of them (the Home spawn note to main names `home`) is in no chat. Edits and
 * deletes are not sorted: an id names one message. `own`: the log is of a session whose own chat this is, not main's (claude-activity.ts).
 */
export const chatFrom = (lines: readonly string[], chat: ChatIds, own = true): SessionChat => readLines(lines, chat, own, true).chat

/** `whole`: the lines are the log from its start. Else they are its end, and `sure` says whether `closing` is what the whole log gives: a turn has
 *  begun in them that takes nothing from the lines before, and `closing` was set or cleared since. The rest of `chat` is then only the end's. */
function readLines(lines: readonly string[], chat: ChatIds, own: boolean, whole: boolean): { chat: SessionChat; sure: boolean } {
  const out: SessionChat = { messages: [], edits: [], deletes: [] }
  const work = activityOf(chat, own)
  const steps = new Map<string, Step>()
  const pending: Record<string, Call> = {}
  const said: SaidProgress[] = []
  // The turn so far, as this chat sees it.
  let person = false, unanswered = false, replied = false, ended = false, posted = false
  /** A timer or a wait started the turn, or the one a task's notice or a nudge goes on with. */
  let timer = false
  let latest: ChatMessage | undefined
  let closing: ClosingTurn | undefined
  /** A turn's end is in these lines, so whether one runs is known; the turn's state is, whatever came before; and so is `closing`. */
  let sawEnd = whole, known = whole, sure = whole
  const clearClosing = () => { closing = undefined; sure = known }
  /** Where the turn under way begins in the messages: a fork can be cut after the session's ones once it ends. */
  let turn = 0
  const newTurn = () => { person = unanswered = replied = ended = posted = false; turn = out.messages.length }
  const endTurn = (id: string, at: string, text: string, how?: { interrupted: true }) => {
    closing = closingAfter(closing, { id, at, text, ...(posted && { posted: true }), ...(timer && { timer: true }), ...how })
    // A timer's turn may keep the words before it, which these lines may not have.
    if (!timer) sure = known
  }
  for (const raw of lines) {
    let line: Line
    try { line = JSON.parse(raw) as Line } catch { continue }
    if (!line || line.isSidechain) continue
    // A prompt after a turn ended starts the next one; a tool's result does not.
    const prompt = line.type === 'user' && !(Array.isArray(line.message?.content) && line.message.content.some((b: Block) => b?.type === 'tool_result'))
    const over = ended
    if (ended && prompt) newTurn()
    const sent = delivery(line)
    const got = received(line, sent)
    const at = line.timestamp ?? ''
    if (inChat(chat, got?.chat)) { work.cut(at); delete out.stopped }
    if (line.type === 'user' && textOf(line.message?.content).startsWith('[Request interrupted')) {
      if (work.here()) { delete out.stopped; endTurn(line.uuid ?? at, at, '', { interrupted: true }) }
      work.end(); newTurn(); sawEnd = true; continue
    }
    // A delivery or a typed prompt starts a turn. Every other prompt line (a wake-up, a nudge, a task's notice, a compaction) goes on
    // with the turn before it, in its chat. Either way the wait before the line is not work, though the log never ended a turn.
    const chatId = sent?.meta.chat_id
    const typed = !line.isMeta && !line.isCompactSummary && (line.origin?.kind ?? 'human') === 'human'
    const wrote = prompt && typed && !COMMAND.test(textOf(line.message?.content))
    // A new turn, none under way, by a line that says whose it is: everything the closing words depend on starts here.
    const idle = sawEnd && !work.running()
    if ((prompt ? over || idle : over && idle) && (wrote || (chatId !== undefined && (idle || inChat(chat, got?.chat))))) known = true
    // Who the turn's words answer matters only as timer or not. A reaction mid-turn does not wake a timer's.
    if (wrote || (sent && (inChat(chat, got?.chat) || !work.running()))) timer = !!sent && isWake(sent.raw)
    else if (!sent && prompt && TIMER_WAKEUP_SOURCES.has(line.wakeupSource ?? '')) timer = true
    else if (!sent && (isQueuedPrompt(line) || line.origin?.kind === 'task-notification')) timer = false
    // The words before are old news once the chat is written to.
    if (inChat(chat, got?.chat) || wrote) clearClosing()
    // After an API error no turn is running and none ended: what the last one posted is not this one's.
    if (prompt && !work.running()) posted = false
    // A turn still open here failed or was killed: a later turn's end is not its own.
    if (prompt && (chatId !== undefined || typed)) turn = out.messages.length
    if (prompt && at) {
      if (chatId !== undefined || typed) work.start(at, chatId)
      else work.resume(at)
      // A turn under way again, a wake-up's too: the reason the last one stopped is past.
      if (work.here()) delete out.stopped
    } else if (chatId !== undefined) {
      // Arrived while queued: between turns it starts one; within one only a message, not a reaction or a notice, moves the work.
      if (!work.running()) { work.start(at, chatId); turn = out.messages.length; posted = false }
      else if (got?.chat) work.moved(at, got.chat)
    }
    if (got) {
      if (inChat(chat, got.chat)) { out.messages.push(got.message); if (got.person) person = unanswered = true }
      continue
    }
    // Only these two types: an api-request-blob line repeats the calls of the turns before it.
    if ((line.type !== 'assistant' && line.type !== 'user') || !Array.isArray(line.message?.content)) continue
    const blocks = line.message.content as Block[]
    work.line(at)
    const failed = line.type === 'assistant' && line.isApiErrorMessage
    // Why this chat's last turn ended: another chat's turn, in the same log, neither sets nor clears it.
    if (work.here()) {
      delete out.stopped
      if (failed && line.timestamp) out.stopped = { at: line.timestamp, error: { words: errorWords(textOf(blocks.filter(b => b?.type === 'text'))) } }
    }
    if (failed) { if (work.here()) endTurn(line.uuid ?? at, at, '', { interrupted: true }); work.end(); turn = out.messages.length; sawEnd = true }
    if (line.type === 'assistant' && !line.isApiErrorMessage && endsTurn(line.message.stop_reason, blocks.filter(b => b?.type === 'tool_use').length)) {
      ended = sawEnd = true
      const here = work.here()
      work.end()
      const text = textOf(blocks.filter(b => b?.type === 'text')).trim()
      if (text && line.uuid && line.timestamp) {
        const said: ChatMessage = { id: line.uuid, at: line.timestamp, from: { who: 'session' }, text, files: [] }
        latest = person && replied ? { ...said, latest: true } : undefined
        if (here) endTurn(line.uuid, line.timestamp, text)
        if (unanswered) { work.cut(at); const unsent: ChatMessage = { ...said, unsent: true }; out.messages.push(unsent); unanswered = false }
      }
      // The line with the turn's words, not its thinking, which a tool call can still follow. Main's log talks in other chats too.
      if (own && line.uuid && text) for (const m of [...out.messages.slice(turn), ...latest ? [latest] : []]) if (m.from.who === 'session') m.cut = line.uuid
    }
    for (const block of blocks) {
      if (line.type === 'assistant' && block?.type === 'tool_use' && block.id) {
        const tool = TOOL.exec(block.name ?? '')?.[1]
        if (tool && block.input) pending[block.id] = { tool, input: block.input }
        const step = stepOf(block.name ?? '', block.input ?? {})
        if (step && !steps.has(block.id)) { steps.set(block.id, step); work.step(block.id, step, at) }
        if (block.name === 'AskUserQuestion' || block.name === 'ExitPlanMode') work.asked(block.id, at)
      } else if (line.type === 'user' && block?.type === 'tool_result' && block.tool_use_id) {
        work.answered(block.tool_use_id, at)
        const step = steps.get(block.tool_use_id)
        if (step) finished(step, !!block.is_error, textOf(block.content))
        const call = pending[block.tool_use_id]
        if (!call) continue
        delete pending[block.tool_use_id]
        if (block.is_error) continue
        if (POSTS.has(call.tool) || call.tool === 'reply') posted = true
        if (POSTS.has(call.tool) && work.here()) clearClosing()
        if (hydraCall({ out, said, chat, work }, call.tool, call.input, textOf(block.content), line.timestamp ?? '')) {
          unanswered = false
          replied = true
          latest = undefined
          clearClosing()
        }
      }
    }
  }
  if (closing) out.closing = closing
  return { chat: closed({ out, said, work }, latest), sure }
}

/** The chat once the lines are read: the status said after the last reply, the work and the progress. */
export function closed({ out, said, work }: Omit<Sorting, 'chat'>, latest: ChatMessage | undefined): SessionChat {
  if (latest) out.messages.push(latest)
  const activity = work.result(latest?.at)
  if (activity.length) out.activity = activity
  if (said.length) out.said = said
  return out
}

/** Whole lines only: a half-written last line waits for the next read. Null when the file cannot be opened. */
export function wholeLines(path: string): string[] | null {
  let text: string
  try { text = readFileSync(path, 'utf8') } catch { return null }
  return text.slice(0, text.lastIndexOf('\n') + 1).split('\n')
}

/** Null when the log is gone: Claude deletes old ones. */
export function readChat(path: string, chat: ChatIds, own = true): SessionChat | null {
  return cachedLogRead(path, `${own}\0${typeof chat === 'string' ? chat : [...chat].join('\0')}`, () => {
    const lines = wholeLines(path)
    return lines && chatFrom(lines, chat, own)
  })
}

// Most turns end well inside the first read; a long one doubles it, up to the cap.
const CLOSING_TAIL_BYTES = 64 * 1024
/** 16 MB: replayed on real logs, a 4 MB cap hid 149 of about 5,220 statuses and this one 2, and the slowest search up to it took 169 ms. */
export const CLOSING_TAIL_MAX_BYTES = 16 * 1024 * 1024

/** `readChat`'s `closing`, from the end of the log alone, so a long log does not hold the daemon up. Null too when the last CLOSING_TAIL_MAX_BYTES
 *  do not settle it, as when more than that was logged since the last message or typed prompt that started a turn (a task's notice, a nudge or a
 *  compaction only goes on with one): words that may have been posted already are not shown. */
export function readClosing(path: string, chat: ChatIds, own: boolean, readTail: (path: string, bytes: number) => string | null): ClosingTurn | null {
  for (let bytes = CLOSING_TAIL_BYTES; ; bytes *= 2) {
    const text = readTail(path, bytes)
    if (text === null) return null
    // A read shorter than asked for is the whole file; any other may begin inside a line, or a character.
    const whole = Buffer.byteLength(text) < bytes
    const lines = text.slice(whole ? 0 : text.indexOf('\n') + 1, text.lastIndexOf('\n') + 1).split('\n')
    const { chat: { closing }, sure } = readLines(lines, chat, own, whole)
    if (sure) return closing ?? null
    if (bytes >= CLOSING_TAIL_MAX_BYTES) return null
  }
}
