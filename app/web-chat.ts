// A web chat as the page reads it, put together when asked: each session the thread has had is read by its engine, and how each one
// ended is added from the thread's history.

import { mainTmux } from '../sessions/main.js'
import type { runPosts } from './protocol/run-posts.js'
import { wordsOf } from '../shared/relayed.js'
import type { EngineAdapter, SaidProgress, SessionChat } from '../engines/engine-adapter.js'
import type { ThreadSessionEntry } from '../sessions/registry.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import type { ClosingTurn } from '../shared/closing-turn.js'
import { CHAT_PAGE_LIMIT, through, type ChatCursor, type ChatDelta, type ChatPageResponse, type ChatResponse, type PanelResponse } from '../shared/web-api.js'

export type ChatRecord = Pick<ThreadSessionEntry, 'sessionId' | 'tmuxName' | 'engine' | 'host' | 'claudeSessionId' | 'codexThreadId' | 'codexHomeName' | 'model' | 'startedAt' | 'endedAt' | 'endedAs'> & {
  /** Not one of the chat's own sessions: what it said is shown under its name, and nothing is noted when it can't be read. */
  visitor?: true
  /** Main's: its log talks in several chats. */
  main?: true
  /** A conversation the session has left (/clear): if its log is gone, that is said, whether or not the session runs. */
  past?: true
}

/** The agent's own conversation a session was in, whichever engine ran it: a resumed session keeps it, under a new session id. */
export const conversationOf = (r: Pick<ChatRecord, 'claudeSessionId' | 'codexThreadId'>) => r.claudeSessionId ?? r.codexThreadId

/** Longer than a restart takes: a session brought back later was ended, and then brought back. */
const RESTART_MS = 5 * 60_000
const ENDED_BY_HYDRA = 'ended by hydra'

type Ended = Pick<ChatRecord, 'sessionId' | 'tmuxName' | 'startedAt' | 'endedAt' | 'endedAs'>

/**
 * How an ended record's session ended, in words that follow its name (`ENDED_BY_HYDRA`: in the chat, hydra is named first). "killed by
 * hydra" is never said to a person: a session of its name started in the same chat, or none did. A new launch that crashed at once is no restart.
 */
export function endWords(records: readonly Ended[], ended: Ended & { endedAt: number }): string {
  if (ended.endedAs !== 'killed by hydra') return ended.endedAs ?? 'ended'
  const cameBack = records.some(r => r.sessionId !== ended.sessionId && r.tmuxName === ended.tmuxName && r.startedAt >= ended.endedAt && r.startedAt - ended.endedAt < RESTART_MS
    && !(r.endedAs === 'died from crash' && r.endedAt! - r.startedAt < RESTART_MS))
  return cameBack ? 'restarted' : ENDED_BY_HYDRA
}

/** A resumed session is listed again under the same conversation, which is read once. */
const oncePerConversation = (records: readonly ChatRecord[]): ChatRecord[] =>
  records.filter((r, i) => !conversationOf(r) || records.findIndex(o => conversationOf(o) === conversationOf(r)) === i)

/** The sessions' messages as one chat, oldest first. A resumed session repeats earlier deliveries, so a message counts once, by id. */
function merge(chats: readonly SessionChat[]): ChatMessage[] {
  const byId = new Map<string, ChatMessage>()
  for (const chat of chats) for (const m of chat.messages) if (!byId.has(m.id)) byId.set(m.id, m)
  // After every message is in: a later session may have edited or deleted an earlier one's. A session's words only: nobody rewrites a person's.
  const own = (id: string) => byId.get(id)?.from.who === 'session'
  for (const { id, text } of chats.flatMap(c => c.edits)) if (own(id)) byId.set(id, { ...byId.get(id)!, text, edited: true })
  for (const id of chats.flatMap(c => c.deletes)) if (own(id)) byId.delete(id)
  const all = [...byId.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  // A status is old news once any conversation of the chat has said something later.
  const last = all.findLast(m => m.from.who === 'session')
  return all.filter(m => !m.latest || m === last)
}

/** The chat with what hydra posted for a run among it, and without what a run's end struck (protocol/run-posts.ts). */
export function withRunPosts(chat: ChatResponse, { posts, struck }: ReturnType<typeof runPosts>): ChatResponse {
  const have = new Set([...chat.messages, ...chat.notices].map(e => e.id))
  const added = posts.filter(p => !have.has(p.id))
  const inOrder = <T extends { id: string; at: string }>(entries: T[]) => entries.filter(e => !struck.has(e.id)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  return {
    ...chat,
    ...(struck.size && { struck: [...struck] }),
    messages: inOrder([...chat.messages, ...added.flatMap(p => (p.from ? [{ id: p.id, at: p.at, from: p.from, text: p.text, files: [] }] : []))]),
    notices: inOrder([...chat.notices, ...added.filter(p => !p.from).map(({ id, at, text }) => ({ id, at, text }))]),
  }
}

const hashOf = (value: unknown): string => Bun.hash(JSON.stringify(value)).toString(36)
const MAX_CHAT_LIMIT = 500
const parseLimit = (raw: string | null): number => {
  const n = raw ? Math.trunc(Number(raw)) : NaN
  return Number.isFinite(n) && n >= 1 ? Math.min(MAX_CHAT_LIMIT, n) : CHAT_PAGE_LIMIT
}
/** Walks `idx` back past any adjacent messages sharing its exact timestamp so `[lowerAt, upperAt)` never splits a tie. */
const tieSafeStart = (messages: ChatResponse['messages'], idx: number): number => {
  let start = Math.max(0, idx)
  while (start > 0 && Date.parse(messages[start]!.at) === Date.parse(messages[start - 1]!.at)) start--
  return start
}
function sliceSuffix(full: ChatResponse, rawStart: number): ChatResponse {
  const startIdx = tieSafeStart(full.messages, rawStart)
  if (startIdx === 0) return full
  const cutoffAt = Date.parse(full.messages[startIdx]!.at)
  const activity = full.activity.filter(a => Date.parse(a.from) >= cutoffAt)
  const notices = full.notices.filter(n => Date.parse(n.at) >= cutoffAt)
  const more = startIdx + (full.activity.length - activity.length) + (full.notices.length - notices.length)
  return { ...full, messages: full.messages.slice(startIdx), activity, notices, more }
}

/**
 * One older page strictly before `beforeId` (`?before=<id>&limit=<n>`). Returns undefined when `beforeId` is no longer in `full`
 * (caller responds 410 so the client re-syncs its tail); returns an empty page with `more: 0` at start of chat (`endIdx === 0`).
 */
export function pageChatBefore(full: ChatResponse, beforeId: string, limit?: string | null): ChatPageResponse | undefined {
  const endIdx = full.messages.findIndex(m => m.id === beforeId)
  if (endIdx < 0) return undefined
  if (endIdx === 0) return { messages: [], notices: [], activity: [], more: 0 }
  const startIdx = tieSafeStart(full.messages, endIdx - parseLimit(limit ?? null))
  const upperAt = Date.parse(full.messages[endIdx]!.at)
  const lowerAt = startIdx > 0 ? Date.parse(full.messages[startIdx]!.at) : -Infinity
  const inWindow = (at: string) => { const t = Date.parse(at); return t >= lowerAt && t < upperAt }
  const olderAct = startIdx > 0 ? full.activity.filter(a => Date.parse(a.from) < lowerAt).length : 0
  const olderNotices = startIdx > 0 ? full.notices.filter(n => Date.parse(n.at) < lowerAt).length : 0
  return { messages: full.messages.slice(startIdx, endIdx), activity: full.activity.filter(a => inWindow(a.from)), notices: full.notices.filter(n => inWindow(n.at)), more: startIdx + olderAct + olderNotices }
}

/**
 * The answer to a read that says what it holds (ChatCursor): undefined when that is still the whole chat, only what follows its cursor
 * when what came before is unchanged, and otherwise all of it. With `?limit=<n>` (and no `prefix`/`from`), returns the newest tail
 * window; with `?from=<id>`, keeps that suffix boundary (falling back to a fresh tail or full chat if `<id>` is gone).
 */
export function sliceChat(full: ChatResponse, query: URLSearchParams): ChatResponse | ChatDelta | undefined {
  const asked: Partial<ChatCursor> = Object.fromEntries(query)
  const hasLimit = query.has('limit')
  const tailStart = Math.max(0, full.messages.length - parseLimit(query.get('limit')))
  const found = asked.from ? full.messages.findIndex(m => m.id === asked.from) : -1
  // A deleted/rotated `from` degrades to a fresh tail (when `limit` is given) or full chat, never a broken delta.
  const fromMissing = !!asked.from && found < 0
  let startIdx = 0
  if (asked.from) startIdx = found >= 0 ? found : hasLimit ? tailStart : 0
  else if (hasLimit && !asked.prefix) startIdx = tailStart
  const windowed = sliceSuffix(full, startIdx)
  const rev = hashOf(windowed)
  if (!fromMissing && asked.rev === rev) return undefined
  const from = windowed.more ? windowed.messages[0]!.id : undefined
  /** How many messages and stretches reach these two. */
  const upTo = (after: string, afterAct: string) => [through(windowed.messages, after), through(windowed.activity, afterAct)] as const
  const hashUpTo = ([messages, activity]: readonly [number, number]) => hashOf([windowed.messages.slice(0, messages), windowed.activity.slice(0, activity)])
  const last = windowed.messages.at(-1)
  const after = last?.id ?? ''
  // A stretch after the last message may still grow with the next turn, so it is sent again.
  const afterAct = last ? windowed.activity.findLast(a => !a.running && Date.parse(a.from) < Date.parse(last.at))?.id ?? '' : ''
  const cursor: ChatCursor = { after, afterAct, prefix: hashUpTo(upTo(after, afterAct)), rev, ...(from && { from }) }
  if (fromMissing || !asked.prefix) return { ...windowed, cursor }
  const held = upTo(asked.after ?? '', asked.afterAct ?? '')
  if (asked.prefix !== hashUpTo(held)) return { ...windowed, cursor }
  const [messages, activity] = held
  return { ...windowed, cursor, incremental: true, messages: windowed.messages.slice(messages), activity: windowed.activity.slice(activity) }
}

/**
 * `records`: the thread's sessions, oldest first, and any visitor. A session whose history can't be shown says so, so it never looks like
 * an empty chat. `closingStatus`: given when `[threads] latest_status` is on; it says whose closing words are the chat's status, and a log's
 * own status (words after a reply) gives way to it.
 */
export function chatOf(thread: string, records: readonly ChatRecord[], engineOf: (engine: ChatRecord['engine']) => Pick<EngineAdapter, 'chat' | 'closingTurn' | 'turnEndedAt' | 'stopError' | 'otherModel'>, task?: ChatMessage, pending = new Map<string, ChatMessage>(), closingStatus?: (read: () => ClosingTurn | null | undefined, record: ChatRecord) => ClosingTurn | null, aliases?: readonly string[]): ChatResponse {
  const chats: SessionChat[] = []
  let stopped: SessionChat['stopped']
  let otherModel: ChatResponse['otherModel']
  const stops = new Map<string, NonNullable<SessionChat['stopped']>>()   // what each log says, by conversation
  const visiting = new Map<string, string>()   // message id to the visitor who said it
  const supplied = new Set<string>()   // ids an earlier record already holds: a fork repeats its parent's
  const notices: ChatResponse['notices'] = []
  const notice = (id: string, at: number, text: string, ended?: string) => notices.push({ id, at: new Date(at).toISOString(), text, ...(ended && { ended }) })
  const activity = new Map<string, ChatResponse['activity'][number]>()
  const here = (r: ChatRecord) => r.endedAt == null && !r.past
  // Only a conversation a session is in now can be at work: a crashed or left one reads as mid-turn for good.
  const live = new Set(records.filter(here).map(r => conversationOf(r) ?? r.sessionId))
  const toRead = new Set(oncePerConversation(records))
  for (const [i, r] of records.entries()) {
    if (toRead.has(r)) {
      const engine = engineOf(r.engine)
      const chat = engine.chat?.(r, thread, aliases)
      if (chat) chats.push(closingStatus ? { ...chat, messages: chat.messages.filter(m => !m.latest) } : chat)
      // A session still running with no log yet has said nothing.
      else if (!r.visitor && (!engine.chat || r.endedAt != null || r.past)) notice(`unread-${r.sessionId}-${conversationOf(r)}`, r.startedAt, engine.chat ? `${r.past ? 'part of ' : ''}the history of ${r.tmuxName} is gone` : `the history of ${r.tmuxName} can't be shown: hydra can't read ${r.engine} chats`)
      // An engine with no chat to read still says its closing words.
      const closing = closingStatus?.(() => chat ? chat.closing : engine.closingTurn(r, thread), r)
      // A person's answer that was never sent is in the chat already, under the same id.
      if (closing && !chat?.messages.some(m => m.id === closing.id)) chats.push({ messages: [{ id: closing.id, at: closing.at, from: { who: 'session' }, text: closing.text, files: [], latest: true }], edits: [], deletes: [] })
      if (chat?.stopped) stops.set(conversationOf(r) ?? r.sessionId, chat.stopped)
      // A visitor's work would read as the chat's own session's.
      // A fork repeats its parent's lines and may add to a stretch, under the same id: the longer one is kept.
      if (!r.visitor) for (const { running, ...a } of chat?.activity ?? []) if (a.to >= (activity.get(a.id)?.to ?? '')) activity.set(a.id, { ...a, ...(running && live.has(conversationOf(r) ?? r.sessionId) && { running }) })
      for (const m of chat?.messages ?? []) {
        if (r.visitor && m.from.who === 'session' && !supplied.has(m.id)) visiting.set(m.id, r.tmuxName)
        supplied.add(m.id)
      }
    }
    if (r.endedAt != null) {
      const conversation = conversationOf(r)
      const resumed = !!conversation && records.some((o, j) => j > i && !o.visitor && conversationOf(o) === conversation)
      const words = endWords(records, { ...r, endedAt: r.endedAt })
      notice(`end-${r.sessionId}`, r.endedAt, words === ENDED_BY_HYDRA ? `hydra ended ${r.tmuxName}` : `${r.tmuxName} ${words}`, resumed ? undefined : r.sessionId)
    }
  }
  // Only the word of a session that is in the chat now: its engine's on when the turn ended, its engine's or its log's on why.
  // Every such record, not one a conversation: a resumed one is read under the ended record before it.
  for (const r of records.filter(r => !r.visitor && here(r))) {
    const engine = engineOf(r.engine)
    // Main's record is named `main`; its terminal is not.
    const ms = engine.turnEndedAt(r.main ? { ...r, tmuxName: mainTmux() } : r)
    const ended = ms === undefined ? '' : new Date(ms).toISOString()
    otherModel = engine.otherModel?.(r) ?? otherModel
    const why = ended ? engine.stopError?.(r) : undefined
    const own = why ? { at: ended, error: why } : stops.get(conversationOf(r) ?? r.sessionId)
    const at = own && own.at > ended ? own.at : ended
    if (at && at >= (stopped?.at ?? '')) stopped = { at, ...(own?.error && { error: own.error, errorAt: own.at }) }
  }
  // A sent message is kept only until a log holds it.
  for (const id of supplied) pending.delete(id)
  const messages = merge([...chats, { messages: [...task ? [task] : [], ...pending.values()], edits: [], deletes: [] }])
  return { messages: messages.map(m => visiting.has(m.id) ? { ...m, from: { who: 'other', name: visiting.get(m.id)! } } : m.from.who === 'other' ? { ...m, text: wordsOf(m.text) } : m), notices, activity: [...activity.values()].sort((a, b) => Date.parse(a.from) - Date.parse(b.from)), ...(stopped && { stopped }), ...(otherModel && { otherModel }) }
}

/**
 * What the chat's own sessions said they were on, one after another. A fork or a resumed session repeats earlier lines, which come out once.
 * `now`: what the running one is on, as hydra holds it. Not every way of saying it is in a log, and one just handed a chat has said nothing.
 */
export function stepsOf(thread: string, records: readonly ChatRecord[], engineOf: (engine: ChatRecord['engine']) => Pick<EngineAdapter, 'chat'>, now?: SaidProgress, aliases?: readonly string[]): PanelResponse['steps'] {
  const said = oncePerConversation(records.filter(r => !r.visitor)).flatMap(r => engineOf(r.engine).chat?.(r, thread, aliases)?.said ?? [])
  const steps: PanelResponse['steps'] = []
  for (const { doing, at } of (now ? [...said, now] : said).sort((a, b) => a.at - b.at)) if (doing !== steps.at(-1)?.text) steps.push({ text: doing, at })
  const last = steps.at(-1)
  if (now && last?.text === now.doing) last.now = true
  return steps
}
