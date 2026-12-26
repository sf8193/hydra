// What the board says once its lists are put together: whose a chat is, what it needs, who runs in it. The page and the server both ask
// here, so neither joins the lists itself. Pure.

import type { BoardResponse } from '../shared/web-api.js'
import { everyRow, rows, runningIn, waiting, writtenTo, type Row } from './tree.js'

export type Board = ReturnType<typeof boardOf>
export function boardOf(res: BoardResponse) {
  const starting = new Set(res.starting), crashed = new Set(res.crashed)
  const all = waiting(res.board, starting, crashed)
  const later = res.quiet?.later ?? {}, muted = res.quiet?.muted ?? {}
  /** What of one can be put off: its questions, never a crash, a login, a dialog or a bare "Needs you". */
  const puttable = (w: (typeof all)[number]) => w.mark === 'you' ? w.answers : []
  const held = (w: (typeof all)[number]) => puttable(w).filter(a => later[res.threads?.[w.id]!]?.[a])
  const owed = all.flatMap(w => {
    const off = held(w)
    return !off.length ? [w] : off.length < w.asks.length ? [{ ...w, asks: w.asks.filter(a => !off.includes(a)) }] : []
  })
  /** When a chat's questions come back, if every one of them is put off. */
  const laterIn = (thread: string): number | undefined => {
    const mine = all.filter(w => res.threads[w.id] === thread && w.mark === 'you')
    return mine.length && mine.every(w => held(w).length === w.asks.length) ? Math.min(...mine.flatMap(w => w.asks.map(a => later[thread]![a]!))) : undefined
  }
  const quieted = (r: Row): Row => {
    const thread = res.threads[r.s.sessionId]
    if (!thread) return r
    const until = r.need ? laterIn(thread) : undefined
    return { ...r, ...(muted[thread] !== undefined && { muted: muted[thread] }), ...(until && { later: until }) }
  }
  const every = everyRow(res.board, starting).map(quieted)
  const times = [...Object.values(later).flatMap(asks => Object.values(asks)), ...Object.values(muted).filter(until => until !== null)]
  /** The session whose chat it is: a guest's row shares it, and a long-idle owner has none. Last: crashed ones come first. */
  const ownerOf = (thread: string): string | undefined => res.own.findLast(id => res.threads[id] === thread)
  const rowOf = (thread: string): Row | undefined => { const owner = ownerOf(thread); return every.find(r => r.s.sessionId === owner) }
  /** What waits on the operator in a chat: its own session's, and any guest's. */
  const needsIn = (thread: string) => all.filter(w => res.threads[w.id] === thread)
  return {
    /** Every session with a row, whatever is folded. */
    every,
    /** Everything that needs the operator, and of it what no row holds. */
    waiting: owed, rowless: all.filter(w => !w.row),
    rows: (folded: ReadonlySet<string>) => rows(res.board, folded, starting).map(quieted),
    laterIn,
    puttableIn: (thread: string): string[] => needsIn(thread).flatMap(puttable),
    putOff: (thread: string, question: string): boolean => !!later[thread]?.[question],
    mutedIn: (thread: string): number | null | undefined => muted[thread],
    /** When something put off or muted next comes back. */
    wake: times.length ? Math.min(...times as number[]) : undefined,
    crashed: (id: string) => crashed.has(id),
    /** The chat of a session, when the board can name it. */
    threadOf: (id: string): string | undefined => res.threads?.[id],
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
