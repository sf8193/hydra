// The board's sessions as the rows of the tree. Pure.

import type { BoardGroup } from '../shared/session-group.js'
import type { BoardNeed, BoardSession, HomeBoard, HomeStatus } from '../shared/home-board.js'
import { OTHER_GROUP_ID } from '../shared/session-group.js'
import { nowMs } from '../shared/clock.js'
import { since } from './age.js'

export type Mark = 'working' | 'you' | 'stuck' | 'others'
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
  asks: string[]
  /** The ones a message can answer: not its state, which goes when that clears. */
  answers: string[]
  need?: string
  kids: number
  /** Sessions under a folded row that need the operator. */
  hiddenNeeds: number
}

/** `starting`: not connected yet, and not given up on. The server says which (BoardResponse.starting). */
type State = HomeStatus | 'starting'
const NONE: ReadonlySet<string> = new Set()

const WORDS: Record<State, string> = {
  starting: 'Starting',
  working: 'Working', idle: 'Idle', needs_you: 'Needs you', blocked: 'Blocked', disconnected: 'Disconnected', login_required: 'Login needed',
  usage_limit: 'Usage limit', out_of_usage: 'Usage limit', plan_mode: 'Plan mode', resume_prompt: 'Resume prompt', unknown_dialog: 'Stuck on a dialog',
}

/** By id: names are reused, and on the web every address is empty. */
const isOf = (need: BoardNeed, s: BoardSession) => need.session?.sessionId === s.sessionId

type Line = Pick<BoardNeed, 'text' | 'state'>
const textsOf = (lines: readonly Line[]) => lines.map(l => l.text)
const answersOf = (lines: readonly Line[]) => textsOf(lines.filter(l => !l.state))

function linesOf(board: HomeBoard, s: BoardSession): Line[] {
  const listed = board.onYou?.needs.filter(n => isOf(n, s)) ?? []
  if (listed.length) return listed
  // Listed under another session's line (it is that one's builder): that line asks it, once.
  if (board.onYou?.needs.some(n => n.folded?.some(f => isOf(f, s)))) return []
  const own = s.progress?.self
  const said = s.progress?.overview?.groups.find(g => g.kind === 'you')?.items[0] ?? (own?.holder === 'you' ? own : undefined)
  return said ? [{ text: said.move, state: said.state }] : s.holds || s.status.state === 'needs_you' ? [{ text: 'Needs you', state: true }] : []
}
const summary = (asks: string[]): string | undefined => asks.length > 1 ? `${asks[0]} (+${asks.length - 1} more)` : asks[0]

function markOf(state: State, need: string | undefined): Mark {
  if (state !== 'working' && state !== 'starting' && state !== 'idle' && state !== 'needs_you') return 'stuck'
  return need ? 'you' : state === 'idle' || state === 'needs_you' ? 'others' : 'working'
}

/** The server's tree: parents before children, and among siblings whatever needs the operator first. */
export function rows(board: HomeBoard, folded: ReadonlySet<string>, starting = NONE): Row[] {
  // Only the disconnection is explained by starting: a login, a dialog or a question shows as ever.
  const stateOf = (s: BoardSession): State => s.status.state === 'disconnected' && starting.has(s.sessionId) ? 'starting' : s.status.state
  const waits = (s: BoardSession): boolean => ['you', 'stuck'].includes(markOf(stateOf(s), summary(textsOf(linesOf(board, s)))))
  const needs = (s: BoardSession): number => (waits(s) ? 1 : 0) + (s.children ?? []).reduce((n, k) => n + needs(k), 0)

  const walk = (sessions: readonly BoardSession[], trail: boolean[], parent?: BoardSession, under?: string): Row[] => [...sessions]
    .sort((a, b) => Number(needs(b) > 0) - Number(needs(a) > 0))
    .flatMap((s, i, siblings) => {
      const depth = trail.length, last = i === siblings.length - 1, shut = folded.has(s.sessionId)
      const lines = linesOf(board, s), asks = textsOf(lines), need = summary(asks)
      const hiddenNeeds = shut ? needs(s) - (waits(s) ? 1 : 0) : 0
      const state = stateOf(s), own = markOf(state, need)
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
        asks: own === 'stuck' ? [WORDS[state], ...asks] : asks, answers: answersOf(lines),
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

/** One session that needs the operator: a row's, or one no row holds (it crashed, or is past the board's limit). */
export type Waiting = {
  /** The session's id; for a need that names none, its text. */
  id: string
  name: string; mark: 'you' | 'stuck'; asks: string[]; /** As a row's. */ answers: string[]
  /** The board's own lines for `asks`, where it lists them: when each was asked, and its card. */
  lines: BoardNeed[]
  /** Since when it has waited, ms, where the board says. */
  since?: number
  row?: Row
  /** What the session was on, as far as the board says. */
  work: string
}

/** A question, and the board's line behind it: none for a stuck session's status word. */
export type AskLine = { ask: string; line: BoardNeed | undefined }
/** Each of its `asks` with its own line: two may say the same words. Paired from the last, as the status word comes first. */
export const linesFor = (w: Waiting): AskLine[] => {
  let end = w.lines.length
  return w.asks.toReversed().map((ask): AskLine => {
    const at = w.lines.slice(0, end).findLastIndex(n => n.text === ask)
    return { ask, line: at < 0 ? undefined : w.lines[end = at] }
  }).reverse()
}

export const waitingOf = (r: Row): Waiting => ({ id: r.s.sessionId, name: r.s.name, mark: r.mark === 'stuck' ? 'stuck' : 'you', asks: r.asks, answers: r.answers, lines: [], row: r, work: r.s.description })

export const MAIN_WORK = 'hydra\'s main session'

/** Everything that needs the operator, the longest wait first. Home's count, its rows without a session and the question screen are all this list; that screen leaves out what is being answered. */
export function waiting(board: HomeBoard, starting = NONE, crashed = NONE): Waiting[] {
  const all = everyRow(board, starting), needs = board.onYou?.needs ?? []
  const oldest = (mine: BoardNeed[]) => mine.length ? Math.min(...mine.map(n => n.since)) : undefined
  // With no row a session has crashed, or is only off the board (idle over a day, past its limit) and as alive as ever.
  const work = (id: string, n: BoardNeed) => id === 'main' ? MAIN_WORK : !crashed.has(id) ? 'not on the board' : board.recent.find(r => r.name === n.session?.name && r.url === n.session.url)?.description ?? 'session ended'

  const rowless = new Map<string, BoardNeed[]>()
  for (const n of needs) if (!all.some(r => isOf(n, r.s))) rowless.set(n.session?.sessionId ?? n.text, [...rowless.get(n.session?.sessionId ?? n.text) ?? [], n])

  return [
    ...all.filter(r => r.need).map((r): Waiting => { const lines = needs.filter(n => isOf(n, r.s)); return { ...waitingOf(r), lines, since: oldest(lines) } }),
    ...[...rowless].map(([id, mine]): Waiting => ({ id, name: mine[0]!.session?.name ?? 'hydra', mark: crashed.has(id) ? 'stuck' : 'you', asks: textsOf(mine), answers: answersOf(mine), lines: mine, since: oldest(mine), work: work(id, mine[0]!) })),
  ].sort((a, b) => (a.since ?? Infinity) - (b.since ?? Infinity))
}

/** Past this a count says how old it is: the session may have gone on without sending its list. */
const PLAN_OLD_MS = 30 * 60_000
export const planLabel = ({ count, at }: { count: string; at: number }) => nowMs() - at > PLAN_OLD_MS ? `${count} (${since(at)})` : count

/** What it said it is on; its next step where it has not said, or an overview's lead. */
export const doing = (s: BoardSession): string => s.progress?.inFlight ?? s.progress?.self?.move ?? s.progress?.overview?.lead ?? ''
