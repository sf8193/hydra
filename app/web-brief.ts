// Hands-free: what an iPhone Shortcut reads aloud, and where it sends what was said back (README, "Hands-free").
// A request the door lets in is answered with a sentence to speak, status 200. `question` is one string the Shortcut passes back untouched; it decides nothing: what it
// names must still wait on the board. Words only: no card is tapped and nothing is merged by voice.

import { createHash, randomUUID } from 'crypto'
import { answerTo, type BoardResponse, type PostRequest, type WrittenTo } from '../shared/web-api.js'
import { boardOf, type Board } from '../web/board.js'
import { nowDate } from '../shared/clock.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import type { Waiting } from '../web/tree.js'
import { isTypedCommand } from './typed-commands.js'
import { isWrittenTo } from './web-files.js'

export type BriefDeps = {
  board: () => Promise<BoardResponse>
  isThreadId: (id: string) => boolean
  /** web-sends.ts: `went` says a key was sent already, `send` checks the question is still the one asked. */
  went: (thread: string, key: string) => boolean
  send: (thread: string, message: PostRequest) => Promise<Outcome>
  /** Main, and each session running now whose chat is its own: who can be told something, or asked. */
  running: () => Chat[]
  chat: (thread: string) => ChatMessage[]
  /** The session in a turn there, if one is. */
  working: (thread: string) => Promise<string | undefined>
}
type Outcome = { id: string } | { refused: string } | 'later'
type Chat = { name: string; thread: string }

/** About 40 seconds of speech. */
const SAY_MAX = 600
/** A question and its choices longer than this is not read in part: it is answered on screen. */
const QUESTION_MAX = 450
/** Goes ahead of anything told by voice. It also keeps the words from being run as a hydra command. */
const NOTE = '(Said by voice, may be misheard: ask before you merge, deploy, delete or spend.)'

/** Words that sound right aloud: a link is its text, and addresses, commit ids and markdown marks are not read. */
export const aloud = (text: string): string => text
  .replace(/```[\s\S]*?```/g, ' some code. ')
  .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/<?https?:\/\/[^\s>)]*[^\s>).,?!]>?/g, 'a link')
  .replace(/^\s*>/gm, '')
  .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g, 'a commit')
  .replace(/[`*#|]+|~~/g, '')
  .replace(/\s+/g, ' ').replace(/ ([.,?!])/g, '$1').trim()

const sentence = (text: string): string => /[.?!]$/.test(text) ? text : `${text}.`

type Owed = Waiting & { thread?: string; /** Why it is not answered by voice. */ screen?: string; voice?: { thread: string; ask: string; session?: WrittenTo; spoken: string } }

/** Everything waiting, each with what is read and where a spoken answer would go, or why it can't be given by voice. */
function owedBy(res: BoardResponse) {
  const board = boardOf(res)
  return board.waiting.map((w): Owed => {
    // A question put off has left `asks` and not `answers`: neither is it read.
    const answers = w.answers.filter(a => w.asks.includes(a))
    const thread = board.threadOf(w.id), ask = answers[0]
    const onScreen = (screen: string): Owed => ({ ...w, answers, thread, screen })
    if (w.mark === 'stuck') return onScreen('stuck')
    if (thread !== undefined && res.merges?.some(m => m.thread === thread)) return onScreen('a merge')
    // A guest shares another session's chat, so words written there would reach that one.
    if (thread === undefined || !board.owns(w.id) || ask === undefined) return onScreen('on screen only')
    const card = res.cards?.[thread]?.find(c => c.question === ask)
    const choices = card ? ` Choices: ${card.options.map(o => `${o.choice}, ${aloud(o.label)}`).join('; ')}.` : ''
    const more = answers.length > 1 ? ` They have ${answers.length - 1} more.` : ''
    const spoken = `${w.name} asks: ${sentence(aloud(ask))}${choices}${more}`
    if (spoken.length > QUESTION_MAX) return onScreen('too long to read')
    return { ...w, answers, thread, voice: { thread, ask, session: board.writtenTo(thread), spoken } }
  })
}

type Question = [thread: string, key: string, session: WrittenTo | null, ask: string]
const pack = (q: Question): string => Buffer.from(JSON.stringify(q)).toString('base64url')

/** Outside input: anything but what `pack` makes is undefined. */
function unpack(text: unknown): Question | undefined {
  if (typeof text !== 'string') return undefined
  let q: unknown
  try { q = JSON.parse(Buffer.from(text, 'base64url').toString()) } catch { return undefined }
  if (!Array.isArray(q) || q.length !== 4) return undefined
  const [thread, key, session, ask] = q as unknown[]
  return typeof thread === 'string' && typeof key === 'string' && key && (session === null || isWrittenTo(session)) && typeof ask === 'string' && ask ? q as Question : undefined
}

/** A question read already, named shortly: the Shortcut passes these back so the next one is read. */
const heardAs = (thread: string, ask: string): string => createHash('sha1').update(`${thread} ${ask}`).digest('base64url').slice(0, 8)

/** `heard`: what the last reply gave, empty on a run's first read. */
export function briefOf(res: BoardResponse, key: string = randomUUID(), heard = ''): { say: string; question?: string; heard?: string } {
  const owed = owedBy(res), seen = new Set(heard.split(',').filter(Boolean))
  const first = owed.find(w => w.voice && !seen.has(heardAs(w.voice.thread, w.voice.ask))), to = first?.voice
  const next = to && { question: pack([to.thread, key, to.session ?? null, to.ask]), heard: [...seen, heardAs(to.thread, to.ask)].join(',') }
  if (seen.size) {
    const left = !owed.length ? '' : owed.length === 1 ? ' One still waits on screen.' : ` ${owed.length} still wait on screen.`
    return to ? { say: `Next. ${to.spoken}`, ...next } : { say: `That was the last one.${left}` }
  }
  if (!owed.length) return { say: 'Nothing needs you.' }
  const parts = [owed.length === 1 ? 'One needs you.' : `${owed.length} need you.`, ...(to ? [to.spoken] : [])]
  // 30: the "Also" or "Answer on screen" that leads the list, and its ", and more".
  const room = SAY_MAX - parts.join(' ').length - 30
  const others = owed.filter(w => w !== first).map(w => w.screen ? `${w.name}, ${w.screen}` : w.name)
  const fit = others.filter((_, i) => others.slice(0, i + 1).join('; ').length <= room)
  const rest = `${fit.join('; ')}${fit.length < others.length ? ', and more' : ''}`
  if (others.length) parts.push(`${first ? 'Also' : 'Answer on screen'}: ${rest}.`)
  return { say: parts.join(' '), ...next }
}

const NOT_OPEN = 'Not sent: that question is no longer open.'

/** What to say after trying to send `text` as the answer to `question`. */
export async function answerBrief(body: unknown, deps: BriefDeps): Promise<string> {
  const { question, text } = (body ?? {}) as { question?: unknown; text?: unknown }
  const q = unpack(question)
  if (!q || !deps.isThreadId(q[0])) return NOT_OPEN
  if (typeof text !== 'string' || !text.trim()) return 'Not sent: I heard no words.'
  const [thread, key, session, ask] = q
  const res = await deps.board(), board = boardOf(res), name = board.nameOf(thread) ?? 'the session'
  // Its first send closed the question, so a repeat is told what happened before the board is asked.
  if (deps.went(thread, key)) return `Sent to ${name}.`
  const asking = owedBy(res).filter(w => w.thread === thread && w.asks.includes(ask))
  if (!asking.some(w => w.voice && w.answers.includes(ask))) return asking.length ? 'Not sent: answer that one on screen.' : NOT_OPEN
  // Posted as said, which a session records on its card far more often than words with the question in front. Named where the session holds
  // more than the one read, since any reply clears them all, or where hydra would run the words as a command.
  // Every question the session holds, put off too: a reply ends those as well.
  const held = board.needsIn(thread).filter(w => w.asks.includes(ask))
  // A followed session's own turn is listed under its parent's item, not with it, and a reply ends that too.
  const followed = res.board.onYou?.needs.some(n => held.some(w => w.name.toLowerCase() === n.chip?.name.toLowerCase()) && n.text !== ask)
  const words = text.trim(), alone = held.every(w => w.answers.length === 1) && !followed && !isTypedCommand(words, { liveThread: false })
  const outcome = await deps.send(thread, { key, text: alone ? words : answerTo(ask, words), asks: [ask], ...(session !== null && { session }) })
  return saidOf(outcome, name)
}

function saidOf(outcome: Outcome, name: string): string {
  if (outcome === 'later') return 'Not sent: sessions are still coming back. Try again in a minute.'
  return 'id' in outcome ? `Sent to ${name}.` : sentence(`Not sent: ${aloud(outcome.refused)}`)
}

/** The session a spoken name means: case, spaces and punctuation aside, and never a near one. */
function named(spoken: unknown, deps: BriefDeps): Chat | string {
  const plain = (name: string): string => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
  const said = typeof spoken === 'string' ? plain(spoken) : ''
  if (!said) return 'I heard no name.'
  const running = deps.running()
  return running.find(c => plain(c.name) === said) ?? `No session called ${aloud(spoken as string)} is running. Some that are: ${running.slice(0, 5).map(c => c.name).join(', ')}.`
}

/** Why a message must not go now: any message clears what a session asks, and a merge or a stuck session is for the screen. */
function held(res: BoardResponse, board: Board, { name, thread }: Chat): string | undefined {
  const needs = board.needsIn(thread)
  if (needs.some(w => w.mark === 'stuck') || res.merges?.some(m => m.thread === thread)) return 'Not sent: answer that one on screen.'
  // A followed session's question is listed under its parent's item, at any depth, and a card may be folded into another's line.
  const under = res.board.onYou?.needs.some(n => [n.chip?.name, ...(n.folded ?? []).map(f => f.session?.name)].some(of => of?.toLowerCase() === name.toLowerCase()))
  const asks = under || needs.some(w => w.asks.length) || res.cards?.[thread]?.length
  return asks ? `Not sent: ${name} is waiting for an answer. Use What needs me.` : undefined
}

/** When each spoken message went, so a repeat asks for the replies since the first send. */
const toldAt = new Map<string, string>()

/** `after`: what GET /api/brief/reply takes to read only what was said since. */
export async function tellBrief(body: unknown, deps: BriefDeps): Promise<{ say: string; after?: string }> {
  const { name, text, key } = (body ?? {}) as { name?: unknown; text?: unknown; key?: unknown }
  const to = named(name, deps)
  if (typeof to === 'string') return { say: `Not sent. ${to}` }
  if (typeof text !== 'string' || !text.trim()) return { say: 'Not sent: I heard no words.' }
  if (typeof key !== 'string' || !key) return { say: 'Not sent: the shortcut gave no key.' }
  const once = `voice ${key}`, at = toldAt.get(`${to.thread} ${once}`) ?? nowDate().toISOString()
  if (deps.went(to.thread, once)) return { say: `Sent to ${to.name}.`, after: at }
  const res = await deps.board(), board = boardOf(res), why = held(res, board, to)
  if (why) return { say: why }
  const session = board.writtenTo(to.thread)
  const outcome = await deps.send(to.thread, { key: once, text: `${NOTE}\n${text.trim()}`, ...(session !== undefined && { session }) })
  if (outcome === 'later' || !('id' in outcome)) return { say: saidOf(outcome, to.name) }
  toldAt.set(`${to.thread} ${once}`, at)
  return { say: saidOf(outcome, to.name), after: at }
}

/** Cut between sentences, or between words where one sentence is too long. */
function upTo(text: string, room: number): string {
  if (text.length <= room) return text
  const head = text.slice(0, room), end = Math.max(...['. ', '? ', '! '].map(mark => head.lastIndexOf(mark)))
  return `${end > 0 ? head.slice(0, end + 1) : sentence(head.slice(0, head.lastIndexOf(' ')))} There's more on screen.`
}

/** The newest message the session finished, since `after` if given. A status line said after a reply is not one. */
export async function replyBrief(name: unknown, after: string | null, deps: BriefDeps): Promise<string> {
  const from = named(name, deps)
  if (typeof from === 'string') return from
  const since = after ? Date.parse(after) : NaN
  // Before the log: a turn that ends between the two reads is in the log.
  const working = await deps.working(from.thread) ? `${from.name} is still working. ` : ''
  const last = deps.chat(from.thread).findLast(m => m.from.who === 'session' && !m.latest && !(Date.parse(m.at) <= since))
  if (!last) return `${working}${after ? 'No reply yet.' : `${from.name} has said nothing.`}`
  const words = aloud(last.text) || 'a file, on screen'
  // While it works, the message may be about older work, so it is not put as an answer.
  return `${working}${working ? 'Its last message' : `${from.name} said`}: ${upTo(sentence(words), SAY_MAX - working.length - from.name.length - 40)}`
}

/** The answer to a request under /api/brief; undefined for any other. */
export async function webBrief(route: string, req: Request, deps: BriefDeps): Promise<Response | undefined> {
  const query = new URL(req.url).searchParams
  if (route === 'GET /api/brief') return Response.json(briefOf(await deps.board(), undefined, query.get('heard') ?? ''))
  if (route === 'GET /api/brief/reply') return Response.json({ say: await replyBrief(query.get('name'), query.get('after'), deps) })
  if (route === 'POST /api/brief/tell') return Response.json(await tellBrief(await req.json().catch(() => undefined), deps))
  if (route !== 'POST /api/brief/answer') return undefined
  return Response.json({ say: await answerBrief(await req.json().catch(() => undefined), deps) })
}
