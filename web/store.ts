// What the page knows of a chat, and how an event or a fresh read changes it. Pure.

import { nowMs } from '../shared/clock.js'
import { stillOut } from '../shared/stop-error.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import { through, type Act, type Activity, type ChatDelta, type ChatPageResponse, type ChatResponse, type PageEvent, type WrittenTo } from '../shared/web-api.js'
import type { AskedWith } from './board.js'

export type Notice = { notice: true } & ChatResponse['notices'][number]
export type Entry = ChatMessage | Notice
/** `pending` holds the events that arrived while a read was out, so the read cannot undo them; null when none is out. */
export type Chat = { entries: Entry[]; /** As of the last read: no event carries it. */ activity: Activity[]; pending: PageEvent[] | null; loaded: boolean; /** Older timeline items on the server before what is loaded. */ more?: number; /** No session runs here: writing brings it back. */ ended?: true; /** As of the last read (ChatResponse.working). */ working?: string; stopped?: ChatResponse['stopped']; otherModel?: ChatResponse['otherModel']; wait?: ChatResponse['wait'] }
export type Chats = Record<string, Chat>
/** A message this page sent. `key` goes with every try, so the server sends it once; `id` is known once it has. `failed`: hydra refused it. `unsure`: no answer came, so it may have arrived. `waiting`: hydra could not be reached, so it goes when it can be. `offWindow`: confirmed sent but absent from a windowed tail read, kept only while it stands for open asks. */
export type Outgoing = { key: string; thread: string; text: string; /** When it last went out, or was tapped, ms. */ at?: number; /** Uploads, by id. */ files?: { id: string; name: string }[]; state: 'held' | 'sending' | 'sent' | 'failed' | 'unsure' | 'waiting'; /** Something tapped, not typed: it goes to /act and is never drawn as a message. */ act?: Act; /** While held: when it goes, ms. */ goAt?: number; id?: string; error?: string; /** The session in the chat, and the questions open under it, by id, when it was written. */ session?: WrittenTo; asks?: string[]; /** PostRequest.about. */ about?: string; /** The decision card it was typed under: it stands for that card, not for all of `asks`, which other cards may share. */ card?: string; /** The key of the message before it under the same questions. */ after?: string; /** From the menu: never sent again by itself, since by then the chat may hold another session. */ command?: true; offWindow?: true }

/** Whether a tapped act that could not be sent waits and goes later. Only an answer: anything else would act on what the operator saw long ago. */
export const waits = (act: Act): boolean => act.kind === 'answer'

/** What a reload keeps: what hydra does not yet have for certain. A send still out when the page went is held, and sent again: hydra takes a key once. A merge not yet answered is never sent again: it becomes `unsure`. */
export const kept = (outbox: Outgoing[]): Outgoing[] => outbox.filter(o => o.state !== 'sent').map((o): Outgoing => o.act && !waits(o.act) && o.state !== 'failed' ? { ...o, state: 'unsure' } : o.state === 'sending' ? { ...o, state: o.command ? 'unsure' : 'waiting' } : o)

/** By when it was sent: a message can be delivered after a later one. */
function place(entries: Entry[], entry: Entry): Entry[] {
  const at = entries.findIndex(e => e.id === entry.id)
  if (at >= 0) return entries.map((e, i) => i === at ? entry : e)
  const after = entries.findIndex(e => e.at > entry.at)
  return after < 0 ? [...entries, entry] : entries.toSpliced(after, 0, entry)
}

function change(entries: Entry[], event: PageEvent): Entry[] {
  switch (event.type) {
    // A status is old news once the session says something later: the server's history keeps only the newest.
    case 'message': return place(event.message.from.who === 'session' ? entries.filter(e => !('latest' in e && e.latest)) : entries, event.message)
    case 'notice': return place(entries, { notice: true, id: event.id, at: event.at, text: event.text })
    case 'edit': return entries.map(e => e.id === event.id ? { ...e, text: event.text, edited: true } : e)
    case 'delete': return entries.filter(e => e.id !== event.id)
    case 'board': case 'reread': case 'reader': return entries
  }
}

export const startLoad = (chat: Chat | undefined): Chat => ({ entries: chat?.entries ?? [], activity: chat?.activity ?? [], pending: [], loaded: chat?.loaded ?? false, more: chat?.more, ended: chat?.ended, working: chat?.working, stopped: chat?.stopped, otherModel: chat?.otherModel, wait: chat?.wait })

export const apply = (chat: Chat, event: PageEvent): Chat => ({ ...chat, entries: change(chat.entries, event), pending: chat.pending && [...chat.pending, event] })

/** The whole chat an answer stands for. `held`: the last one, whose cursor the read was asked with. */
export function wholeChat(held: ChatResponse | undefined, got: ChatResponse | ChatDelta): ChatResponse {
  if (!got.incremental) return got
  const { after, afterAct } = held!.cursor!
  const upTo = <T extends { id: string }>(list: T[], id: string) => list.slice(0, through(list, id))
  return { ...got, incremental: undefined, messages: [...upTo(held!.messages, after), ...got.messages], activity: [...upTo(held!.activity, afterAct), ...got.activity] }
}

/** The read replaces the live tail (from `keepOlder.beforeAt` forward when older `?before=` pages are already loaded), keeping live notices. */
export function finishLoad(chat: Chat, { messages, notices, activity, more, ended, struck, working, stopped, otherModel, wait }: ChatResponse, keepOlder?: { beforeAt: number; more?: number }): Chat {
  const gone = new Set(struck)
  const olderMsgs = keepOlder ? chat.entries.filter(e => !('notice' in e) && Date.parse(e.at) < keepOlder.beforeAt) : []
  const kept = [...chat.entries.filter(e => 'notice' in e), ...notices.map(n => ({ ...n, notice: true as const }))].reduce(place, [...olderMsgs, ...messages] as Entry[])
  const haveAct = new Set(activity.map(a => a.id))
  const mergedAct = keepOlder ? [...chat.activity.filter(a => Date.parse(a.from) < keepOlder.beforeAt && !haveAct.has(a.id)), ...activity] : activity
  const left = keepOlder ? keepOlder.more : more
  return { entries: (chat.pending ?? []).reduce(change, kept).filter(e => !gone.has(e.id)), activity: mergedAct, pending: null, loaded: true, ...(left ? { more: left } : {}), ended, working, stopped, otherModel, wait }
}

/** Prepends an older `?before=` page onto the chat in oldest-first order without disturbing live events or newer state. */
export function prependChat(chat: Chat, page: ChatPageResponse): Chat {
  const have = new Set(chat.entries.map(e => e.id))
  const older = [...page.messages, ...page.notices.map(n => ({ ...n, notice: true as const }))].filter(e => !have.has(e.id))
  const haveAct = new Set(chat.activity.map(a => a.id))
  return { ...chat, entries: older.reduce(place, chat.entries), activity: [...page.activity.filter(a => !haveAct.has(a.id)), ...chat.activity], more: page.more || undefined }
}

/** A read that found nothing changed: what is shown stands, with the events that came meanwhile already on it. */
export const finishUnchanged = (chat: Chat): Chat => ({ ...chat, pending: null, loaded: true })

/** How many of a chat's newest entries are drawn at first, and how many more each time earlier ones are asked for. */
export const DEFAULT_WINDOW = 50
export const WINDOW_STEP = 50
/** The most drawn unasked to reach the unread line. */
const MAX_AUTO_WINDOW = 150

/**
 * The newest `limit` of a chat's entries, and how many are left out. It reaches back to the one the unread line stands above, and to the
 * first still there of `held`, those drawn for a reader up the chat, so that nothing goes from above them.
 */
export function windowItems<T extends { id: string }>(items: readonly T[], limit: number, newLineId?: string, held?: ReadonlySet<string>): { shown: readonly T[]; hidden: number } {
  const from = (wanted: (id: string) => boolean) => { const at = items.findIndex(i => wanted(i.id)); return at < 0 ? 0 : items.length - at }
  const count = Math.max(limit, Math.min(from(id => id === newLineId), MAX_AUTO_WINDOW), from(id => !!held?.has(id)))
  const start = Math.max(0, items.length - count)
  return { shown: items.slice(start), hidden: start }
}

/**
 * Is a session at work here? `running` is the stretch under way; `waits` says the operator spoke last and nothing has answered, the
 * seconds before a session's first words. Both end once the engine says it stopped after them: a turn can die with no answer.
 */
export function atWork(chat: Chat | undefined, sending: Outgoing[]): { running?: Activity; waits: boolean } {
  const newest = lastSaid(chat?.entries ?? [])
  const asked = !!newest && 'from' in newest && newest.from.who === 'operator' ? newest.at : undefined
  const over = (at: string) => !!chat?.stopped && Date.parse(chat.stopped.at) >= Date.parse(at)
  const running = chat?.activity.findLast(a => a.running && !over(a.to))
  // A send the chat does not show yet is newer than any stop.
  const waits = !chat?.ended && !sending.some(o => o.state === 'failed' || o.state === 'unsure') && (sending.some(o => o.state !== 'waiting') || (asked !== undefined && !over(asked)))
  return { running, waits }
}

export const isAtWork = ({ running, waits }: ReturnType<typeof atWork>): boolean => !!running || waits

/** Why the last turn ended with nothing to show, until something newer is said. */
export function whyStopped(chat: Chat | undefined, sending: Outgoing[], name: string): string | undefined {
  if (!chat?.stopped?.error || chat.ended || sending.some(o => o.state !== 'failed' && o.state !== 'unsure')) return undefined
  const { error, errorAt = chat.stopped.at } = chat.stopped
  const said = chat.entries.filter(e => 'from' in e).filter(e => !isCommand(e))
  const newer = (e: Entry) => Date.parse(e.at) > Date.parse(errorAt)
  const asked = said.findLastIndex(e => e.from.who === 'operator')
  if (said.some(e => (e.from.who === 'operator' || e.from.who === 'session') && newer(e))) return undefined
  const why = 'words' in error ? `${name} stopped on an error: ${error.words}`
    : !stillOut(error, nowMs()) ? `${name} ran out of ${error.usageOf} usage.`
    : `${name} is out of ${error.usageOf} usage${error.resetsAt ? ` until ${new Date(error.resetsAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : ''}.`
  const unanswered = asked >= 0 && !said.slice(asked + 1).some(e => e.from.who === 'session')
  return unanswered ? `${why.replace(/([^.!?…])$/, '$1.')} Your message was not answered.` : why
}

/** The chat as drawn: each stretch of work after the message that began it. */
export function timeline(entries: Entry[], activity: Activity[]): (Entry | Activity)[] {
  const out: (Entry | Activity)[] = []
  let next = 0
  for (const e of entries) {
    while (next < activity.length && Date.parse(activity[next]!.from) < Date.parse(e.at)) out.push(activity[next++]!)
    out.push(e)
  }
  return [...out, ...activity.slice(next)]
}

/**
 * The outbox after a read: a message carrying a send's key is that send, arrived. `sent`: the sends of this chat marked sent before the
 * read began. Hydra holds what was sent, so a message among them that the read does not have is gone (a command, after a restart) — or,
 * on a windowed read, fell off the loaded tail and is kept (as `offWindow`) only while it still stands for open asks.
 */
export const settle = (outbox: Outgoing[], messages: (ChatMessage & { key?: string })[], sent?: ReadonlySet<string>, windowed?: boolean): Outgoing[] => outbox.flatMap((o): Outgoing[] => {
  const held = messages.find(m => m.key === o.key)
  if (held) return [{ ...o, state: 'sent', id: held.id, offWindow: undefined }]
  // By id: after a restart hydra no longer knows which key a message in a log had.
  if (o.act || !sent?.has(o.key)) return [o]
  if (messages.some(m => m.id === o.id)) return [o.offWindow ? { ...o, offWindow: undefined } : o]
  return windowed && (o.asks?.length || o.card) ? [{ ...o, offWindow: true }] : []
})

/** The newest entry that can be waiting for a session: hydra answers a command itself. */
export const lastSaid = (entries: Entry[]): Entry | undefined => entries.findLast(e => !isCommand(e))
const isCommand = (e: Entry): boolean => 'command' in e && !!e.command

/** The sends the chat does not show yet. */
export const unshown = (outbox: Outgoing[], thread: string, entries: Entry[]): Outgoing[] =>
  outbox.filter(o => !o.act && !o.offWindow && o.thread === thread && !entries.some(e => e.id === o.id))

/** How far from its card's posting what a session said about it may be. */
const CARD_WITHIN_MS = 2 * 60_000

/** What the session itself posted: no status line left as a turn ended. */
const sessionMessages = (entries: readonly Entry[]): ChatMessage[] =>
  entries.filter((e): e is ChatMessage => 'from' in e && e.from.who === 'session' && !!e.text && !(e.latest && !e.unsent))

/** The last thing this session said, for a question whose own message can't be told. Never to be called what it said when it asked. What came
 * before another session's end is that one's: a chat holds every session it has had. Its own end cuts nothing: one that crashed still asks. */
export function latestFromSession(chat: Chat | undefined, sessionId: string): ChatMessage | undefined {
  const entries = chat?.entries ?? []
  const ended = entries.findLastIndex(e => 'notice' in e && e.ended !== undefined && e.ended !== sessionId)
  return sessionMessages(entries.slice(ended + 1)).at(-1)
}

/** What the session said when it asked (board.ts, askedWith): the one message all its questions came with. Undefined where there is none or it can't be told, since another would pass for the reason. */
export function askedBy(asked: readonly AskedWith[], chat: Chat | undefined): ChatMessage | undefined {
  const said = sessionMessages(chat?.entries ?? [])
  const [first, ...rest] = asked.map(a => {
    if (!a || 'id' in a) return a && said.find(m => m.id === a.id)
    const far = (m: ChatMessage) => Math.abs(Date.parse(m.at) - a.near)
    return said.filter(m => far(m) <= CARD_WITHIN_MS).sort((a, b) => far(a) - far(b))[0]
  })
  return rest.every(m => m === first) ? first : undefined
}

/** How long an answer that arrived stands while the board still lists its question. A typed one closes no card: its session does, or asks on. */
const STANDS_MS = 2 * 60_000

const standsUntil = (o: Outgoing) => (o.at ?? 0) + STANDS_MS

/** When the next answer that arrived stops standing, ms: its question then waits again, which changes nothing else. */
export const nextLapse = (outbox: Outgoing[]): number | undefined => {
  const ends = outbox.filter(o => o.state === 'sent' && (o.asks?.length || o.card || o.act?.kind === 'answer')).map(standsUntil).filter(t => t > nowMs())
  return ends.length ? Math.min(...ends) : undefined
}

/** An answer on its way, or so lately sent that the board may not say so yet. */
export const stands = (o: Outgoing) => o.state === 'sent' ? standsUntil(o) > nowMs() : o.state !== 'failed' && o.state !== 'unsure'

/** The decision cards with an answer on its way. */
export const tappedCards = (outbox: Outgoing[]): Set<string> => new Set(outbox.flatMap(o => o.act?.kind === 'answer' && stands(o) ? o.act.id : []))

/** Those, and the ones answered in words, which closes no card. */
export const answeredCards = (outbox: Outgoing[]): Set<string> => new Set([...tappedCards(outbox), ...outbox.flatMap(o => o.card && stands(o) ? o.card : [])])

/** Of a chat's questions, those with no answer on its way; a card's are its own to say (answeredCards). */
export function unanswered<A extends { id: string }>(outbox: Outgoing[], thread: string | undefined, asks: A[]): A[] {
  const answered = new Set(outbox.flatMap(o => o.thread === thread && !o.card && stands(o) ? o.asks ?? [] : []))
  return asks.filter(a => !answered.has(a.id))
}
