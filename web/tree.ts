// The board's sessions as the rows of the tree. Pure.

import type { BoardSession, HomeBoard, HomeStatus } from '../shared/home-board.js'

export type Mark = 'working' | 'you' | 'stuck' | 'others'
export type Row = {
  s: BoardSession; depth: number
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

function needOf(board: HomeBoard, s: BoardSession): string | undefined {
  const own = s.progress?.self
  return board.onYou?.needs.find(n => n.session?.name === s.name)?.text
    ?? s.progress?.overview?.groups.find(g => g.kind === 'you')?.items[0]?.move
    ?? (own?.holder === 'you' ? own.move : undefined)
    ?? (s.holds || s.status.state === 'needs_you' ? 'Needs you' : undefined)
}

function markOf(state: HomeStatus, need: string | undefined): Mark {
  if (state !== 'working' && state !== 'idle' && state !== 'needs_you') return 'stuck'
  return need ? 'you' : state === 'working' ? 'working' : 'others'
}

const flat = (sessions: readonly BoardSession[]): BoardSession[] => sessions.flatMap(s => [s, ...flat(s.children ?? [])])

/** Parents before children, and among siblings whatever needs the operator first. */
export function rows(board: HomeBoard, folded: ReadonlySet<string>): Row[] {
  const all = flat(board.sessions)
  const names = new Set(all.map(s => s.name))
  const under = (name: string | undefined) => all.filter(s => (s.parent && names.has(s.parent.name) ? s.parent.name : undefined) === name)
  const waits = (s: BoardSession): boolean => ['you', 'stuck'].includes(markOf(s.status.state, needOf(board, s)))
  const needs = (s: BoardSession): number => (waits(s) ? 1 : 0) + under(s.name).reduce((n, k) => n + needs(k), 0)

  const walk = (parent: string | undefined, trail: boolean[]): Row[] => under(parent)
    .sort((a, b) => Number(needs(b) > 0) - Number(needs(a) > 0))
    .flatMap((s, i, siblings) => {
      const depth = trail.length, last = i === siblings.length - 1, shut = folded.has(s.sessionId)
      const need = needOf(board, s)
      const mark = markOf(s.status.state, need)
      const guides: Row['guides'] = depth ? [
        ...trail.slice(1).flatMap((more, col) => more ? [{ col, kind: 'pass' as const }] : []),
        { col: depth - 1, kind: last ? 'last' : 'tee' },
      ] : []
      const row: Row = {
        s, depth, guides, mark, status: WORDS[s.status.state],
        need: need ?? (mark === 'stuck' ? WORDS[s.status.state] : undefined),
        kids: under(s.name).length, hiddenNeeds: shut ? needs(s) - (waits(s) ? 1 : 0) : 0,
      }
      return [row, ...(shut ? [] : walk(s.name, [...trail, !last]))]
    })

  return walk(undefined, [])
}

/** Every session, whatever is folded. */
export const everyRow = (board: HomeBoard): Row[] => rows(board, new Set())
/** The sessions that need the operator: what Home's count and a phone's back button say. */
export const waiting = (board: HomeBoard): Row[] => everyRow(board).filter(r => r.need)

export const doing = (s: BoardSession): string => s.progress?.self?.move ?? s.progress?.overview?.lead ?? ''
