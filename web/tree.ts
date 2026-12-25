// The board's sessions as the rows of the tree. Pure.

import type { BoardNeed, BoardSession, HomeBoard, HomeStatus } from '../shared/home-board.js'

export type Mark = 'working' | 'you' | 'stuck' | 'others'
export type Row = {
  s: BoardSession; depth: number; parent?: BoardSession
  /** The lines from parents: the column of each, and whether it stops here, joins here or passes by. */
  guides: { col: number; kind: 'pass' | 'tee' | 'last' }[]
  mark: Mark; status: string
  /** What it needs of the operator, in words. */
  need?: string
  kids: number
  /** Sessions under a folded row that need the operator. */
  hiddenNeeds: number
}

const WORDS: Record<HomeStatus, string> = {
  working: 'Working', idle: 'Idle', needs_you: 'Needs you', blocked: 'Blocked', disconnected: 'Disconnected', login_required: 'Login needed',
  usage_limit: 'Usage limit', plan_mode: 'Plan mode', resume_prompt: 'Resume prompt', unknown_dialog: 'Stuck on a dialog',
}

/** The session a need is of. By id: names are reused, and on the web every address is empty. */
export const needSession = (need: BoardNeed): string | undefined => (need.session as { sessionId?: string } | undefined)?.sessionId
const isOf = (need: BoardNeed, s: BoardSession) => needSession(need) === s.sessionId

function needOf(board: HomeBoard, s: BoardSession): string | undefined {
  const own = s.progress?.self
  const listed = board.onYou?.needs.filter(n => isOf(n, s)) ?? []
  if (listed.length) return listed.length > 1 ? `${listed[0]!.text} (+${listed.length - 1} more)` : listed[0]!.text
  return s.progress?.overview?.groups.find(g => g.kind === 'you')?.items[0]?.move
    ?? (own?.holder === 'you' ? own.move : undefined)
    ?? (s.holds || s.status.state === 'needs_you' ? 'Needs you' : undefined)
}

function markOf(state: HomeStatus, need: string | undefined): Mark {
  if (state !== 'working' && state !== 'idle' && state !== 'needs_you') return 'stuck'
  return need ? 'you' : state === 'working' ? 'working' : 'others'
}

/** The server's tree: parents before children, and among siblings whatever needs the operator first. */
export function rows(board: HomeBoard, folded: ReadonlySet<string>): Row[] {
  const waits = (s: BoardSession): boolean => ['you', 'stuck'].includes(markOf(s.status.state, needOf(board, s)))
  const needs = (s: BoardSession): number => (waits(s) ? 1 : 0) + (s.children ?? []).reduce((n, k) => n + needs(k), 0)

  const walk = (sessions: readonly BoardSession[], trail: boolean[], parent?: BoardSession): Row[] => [...sessions]
    .sort((a, b) => Number(needs(b) > 0) - Number(needs(a) > 0))
    .flatMap((s, i, siblings) => {
      const depth = trail.length, last = i === siblings.length - 1, shut = folded.has(s.sessionId)
      const need = needOf(board, s)
      const hiddenNeeds = shut ? needs(s) - (waits(s) ? 1 : 0) : 0
      const own = markOf(s.status.state, need)
      const guides: Row['guides'] = depth ? [
        ...trail.slice(1).flatMap((more, col) => more ? [{ col, kind: 'pass' as const }] : []),
        { col: depth - 1, kind: last ? 'last' : 'tee' },
      ] : []
      const row: Row = {
        s, depth, parent, guides, status: WORDS[s.status.state],
        mark: hiddenNeeds && own !== 'stuck' ? 'you' : own,
        // A stuck session that also asks says both: the question can't be answered until it is unstuck.
        need: own === 'stuck' ? [WORDS[s.status.state], need].filter(Boolean).join(' · ') : need,
        kids: s.children?.length ?? 0, hiddenNeeds,
      }
      return [row, ...(shut ? [] : walk(s.children ?? [], [...trail, !last], s))]
    })

  return walk(board.sessions, [])
}

/** Every session, whatever is folded. */
export const everyRow = (board: HomeBoard): Row[] => rows(board, new Set())

export type Rowless = BoardNeed & { /** What the session was on, as far as the board says. */ work: string }

/** What needs the operator: the sessions that do, and the needs no row holds (an ended session's crash, one past the board's limit). */
export function waiting(board: HomeBoard): { rows: Row[]; rowless: Rowless[] } {
  const all = everyRow(board)
  const work = (n: BoardNeed) => board.recent.find(r => r.name === n.session?.name && r.url === n.session.url)?.description ?? 'session ended'
  return { rows: all.filter(r => r.need), rowless: board.onYou?.needs.filter(n => !all.some(r => isOf(n, r.s))).map(n => ({ ...n, work: work(n) })) ?? [] }
}

export const doing = (s: BoardSession): string => s.progress?.self?.move ?? s.progress?.overview?.lead ?? ''
