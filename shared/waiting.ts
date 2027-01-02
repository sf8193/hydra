// Who waits on the operator, and for what: the one list behind Home's count, the question screen, the phone's alerts and what is read aloud. Pure.

import { saidAskId, saidItemId, troubleAskId, type BoardNeed, type BoardSession, type HomeBoard, type HomeStatus } from './home-board.js'
import type { ProjectedAsk } from './project-board.js'
import type { BoardResponse, WrittenTo } from './web-api.js'

export type Mark = 'working' | 'you' | 'stuck' | 'others'
/** `starting`: not connected yet, and not given up on. The server says which (BoardResponse.starting). */
type State = HomeStatus | 'starting'
const NONE: ReadonlySet<string> = new Set()

export const WORDS: Record<State, string> = {
  starting: 'Starting',
  working: 'Working', idle: 'Idle', needs_you: 'Needs you', blocked: 'Blocked', disconnected: 'Disconnected', login_required: 'Login needed',
  usage_limit: 'Usage limit', out_of_usage: 'Usage limit', plan_mode: 'Plan mode', resume_prompt: 'Resume prompt', unknown_dialog: 'Stuck on a dialog',
}

/** One thing asked. `id`: what it is named by, however it is worded. `state`: hydra's line on the session, which no message answers. `need`: the board's own line for it, where it lists one. */
export type AskLine = { id: string; text: string; state?: true; need?: BoardNeed }
/** One session that needs the operator. */
export type Waiting = {
  /** The session's id; for a need that names none, its text. */
  id: string
  name: string; mark: 'you' | 'stuck'; asks: AskLine[]
  /** Since when it has waited, ms, where the board says. */
  since?: number
}

/** By id: names are reused, and on the web every address is empty. */
const isOf = (need: BoardNeed, s: BoardSession) => need.session?.sessionId === s.sessionId
/** An older hydra's line has no id: its words are all there is. */
const lineOf = (need: BoardNeed): AskLine => ({ id: need.askId ?? saidAskId(need.session?.sessionId ?? '', need.text), text: need.text, ...(need.state && { state: need.state }), need })

// Only the disconnection is explained by starting: a login, a dialog or a question shows as ever.
export const stateOf = (s: BoardSession, starting: ReadonlySet<string>): State => s.status.state === 'disconnected' && starting.has(s.sessionId) ? 'starting' : s.status.state
/** What a stuck session says: its state, then its asks. Once, where the board lists that state as a need of its own. */
export const stuckLines = (s: BoardSession, state: State, asks: AskLine[]): AskLine[] => {
  const id = troubleAskId(s.sessionId, s.status.state)
  return asks.some(a => a.id === id) ? asks : [{ id, text: WORDS[state], state: true }, ...asks]
}

export function linesOf(board: HomeBoard, s: BoardSession): AskLine[] {
  const listed = board.onYou?.needs.filter(n => isOf(n, s)) ?? []
  if (listed.length) return listed.map(lineOf)
  // Listed under another session's line (it is that one's builder): that line asks it, once.
  if (board.onYou?.needs.some(n => n.folded?.some(f => isOf(f, s)))) return []
  const own = s.progress?.self, item = s.progress?.overview?.groups.find(g => g.kind === 'you')?.items[0]
  const said = item ?? (own?.holder === 'you' ? own : undefined)
  return said ? [{ id: item ? item.askId ?? saidItemId(s.sessionId, item.key) : saidAskId(s.sessionId, said.move), text: said.move, ...(said.state && { state: said.state }) }]
    : s.holds || s.status.state === 'needs_you' ? [{ id: troubleAskId(s.sessionId, 'attention'), text: 'Needs you', state: true }] : []
}

export function markOf(state: State, asks: boolean): Mark {
  if (state !== 'working' && state !== 'starting' && state !== 'idle' && state !== 'needs_you') return 'stuck'
  return asks ? 'you' : state === 'idle' || state === 'needs_you' ? 'others' : 'working'
}

/** Everything that needs the operator, the longest wait first: the board's sessions, then those it has no row for (crashed, or past its limit). */
export function waiting(board: HomeBoard, starting = NONE, crashed = NONE): Waiting[] {
  const all = (list: readonly BoardSession[]): BoardSession[] => list.flatMap(s => [s, ...all(s.children ?? [])])
  const sessions = all(board.sessions), oldest = (asks: readonly AskLine[]) => { const at = asks.flatMap(a => a.need?.since ?? []); return at.length ? { since: Math.min(...at) } : {} }
  const rowless = Map.groupBy((board.onYou?.needs ?? []).filter(n => !sessions.some(s => isOf(n, s))), n => n.session?.sessionId ?? n.text)
  return [
    ...sessions.flatMap((s): Waiting[] => {
      const asks = linesOf(board, s), state = stateOf(s, starting), mark = markOf(state, asks.length > 0)
      return mark === 'stuck' ? [{ id: s.sessionId, name: s.name, mark, asks: stuckLines(s, state, asks), ...oldest(asks) }] : asks.length ? [{ id: s.sessionId, name: s.name, mark: 'you', asks, ...oldest(asks) }] : []
    }),
    ...[...rowless].map(([id, needs]): Waiting => { const asks = needs.map(lineOf); return { id, name: needs[0]!.session?.name ?? 'hydra', mark: crashed.has(id) ? 'stuck' : 'you', asks, ...oldest(asks) } }),
  ].sort((a, b) => (a.since ?? Infinity) - (b.since ?? Infinity))
}

/** What a message can answer: not a session's state, which goes when that clears. */
export const answersOf = (w: Waiting): AskLine[] => w.asks.filter(a => !a.state)

/** Until when an ask is put off, if it is. A session's trouble never is. */
export const snoozedOn = (res: Pick<BoardResponse, 'quiet'>, ask: AskLine): number | undefined => ask.state ? undefined : res.quiet?.snoozedUntil?.[ask.id]

/** Those with something not put off, without what is. */
export const owedOf = <W extends Waiting>(res: Pick<BoardResponse, 'quiet'>, all: readonly W[]): W[] => all.flatMap(w => {
  const asks = w.mark === 'stuck' ? w.asks : w.asks.filter(a => !snoozedOn(res, a))
  return asks.length ? [{ ...w, asks }] : []
})

/** When something put off or muted next comes back. */
export const nextWake = ({ quiet }: Pick<BoardResponse, 'quiet'>): number | undefined => {
  const times = [...Object.values(quiet?.snoozedUntil ?? {}), ...Object.values(quiet?.mutedThreads ?? {})].filter(until => until !== null)
  return times.length ? Math.min(...times) : undefined
}

/** The sessions running in a chat: a crashed one is not. */
export const runningIn = (board: BoardResponse, thread: string): string[] =>
  board.own.filter(id => board.threads[id] === thread && !board.crashed.includes(id))

/** Which session a message typed in a chat now is for. Main has none to name: what waits for it goes to whichever main is back. */
export function writtenTo(board: BoardResponse, thread: string): WrittenTo | undefined {
  const crashed = thread === board.mainThread ? undefined : board.own.findLast(id => board.threads[id] === thread && board.crashed.includes(id))
  return runningIn(board, thread).at(-1) ?? (crashed === undefined ? undefined : { crashed })
}

export type MergeAsk = ProjectedAsk & { prUrl: string }
export const isMerge = (a: ProjectedAsk): a is MergeAsk => 'prUrl' in a && !!a.prUrl
/** The asks to merge a PR that a chat shows: those made there, and those the board draws on a line of its session, such as a child's. */
export const mergesIn = ({ asks, board, threads }: BoardResponse, thread: string): MergeAsk[] => (asks ?? []).filter((a): a is MergeAsk =>
  isMerge(a) && (a.threadId === thread || !!board.onYou?.needs.some(n => n.askId === a.askId && threads[n.session?.sessionId ?? ''] === thread)))
/** Whether the chat has a decision card or a merge to choose. */
export const callIn = (res: BoardResponse, thread: string): boolean => !!res.cards?.[thread]?.length || mergesIn(res, thread).length > 0

/** Whether any of these asks still waits in the chat. A row may ask what no ask of the board names. */
export const stillOpen = (res: BoardResponse, thread: string, askIds: readonly string[]): boolean =>
  !!res.asks?.some(a => a.threadId === thread && askIds.includes(a.askId)) || waitingIn(res, thread).some(w => w.asks.some(a => askIds.includes(a.id)))

/** Everything that waits, put off or not. */
export const waitingOn = (res: BoardResponse): Waiting[] => waiting(res.board, new Set(res.starting), new Set(res.crashed))
/** What of it waits in a chat: its own session's, and any guest's. */
export const waitingIn = (res: BoardResponse, thread: string, all = waitingOn(res)): Waiting[] =>
  all.filter(w => res.threads[w.id] === thread)
