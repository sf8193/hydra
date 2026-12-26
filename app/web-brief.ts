// Hands-free: what an iPhone Shortcut reads aloud, and where it sends what was said back (README, "Hands-free").
// A request the door lets in is answered with a sentence to speak, status 200. `question` is one string the Shortcut passes back untouched; it decides nothing: what it
// names must still wait on the board. Words only: no card is tapped and nothing is merged by voice.

import { randomUUID } from 'crypto'
import type { BoardResponse, PostRequest, WrittenTo } from '../shared/web-api.js'
import { boardOf } from '../web/board.js'
import type { Waiting } from '../web/tree.js'
import { isTypedCommand } from './typed-commands.js'
import { isWrittenTo } from './web-files.js'

export type BriefDeps = {
  board: () => Promise<BoardResponse>
  isThreadId: (id: string) => boolean
  /** web-sends.ts: `went` says a key was sent already, `send` checks the question is still the one asked. */
  went: (thread: string, key: string) => boolean
  send: (thread: string, message: PostRequest) => Promise<{ id: string } | { refused: string } | 'later'>
}

/** About 40 seconds of speech. */
const SAY_MAX = 600
/** A question and its choices longer than this is not read in part: it is answered on screen. */
const QUESTION_MAX = 450

/** Words that sound right aloud: a link is its text, and addresses, commit ids and markdown marks are not read. */
export const aloud = (text: string): string => text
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

export function briefOf(res: BoardResponse, key: string = randomUUID()): { say: string; question?: string } {
  const owed = owedBy(res)
  if (!owed.length) return { say: 'Nothing needs you.' }
  const first = owed.find(w => w.voice), to = first?.voice
  const parts = [owed.length === 1 ? 'One needs you.' : `${owed.length} need you.`, ...(to ? [to.spoken] : [])]
  // 30: the "Also" or "Answer on screen" that leads the list, and its ", and more".
  const room = SAY_MAX - parts.join(' ').length - 30
  const others = owed.filter(w => w !== first).map(w => w.screen ? `${w.name}, ${w.screen}` : w.name)
  const fit = others.filter((_, i) => others.slice(0, i + 1).join('; ').length <= room)
  const rest = `${fit.join('; ')}${fit.length < others.length ? ', and more' : ''}`
  if (others.length) parts.push(`${first ? 'Also' : 'Answer on screen'}: ${rest}.`)
  return { say: parts.join(' '), ...(to && { question: pack([to.thread, key, to.session ?? null, to.ask]) }) }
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
  const outcome = await deps.send(thread, { key, text: alone ? words : `You asked "${ask}" I say: ${words}`, asks: [ask], ...(session !== null && { session }) })
  if (outcome === 'later') return 'Not sent: sessions are still coming back. Try again in a minute.'
  return 'id' in outcome ? `Sent to ${name}.` : sentence(`Not sent: ${aloud(outcome.refused)}`)
}

/** The answer to a request under /api/brief; undefined for any other. */
export async function webBrief(route: string, req: Request, deps: BriefDeps): Promise<Response | undefined> {
  if (route === 'GET /api/brief') return Response.json(briefOf(await deps.board()))
  if (route !== 'POST /api/brief/answer') return undefined
  return Response.json({ say: await answerBrief(await req.json().catch(() => undefined), deps) })
}
