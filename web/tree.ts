// The board's sessions as the rows of the tree. Pure.

import type { BoardGroup } from '../shared/session-group.js'
import type { BoardSession, HomeBoard } from '../shared/home-board.js'
import { OTHER_GROUP_ID } from '../shared/session-group.js'
import { nowMs } from '../shared/clock.js'
import { linesOf, markOf, stateOf, statusLine, waiting as whoWaits, WORDS, type AskLine, type Mark, type Waiting as Waits } from '../shared/waiting.js'
import { since } from './age.js'

export type Row = {
  s: BoardSession; depth: number; parent?: BoardSession
  /** Its root session's group, so a tree is never split across two. */
  group?: string
  /** The lines from parents: the column of each, and whether it stops here, joins here or passes by. */
  guides: { col: number; kind: 'pass' | 'tee' | 'last' }[]
  mark: Mark; status: string
  /** Alerts off: until when, null until turned on. */
  muted?: number | null
  /** Its questions are put off until then. */
  later?: number
  /** What it needs of the operator: every question in full, and the one line a row has room for. */
  asks: AskLine[]
  need?: string
  kids: number
  /** Sessions under a folded row that need the operator. */
  hiddenNeeds: number
}

const NONE: ReadonlySet<string> = new Set()
const summary = (asks: readonly AskLine[]): string | undefined => asks.length > 1 ? `${asks[0]!.text} (+${asks.length - 1} more)` : asks[0]?.text

/** The server's tree: parents before children, and among siblings whatever needs the operator first. */
export function rows(board: HomeBoard, folded: ReadonlySet<string>, starting = NONE): Row[] {
  const waits = (s: BoardSession): boolean => ['you', 'stuck'].includes(markOf(stateOf(s, starting), linesOf(board, s).length > 0))
  const needs = (s: BoardSession): number => (waits(s) ? 1 : 0) + (s.children ?? []).reduce((n, k) => n + needs(k), 0)

  const walk = (sessions: readonly BoardSession[], trail: boolean[], parent?: BoardSession, under?: string): Row[] => [...sessions]
    .sort((a, b) => Number(needs(b) > 0) - Number(needs(a) > 0))
    .flatMap((s, i, siblings) => {
      const depth = trail.length, last = i === siblings.length - 1, shut = folded.has(s.sessionId)
      const asks = linesOf(board, s), need = summary(asks)
      const hiddenNeeds = shut ? needs(s) - (waits(s) ? 1 : 0) : 0
      const state = stateOf(s, starting), own = markOf(state, asks.length > 0)
      const group = parent ? under : s.group
      const guides: Row['guides'] = depth ? [
        ...trail.slice(1).flatMap((more, col) => more ? [{ col, kind: 'pass' as const }] : []),
        { col: depth - 1, kind: last ? 'last' : 'tee' },
      ] : []
      const row: Row = {
        s, depth, parent, guides, status: WORDS[state], ...(group !== undefined && { group }),
        mark: hiddenNeeds && own !== 'stuck' ? 'you' : own,
        // A stuck session that also asks says both: the question can't be answered until it is unstuck.
        need: own === 'stuck' ? [WORDS[state], need].filter(Boolean).join(' · ') : need,
        asks: own === 'stuck' ? [statusLine(s, state), ...asks] : asks,
        kids: s.children?.length ?? 0, hiddenNeeds,
      }
      return [row, ...(shut ? [] : walk(s.children ?? [], [...trail, !last], s, group))]
    })

  return walk(board.sessions, [])
}

const OTHER: BoardGroup = { id: OTHER_GROUP_ID, label: 'Other' }

/** The groups a chat can be in, the one for none last. */
const withOther = (groups: readonly BoardGroup[]): BoardGroup[] => [...groups, OTHER]

/** What the move call takes: null for no group. */
export const moveChoices = (groups: readonly BoardGroup[], at: string | undefined) =>
  withOther(groups).map(g => ({ id: g === OTHER ? null : g.id, label: g.label, current: g.id === (at ?? OTHER.id) }))

/** `shown` by group, in the groups' order, those with no row left out. `count` and `needs` are of `every`, so a folded parent hides neither. */
export function grouped(groups: readonly BoardGroup[], shown: readonly Row[], every: readonly Row[]) {
  return withOther(groups).flatMap(({ id, label }) => {
    const mine = (r: Row) => (r.group ?? OTHER.id) === id
    const rows = shown.filter(mine)
    if (!rows.length) return []
    const all = every.filter(mine)
    return [{ id, label, rows, count: all.length, needs: all.filter(r => r.need && !r.later).length }]
  })
}

export const FILTERS = [['all', 'All'], ['you', 'Needs you'], ['working', 'Working'], ['stuck', 'Stuck']] as const
export type Filter = typeof FILTERS[number][0]

/** Whether a row or a need belongs under a filter. A stuck one needs the operator too. */
export const passes = (filter: Filter, mark: Row['mark'], asks: boolean): boolean => filter === 'all' || (filter === 'you' ? asks : mark === filter)

/** Of `rows`, those `keep` takes and every session above one, in the tree's order. */
export function withParents(rows: readonly Row[], keep: (r: Row) => boolean): Row[] {
  const byId = new Map(rows.map(r => [r.s.sessionId, r]))
  const kept = new Set<Row>()
  for (const r of rows) if (keep(r)) for (let at: Row | undefined = r; at && !kept.has(at); at = at.parent && byId.get(at.parent.sessionId)) kept.add(at)
  return rows.filter(r => kept.has(r))
}

/** The starred sessions taken out of the tree, each with what is under it, and the tree without them. A starred child of one comes out too. */
export function hoist(sessions: readonly BoardSession[], ids: ReadonlySet<string>): [starred: BoardSession[], rest: BoardSession[]] {
  const starred: BoardSession[] = []
  const strip = (list: readonly BoardSession[]): BoardSession[] => list.flatMap(s => {
    const kept = s.children ? { ...s, children: strip(s.children) } : s
    if (!ids.has(s.sessionId)) return [kept]
    starred.push(kept)
    return []
  })
  const rest = strip(sessions)
  return [starred, rest]
}

/** Every session, whatever is folded. */
export const everyRow = (board: HomeBoard, starting = NONE): Row[] => rows(board, NONE, starting)

/** One that waits on the operator, as the page draws it: with its row, where it has one (it crashed, or is past the board's limit), and what it was on, as far as the board says. */
export type Waiting = Waits & { row?: Row; work: string }

export const waitingOf = (r: Row): Waiting => ({ id: r.s.sessionId, name: r.s.name, mark: r.mark === 'stuck' ? 'stuck' : 'you', asks: r.asks, row: r, work: r.s.description })

export const MAIN_WORK = 'hydra\'s main session'

/** shared/waiting.ts, as drawn. */
export function waiting(board: HomeBoard, starting = NONE, crashed = NONE, every = everyRow(board, starting)): Waiting[] {
  const rows = new Map(every.map(r => [r.s.sessionId, r]))
  // With no row a session has crashed, or is only off the board (idle over a day, past its limit) and as alive as ever.
  const work = ({ id, name, asks }: Waits) => id === 'main' ? MAIN_WORK : !crashed.has(id) ? 'not on the board' : board.recent.find(r => r.name === name && r.url === asks[0]?.need?.session?.url)?.description ?? 'session ended'
  return whoWaits(board, starting, crashed).map(w => { const row = rows.get(w.id); return { ...w, ...(row && { row }), work: row?.s.description ?? work(w) } })
}

/** Past this a count says how old it is: the session may have gone on without sending its list. */
const PLAN_OLD_MS = 30 * 60_000
export const planLabel = ({ count, at }: { count: string; at: number }) => nowMs() - at > PLAN_OLD_MS ? `${count} (${since(at)})` : count

/** What it said it is on; its next step where it has not said, or an overview's lead. */
export const doing = (s: BoardSession): string => s.progress?.inFlight ?? s.progress?.self?.move ?? s.progress?.overview?.lead ?? ''
