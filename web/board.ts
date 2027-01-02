// What the board says once its lists are put together: whose a chat is, what it needs, who runs in it. Pure.

import type { Act, BoardResponse, DoneTarget } from '../shared/web-api.js'
import type { BoardNeed } from '../shared/home-board.js'
import type { ProjectedAsk } from '../shared/project-board.js'
import { answersOf, callIn, mergesIn, nextWake, owedOf, runningIn, snoozedOn, stillOpen, writtenTo, type AskLine } from '../shared/waiting.js'
import { everyRow, hoist, rows, waiting, type Row, type Waiting } from './tree.js'

export type AskedWith = { id: string } | { near: number } | undefined
export type Board = ReturnType<typeof boardOf>

export const answerIds = (w: Waiting): string[] => answersOf(w).map(a => a.id)

export function boardOf(res: BoardResponse) {
  const starting = new Set(res.starting), crashed = new Set(res.crashed)
  const asks = new Map((res.asks ?? []).map(a => [a.askId, a]))
  const raw = everyRow(res.board, starting), all = waiting(res.board, starting, crashed, raw), owed = owedOf(res, all)
  const muted = res.quiet?.mutedThreads ?? {}
  const offUntil = (a: AskLine) => snoozedOn(res, a)
  /** What of one can be put off: its questions, never a crash, a login, a dialog or a bare "Needs you". */
  const puttable = (w: Waiting): AskLine[] => w.mark === 'you' ? w.asks.filter(a => !a.state && asks.get(a.id)?.canSnooze) : []
  /** What waits on the operator in a chat: its own session's, and any guest's. */
  const needsIn = (thread: string) => all.filter(w => res.threads[w.id] === thread)
  const puttableIn = (thread: string, only?: readonly string[]): AskLine[] => needsIn(thread).flatMap(puttable).filter(a => !only || only.includes(a.id))
  /** The board's lines a card is for: its own, or an item's it is filed under. */
  const isFor = (n: BoardNeed | undefined, id: string) => n?.decision === id || !!n?.cards?.includes(id)
  /** Of a session's lines, those one card asks. */
  const linesOf = (w: Waiting, card: string) => w.asks.filter(a => isFor(a.need, card))
  const askingFor = (thread: string, id: string) => needsIn(thread).flatMap(w => linesOf(w, id))
  /** Done on these: absent where it would leave one of them. */
  const doneOf = (lines: readonly AskLine[]): [DoneTarget, ...DoneTarget[]] | undefined => {
    const ids = new Set(lines.map(a => a.id))
    const [first, ...rest] = [...ids].flatMap((id): DoneTarget[] => { const ask = asks.get(id); return ask?.canDone ? [{ askId: id, rev: ask.rev }] : [] })
    return first && rest.length === ids.size - 1 ? [first, ...rest] : undefined
  }
  const waits = new Set(owed.map(w => w.id))
  const under = (s: Row['s']): string[] => (s.children ?? []).flatMap(k => [k.sessionId, ...under(k)])
  /** A row all of whose lines, and all that is folded under it, are put-off questions reads as its session does, not as waiting on the operator. */
  const quieted = (r: Row): Row => {
    const thread = res.threads[r.s.sessionId]
    if (!thread) return r
    // What is folded away counts only while it waits on the operator now.
    const hiddenNeeds = r.hiddenNeeds && under(r.s).filter(id => waits.has(id)).length
    const back = r.asks.map(offUntil)
    const off = r.mark === 'you' && !hiddenNeeds && r.asks.length > 0 && back.every(until => until !== undefined)
    // A folded parent with no lines of its own is 'you' only for what is under it.
    const quiet = off || (r.mark === 'you' && !hiddenNeeds && !r.asks.length)
    const working = r.s.status.state === 'working'
    return { ...r, hiddenNeeds, ...(muted[thread] !== undefined && { muted: muted[thread] }),
      ...(off && { later: Math.min(...back) }),
      ...(quiet && { mark: working ? 'working' as const : 'others' as const, status: working ? 'Working' : 'Idle' }) }
  }
  const every = raw.map(quieted)
  /** The session whose chat it is: a guest's row shares it, and a long-idle owner has none. Last: crashed ones come first. */
  const ownerOf = (thread: string): string | undefined => res.own.findLast(id => res.threads[id] === thread)
  const rowOf = (thread: string): Row | undefined => { const owner = ownerOf(thread); return every.find(r => r.s.sessionId === owner) }
  const nameOf = (thread: string): string | undefined => rowOf(thread)?.s.name ?? (thread === res.mainThread ? 'main' : undefined)
  return {
    /** Every session with a row, whatever is folded. */
    every,
    /** Everything that needs the operator, and of it what no row holds. */
    waiting: owed, rowless: all.filter(w => !w.row),
    rows: (folded: ReadonlySet<string>) => rows(res.board, folded, starting).map(quieted),
    /** The sidebar's: the sessions of the starred chats, so a handoff keeps its star, and apart from them the rest. */
    starredSplit: (chats: readonly string[], folded: ReadonlySet<string>): [starred: Row[], rest: Row[]] => {
      const [starred, rest] = hoist(res.board.sessions, new Set(chats.flatMap(t => ownerOf(t) ?? [])))
      const drawn = (sessions: typeof starred) => rows({ ...res.board, sessions }, folded, starting).map(quieted)
      return [drawn(starred), drawn(rest)]
    },
    /** What a line asks, as hydra's own list of asks has it. */
    askOf: (line: AskLine): ProjectedAsk | undefined => asks.get(line.id),
    /** When a chat's questions come back, if every one that can be put off is; `only`: counting just these. */
    laterIn: (thread: string, only?: readonly string[]): number | undefined => {
      const back = puttableIn(thread, only).map(offUntil)
      return back.length && back.every(until => until !== undefined) ? Math.min(...back) : undefined
    },
    /** Whether the chat has a decision card or a merge to choose. */
    callIn: (thread: string): boolean => callIn(res, thread),
    mergesIn: (thread: string) => mergesIn(res, thread),
    doneOf,
    /** Everything waiting in the chat is put off, so its block may read as quiet. */
    quietIn: (thread: string): boolean => {
      // A chat whose card is listed under another's line has no need of its own, and nothing put off.
      const mine = needsIn(thread)
      return mine.length > 0 && mine.every(w => w.mark === 'you' && w.asks.every(a => offUntil(a) !== undefined))
    },
    puttableIn: (thread: string, only?: readonly string[]): string[] => puttableIn(thread, only).map(a => a.id),
    putOff: (line: AskLine): boolean => offUntil(line) !== undefined,
    cardOff: (thread: string, id: string): boolean => askingFor(thread, id).some(a => offUntil(a) !== undefined),
    /** The merges asked there and not put off, by ask. */
    mergesDue: (thread: string): string[] => mergesIn(res, thread).map(a => a.askId).filter(id => res.quiet?.snoozedUntil?.[id] === undefined),
    mutedIn: (thread: string): number | null | undefined => muted[thread],
    /** When something put off or muted next comes back. */
    wake: nextWake(res),
    crashed: (id: string) => crashed.has(id),
    /** The chat of a session, when the board can name it. */
    threadOf: (id: string): string | undefined => res.threads?.[id],
    /** Whether writing in its chat reaches this session. */
    owns: (id: string) => res.own.includes(id),
    ownerOf, rowOf, nameOf,
    needsIn,
    kidsOf: (row: Row) => every.filter(r => r.parent === row.s),
    runningIn: (thread: string) => runningIn(res, thread),
    writtenTo: (thread: string) => writtenTo(res, thread),
    /** Whether any of these questions still waits in the chat. */
    stillOpen: (thread: string, askIds: readonly string[]) => stillOpen(res, thread, askIds),
    /** The questions a tap in this chat answers. */
    answeredBy: (thread: string, act: Act): string[] => act.kind === 'merge' ? [act.askId]
      // An item several cards are filed under is still asked by the rest: withoutTapped.
      : askingFor(thread, act.id).filter(({ need }) => need?.cards === undefined || need.cards.length === 1).map(a => a.id),
    /** The questions a card is for. */
    askedByCard: (thread: string, id: string): string[] => askingFor(thread, id).map(a => a.id),
    /** Of a session's questions, those left once these cards are answered: an item goes when every card filed under it has. */
    withoutTapped: (w: Waiting, cards: ReadonlySet<string>): AskLine[] =>
      w.asks.filter(({ need: n }) => { const of = n?.cards ?? (n?.decision ? [n.decision] : []); return !of.length || !of.every(id => cards.has(id)) }),
    linesOf,
    /** Of a session's questions, those no decision card in its chat asks. */
    besideCards: (w: Waiting): AskLine[] => w.asks.filter(a => !res.cards?.[res.threads[w.id]!]?.some(c => isFor(a.need, c.id))),
    /** What a session said as it asked each of its questions: that reply's id, or for a card when it was posted (ms). Undefined where hydra doesn't know. `card`: only what that one asks. */
    askedWith: (w: Waiting, card?: string): AskedWith[] => (card === undefined ? w.asks : linesOf(w, card)).flatMap((line): AskedWith[] => {
      if (!line.need || line.state) return []
      if (!res.own.includes(w.id)) return [undefined]
      const ask = asks.get(line.id), id = ask && 'contextMsgId' in ask ? ask.contextMsgId : undefined
      return [id ? { id } : line.need.decision ? { near: line.need.since } : undefined]
    }),
    /** The status a restart would be asked from, if the session still has one. */
    statusOf: (id: string): string | undefined => every.find(r => r.s.sessionId === id)?.s.status.state ?? (crashed.has(id) ? 'crashed' : undefined),
  }
}
