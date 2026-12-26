// What the board says once its lists are put together: whose a chat is, what it needs, who runs in it. The page and the server both ask
// here, so neither joins the lists itself. Pure.

import type { BoardResponse, WrittenTo } from '../shared/web-api.js'
import { everyRow, hoist, rows, waiting, type Row } from './tree.js'

/** The sessions running in a chat: a crashed one is not. */
const runningIn = (board: BoardResponse, thread: string): string[] =>
  board.own.filter(id => board.threads[id] === thread && !board.crashed.includes(id))

/** Which session a message typed in a chat now is for. Main has none to name: what waits for it goes to whichever main is back. */
export function writtenTo(board: BoardResponse, thread: string): WrittenTo | undefined {
  const crashed = thread === board.mainThread ? undefined : board.own.findLast(id => board.threads[id] === thread && board.crashed.includes(id))
  return runningIn(board, thread).at(-1) ?? (crashed === undefined ? undefined : { crashed })
}

export type Board = ReturnType<typeof boardOf>
export function boardOf(res: BoardResponse) {
  const starting = new Set(res.starting), crashed = new Set(res.crashed)
  const every = everyRow(res.board, starting), owed = waiting(res.board, starting, crashed)
  /** The session whose chat it is: a guest's row shares it, and a long-idle owner has none. Last: crashed ones come first. */
  const ownerOf = (thread: string): string | undefined => res.own.findLast(id => res.threads[id] === thread)
  const rowOf = (thread: string): Row | undefined => { const owner = ownerOf(thread); return every.find(r => r.s.sessionId === owner) }
  /** What waits on the operator in a chat: its own session's, and any guest's. */
  const needsIn = (thread: string) => owed.filter(w => res.threads[w.id] === thread)
  return {
    /** Every session with a row, whatever is folded. */
    every,
    /** Everything that needs the operator, and of it what no row holds. */
    waiting: owed, rowless: owed.filter(w => !w.row),
    rows: (folded: ReadonlySet<string>) => rows(res.board, folded, starting),
    /** The sidebar's: the sessions of the starred chats first, so a handoff keeps its star. */
    starredFirst: (chats: readonly string[], folded: ReadonlySet<string>): Row[] =>
      hoist(res.board.sessions, new Set(chats.flatMap(t => ownerOf(t) ?? []))).flatMap(sessions => rows({ ...res.board, sessions }, folded, starting)),
    crashed: (id: string) => crashed.has(id),
    /** The chat of a session, when the board can name it. */
    threadOf: (id: string): string | undefined => res.threads[id],
    /** Whether writing in its chat reaches this session. */
    owns: (id: string) => res.own.includes(id),
    ownerOf, rowOf, needsIn,
    kidsOf: (row: Row) => every.filter(r => r.parent === row.s),
    nameOf: (thread: string): string | undefined => rowOf(thread)?.s.name ?? (thread === res.mainThread ? 'main' : undefined),
    runningIn: (thread: string) => runningIn(res, thread),
    writtenTo: (thread: string) => writtenTo(res, thread),
    /** Whether any of these questions still waits in the chat. */
    stillOpen: (thread: string, asks: readonly string[]) => needsIn(thread).some(w => w.asks.some(a => asks.includes(a))),
    /** The status a restart would be asked from, if the session still has one. */
    statusOf: (id: string): string | undefined => every.find(r => r.s.sessionId === id)?.s.status.state ?? (crashed.has(id) ? 'crashed' : undefined),
  }
}
