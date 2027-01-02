// What the board says once its lists are put together: whose a chat is, what it needs, who runs in it. The page and the server both ask
// here, so neither joins the lists itself. Pure.

import type { Act, BoardResponse, ShownItem, WrittenTo } from '../shared/web-api.js'
import { itemAskKey, lineAskKey, type BoardNeed } from '../shared/home-board.js'
import { doneClears } from '../shared/quiet.js'
import { everyRow, hoist, linesFor, rows, waiting, type AskLine, type Row, type Waiting } from './tree.js'

/** The sessions running in a chat: a crashed one is not. */
const runningIn = (board: BoardResponse, thread: string): string[] =>
  board.own.filter(id => board.threads[id] === thread && !board.crashed.includes(id))

/** Which session a message typed in a chat now is for. Main has none to name: what waits for it goes to whichever main is back. */
export function writtenTo(board: BoardResponse, thread: string): WrittenTo | undefined {
  const crashed = thread === board.mainThread ? undefined : board.own.findLast(id => board.threads[id] === thread && board.crashed.includes(id))
  return runningIn(board, thread).at(-1) ?? (crashed === undefined ? undefined : { crashed })
}

export type AskedWith = { id: string } | { near: number } | undefined
export type Board = ReturnType<typeof boardOf>
/** Whether Done cleared this plain line, and its session has not asked again since. A cleared item is off the board hydra sends. */
const isCleared = (res: BoardResponse, n: BoardNeed): boolean => {
  const mine = n.session && !n.key && doneClears(n) ? res.quiet?.done?.[res.threads[n.session.sessionId]!]?.[n.session.sessionId] : undefined
  return !!mine && Object.hasOwn(mine, n.text) && n.since <= mine[n.text]!
}

/** The board without the reminders cleared one by one, unless their session has asked again since or has nothing else listed. */
function withoutCleared(res: BoardResponse): BoardResponse {
  const needs = res.board.onYou?.needs
  if (!res.quiet?.done || !needs) return res
  const hidden = new Set(needs.filter(n => isCleared(res, n)))
  const kept = needs.filter(n => !hidden.has(n) || !needs.some(m => !hidden.has(m) && m.session?.sessionId === n.session?.sessionId))
  return kept.length === needs.length ? res : { ...res, board: { ...res.board, onYou: { ...res.board.onYou!, needs: kept } } }
}

/** The overview items among what waits, for a Done to name: no `items` where there are none. */
export const itemsShown = (ws: readonly Waiting[]): { items?: ShownItem[] } => {
  const items = ws.flatMap(w => w.lines.flatMap(n => n.key ? [{ session: w.id, key: n.key, ask: n.text }] : []))
  return items.length ? { items } : {}
}

export function boardOf(whole: BoardResponse) {
  const res = withoutCleared(whole)
  const starting = new Set(res.starting), crashed = new Set(res.crashed)
  const all = waiting(res.board, starting, crashed)
  const later = res.quiet?.later ?? {}, muted = res.quiet?.muted ?? {}
  /** What of one can be put off: its questions, never a crash, a login, a dialog or a bare "Needs you". */
  const puttable = (w: (typeof all)[number]) => w.mark === 'you' ? w.answers : []
  const held = (w: (typeof all)[number]) => puttable(w).filter(a => later[res.threads?.[w.id]!]?.[a])
  const owed = all.flatMap(w => {
    const off = held(w)
    return !off.length ? [w] : off.length < w.asks.length ? [{ ...w, asks: w.asks.filter(a => !off.includes(a)), lines: w.lines.filter(n => !off.includes(n.text)) }] : []
  })
  /** What waits on the operator in a chat: its own session's, and any guest's. */
  const needsIn = (thread: string) => all.filter(w => res.threads[w.id] === thread)
  /** The board's lines a card is for: its own, or an item's it is filed under. */
  const isFor = (n: BoardNeed, id: string) => n.decision === id || !!n.cards?.includes(id)
  /** Of a session's lines, those one card asks. */
  const linesOf = (w: Waiting, card: string) => linesFor(w).filter(({ line }) => line && isFor(line, card))
  const askingFor = (thread: string, id: string) => needsIn(thread).flatMap(w => w.lines.filter(n => isFor(n, id)))
  /** When a chat's questions come back, if every one that can be put off is; `only`: counting just these. */
  const laterIn = (thread: string, only?: readonly string[]): number | undefined => {
    const mine = needsIn(thread), counted = (a: string) => !only || only.includes(a), off = mine.flatMap(held).filter(counted)
    return off.length && off.length === mine.flatMap(puttable).filter(counted).length ? Math.min(...off.map(a => later[thread]![a]!)) : undefined
  }
  /** Whether Done clears all that waits there. */
  const canDoneIn = (thread: string): boolean => plainIn(thread) && needsIn(thread).every(w => !carried(w) && w.lines.every(doneClears))
  const putOff = (thread: string, question: string): boolean => needsIn(thread).some(w => held(w).includes(question))
  const mergesIn = (thread: string): boolean => !!res.merges?.some(m => m.thread === thread)
  /** Whether the chat has a decision card or a merge to choose. */
  const callIn = (thread: string): boolean => !!res.cards?.[thread]?.length || mergesIn(thread)
  /** What waits there is only reminders: nothing to choose, and nothing stuck to restart. */
  const plainIn = (thread: string): boolean => {
    const mine = needsIn(thread)
    return mine.some(w => w.asks.length > 0) && !callIn(thread) && !mine.some(w => w.mark === 'stuck')
  }
  /** An overview's item names it as builder: its ask may be that item, listed under it and not among its own lines. */
  const carried = (w: Waiting) => !!res.board.onYou?.needs.some(n => [n, ...(n.folded ?? [])].some(m => m.chip?.name.toLowerCase() === w.name.toLowerCase()))
  const waits = new Set(owed.map(w => w.id))
  const under = (s: Row['s']): string[] => (s.children ?? []).flatMap(k => [k.sessionId, ...under(k)])
  /** A row all of whose lines, and all that is folded under it, are put-off questions reads as its session does, not as waiting on the operator. */
  const quieted = (r: Row): Row => {
    const thread = res.threads[r.s.sessionId]
    if (!thread) return r
    // What is folded away counts only while it waits on the operator now.
    const hiddenNeeds = r.hiddenNeeds && under(r.s).filter(id => waits.has(id)).length
    const off = r.mark === 'you' && !hiddenNeeds && r.asks.length > 0 && r.asks.every(a => later[thread]?.[a])
    // A folded parent with no lines of its own is 'you' only for what is under it.
    const quiet = off || (r.mark === 'you' && !hiddenNeeds && !r.asks.length)
    const working = r.s.status.state === 'working'
    return { ...r, hiddenNeeds, ...(muted[thread] !== undefined && { muted: muted[thread] }),
      ...(off && { later: Math.min(...r.asks.map(a => later[thread]![a]!)) }),
      ...(quiet && { mark: working ? 'working' as const : 'others' as const, status: working ? 'Working' : 'Idle' }) }
  }
  const every = everyRow(res.board, starting).map(quieted)
  const times = [...Object.values(later).flatMap(asks => Object.values(asks)), ...Object.values(muted).filter(until => until !== null)]
  /** The session whose chat it is: a guest's row shares it, and a long-idle owner has none. Last: crashed ones come first. */
  const ownerOf = (thread: string): string | undefined => res.own.findLast(id => res.threads[id] === thread)
  const rowOf = (thread: string): Row | undefined => { const owner = ownerOf(thread); return every.find(r => r.s.sessionId === owner) }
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
    laterIn,
    callIn, mergesIn,
    canDoneIn,
    /** Everything waiting in the chat is put off, so its block may read as quiet. */
    quietIn: (thread: string): boolean => {
      // A chat whose card is listed under another's line has no need of its own, and nothing put off.
      const mine = needsIn(thread)
      return mine.length > 0 && mine.every(w => w.asks.every(a => held(w).includes(a)))
    },
    puttableIn: (thread: string, only?: readonly string[]): string[] => needsIn(thread).flatMap(puttable).filter(a => !only || only.includes(a)),
    /** What Done does for one reminder, given the board's line for it (none for a bare "Needs you"): 'chat' for the chat's own, 'last' for its session's last reminder (closing the turn), its key for just that overview item, 'ask' for just those words, none where it would clear nothing or leave its session counted. */
    doneOf: (thread: string, w: Waiting, ask: string, line: BoardNeed | undefined): 'chat' | 'last' | 'ask' | { key: string } | undefined => {
      if (carried(w) || (line && !doneClears(line))) return undefined
      // Two items may say the same words, and each is its own; plain lines that do are one.
      const same = (l: BoardNeed) => l.text === ask && l.key === line?.key
      if (needsIn(thread).length === 1 && w.asks.every(a => a === ask) && w.lines.every(same) && canDoneIn(thread)) return 'chat'
      const last = plainIn(thread) && w.lines.every(doneClears) ? 'last' : undefined
      return w.lines.every(l => same(l) || isCleared(whole, l)) ? last : line?.key ? { key: line.key } : 'ask'
    },
    putOff,
    cardOff: (thread: string, id: string): boolean => askingFor(thread, id).some(n => putOff(thread, n.text)),
    /** The merges asked there and not put off, by what names each (`need`). */
    mergesDue: (thread: string): string[] => res.merges?.filter(m => m.thread === thread && !(m.ask && putOff(thread, m.ask))).map(m => m.need) ?? [],
    mutedIn: (thread: string): number | null | undefined => muted[thread],
    /** When something put off or muted next comes back. */
    wake: times.length ? Math.min(...times as number[]) : undefined,
    crashed: (id: string) => crashed.has(id),
    /** The chat of a session, when the board can name it. */
    threadOf: (id: string): string | undefined => res.threads?.[id],
    /** Whether writing in its chat reaches this session. */
    owns: (id: string) => res.own.includes(id),
    ownerOf, rowOf,
    needsIn,
    kidsOf: (row: Row) => every.filter(r => r.parent === row.s),
    nameOf: (thread: string): string | undefined => rowOf(thread)?.s.name ?? (thread === res.mainThread ? 'main' : undefined),
    runningIn: (thread: string) => runningIn(res, thread),
    writtenTo: (thread: string) => writtenTo(res, thread),
    /** Whether any of these questions still waits in the chat. */
    stillOpen: (thread: string, asks: readonly string[]) => needsIn(thread).some(w => w.asks.some(a => asks.includes(a))),
    /** The questions a tap in this chat answers. */
    answeredBy: (thread: string, act: Act): string[] => act.kind === 'answer'
      // An item several cards are filed under is still asked by the rest: withoutTapped.
      ? askingFor(thread, act.id).filter(n => n.cards === undefined || n.cards.length === 1).map(n => n.text)
      : res.merges?.filter(m => m.thread === thread && m.need === act.need).flatMap(m => m.ask ?? []) ?? [],
    /** The questions a card is for. */
    askedByCard: (thread: string, id: string): string[] => askingFor(thread, id).map(n => n.text),
    /** Of a session's questions, those left once these cards are answered: an item goes when every card filed under it has. */
    withoutTapped: (w: Waiting, cards: ReadonlySet<string>): string[] => {
      const gone = w.lines.filter(n => { const of = n.cards ?? (n.decision ? [n.decision] : []); return of.length > 0 && of.every(id => cards.has(id)) }).map(n => n.text)
      return w.asks.filter(a => !gone.includes(a))
    },
    linesOf,
    /** Of a session's questions, those no decision card in its chat asks. */
    besideCards: (w: Waiting): AskLine[] => {
      const cards = res.cards?.[res.threads[w.id]!] ?? []
      // A row's has no lines of its own (waitingOf).
      return linesFor({ ...w, lines: all.find(x => x.id === w.id)?.lines ?? [] }).filter(({ line }) => !line || !cards.some(c => isFor(line, c.id)))
    },
    /** What a session said as it asked each of its questions: that reply's id, or for a card when it was posted (ms). Undefined where hydra doesn't know. `card`: only what that one asks. */
    askedWith: (w: Waiting, card?: string): AskedWith[] => (card === undefined ? linesFor(w) : linesOf(w, card)).flatMap(({ line }): AskedWith[] => {
      if (!line || line.state) return []
      if (!res.own.includes(w.id)) return [undefined]
      const id = res.askedIn?.[w.id]?.[line.key ? itemAskKey(line.key, line.text) : lineAskKey(line.text)]
      return [id ? { id } : line.decision ? { near: line.since } : undefined]
    }),
    /** The status a restart would be asked from, if the session still has one. */
    statusOf: (id: string): string | undefined => every.find(r => r.s.sessionId === id)?.s.status.state ?? (crashed.has(id) ? 'crashed' : undefined),
  }
}
