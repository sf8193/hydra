// Hands-free: what an iPhone Shortcut reads aloud, and where it sends what was said back (docs for the Shortcut are the operator's own).
// Every reply is a sentence to speak, status 200. `question` is one string the Shortcut passes back untouched; it decides nothing: what it
// names must still wait on the board. Words only: no card is tapped and nothing is merged by voice.

import { randomUUID } from 'crypto'
import type { BoardResponse, PostRequest, WrittenTo } from '../shared/web-api.js'
import { boardOf } from '../web/board.js'

export type BriefDeps = {
  board: () => Promise<BoardResponse>
  isThreadId: (id: string) => boolean
  /** web-sends.ts: `went` says a key was sent already, `send` checks the question is still the one asked. */
  went: (thread: string, key: string) => boolean
  send: (thread: string, message: PostRequest) => Promise<{ id: string } | { refused: string } | 'later'>
}

/** About 40 seconds of speech. */
const SAY_MAX = 600
const ASK_MAX = 300

/** Words that sound right aloud: a link is its text, and addresses, commit ids and markdown marks are not read. */
export const aloud = (text: string): string => text
  .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/<?https?:\/\/[^\s>)]+>?/g, 'a link')
  .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g, '')
  .replace(/[`*#>|~]+/g, '')
  .replace(/\s+/g, ' ').replace(/ ([.,?!])/g, '$1').trim()

const cut = (text: string, max: number): string => text.length <= max ? text : `${text.slice(0, max).replace(/\s+\S*$/, '')}, and more`
const sentence = (text: string): string => /[.?!]$/.test(text) ? text : `${text}.`

/** Everything waiting, each with where a spoken answer would go, or why it can't be given by voice. */
function owedBy(res: BoardResponse) {
  const board = boardOf(res)
  return board.waiting.map(w => {
    const thread = board.threadOf(w.id)
    const screen = w.mark === 'stuck' ? 'stuck' : thread !== undefined && res.merges?.some(m => m.thread === thread) ? 'a merge' : !thread || !w.answers.length ? 'on screen only' : undefined
    return { ...w, thread, screen, session: thread === undefined ? undefined : board.writtenTo(thread) }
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
  const to = session === null || typeof session === 'string' || typeof (session as { crashed?: unknown })?.crashed === 'string'
  return typeof thread === 'string' && typeof key === 'string' && key && to && typeof ask === 'string' && ask ? q as Question : undefined
}

export function briefOf(res: BoardResponse, key: string = randomUUID()): { say: string; question?: string } {
  const owed = owedBy(res)
  if (!owed.length) return { say: 'Nothing needs you.' }
  const first = owed.find(w => !w.screen)
  const parts = [owed.length === 1 ? 'One needs you.' : `${owed.length} need you.`]
  if (first) {
    const ask = first.answers[0]!
    const card = res.cards?.[first.thread!]?.find(c => c.question === ask)
    const choices = card ? ` Choices: ${card.options.map(o => `${o.choice}, ${aloud(o.label)}`).join('; ')}.` : ''
    const more = first.answers.length > 1 ? ` They have ${first.answers.length - 1} more.` : ''
    parts.push(`${first.name} asks: ${sentence(cut(aloud(ask), ASK_MAX))}${choices}${more}`)
  }
  const rest = owed.filter(w => w !== first).map(w => w.screen ? `${w.name}, ${w.screen}` : w.name)
  if (rest.length) parts.push(`${first ? 'Also' : 'Answer on screen'}: ${rest.join('; ')}.`)
  return { say: cut(parts.join(' '), SAY_MAX), ...(first && { question: pack([first.thread!, key, first.session ?? null, first.answers[0]!]) }) }
}

const NOT_OPEN = 'Not sent: that question is no longer open.'

/** What to say after trying to send `text` as the answer to `question`. */
export async function answerBrief(body: unknown, deps: BriefDeps): Promise<string> {
  const { question, text } = (body ?? {}) as { question?: unknown; text?: unknown }
  const q = unpack(question)
  if (!q || !deps.isThreadId(q[0])) return NOT_OPEN
  if (typeof text !== 'string' || !text.trim()) return 'Not sent: I heard no words.'
  const [thread, key, session, ask] = q
  const res = await deps.board(), name = boardOf(res).nameOf(thread) ?? 'the session'
  // Its first send closed the question, so a repeat is told what happened before the board is asked.
  if (deps.went(thread, key)) return `Sent to ${name}.`
  if (!owedBy(res).some(w => !w.screen && w.thread === thread && w.answers.includes(ask))) return NOT_OPEN
  const outcome = await deps.send(thread, { key, text: text.trim(), asks: [ask], ...(session !== null && { session }) })
  if (outcome === 'later') return 'Not sent: sessions are still coming back. Try again in a minute.'
  return 'id' in outcome ? `Sent to ${name}.` : sentence(`Not sent: ${aloud(outcome.refused)}`)
}

/** The answer to a request under /api/brief; undefined for any other. */
export async function webBrief(route: string, req: Request, deps: BriefDeps): Promise<Response | undefined> {
  if (route === 'GET /api/brief') return Response.json(briefOf(await deps.board()))
  if (route !== 'POST /api/brief/answer') return undefined
  return Response.json({ say: await answerBrief(await req.json().catch(() => undefined), deps) })
}
