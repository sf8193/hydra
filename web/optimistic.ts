// The board as it will read once hydra has taken changes still on their way (POST /api/quiet). Pure.

import type { BoardSession } from '../shared/home-board.js'
import { doneClears, quietAfter } from '../shared/quiet.js'
import type { BoardResponse, QuietRequest } from '../shared/web-api.js'

/** Done, as app/web-quiet.ts leaves the board. */
function done(res: BoardResponse, thread: string, session?: string): BoardResponse {
  const inThread = (id: string) => res.threads[id] === thread && (!session || id === session)
  const needs = res.board.onYou?.needs.filter(n => !(n.session && inThread(n.session.sessionId) && doneClears(n)))
  const held = new Set(needs?.flatMap(n => [n, ...(n.folded ?? [])]).map(n => n.session?.sessionId))
  // With no line listed, a row still reads its own turn and status (tree.ts linesOf).
  const clear = (s: BoardSession): BoardSession => {
    const kept = s.children ? { ...s, children: s.children.map(clear) } : s
    if (!inThread(s.sessionId)) return kept
    const self = s.progress?.self
    return { ...kept,
      ...(self?.holder === 'you' && !self.state && { progress: { ...s.progress!, self: { ...self, holder: 'me' as const } } }),
      ...(!held.has(s.sessionId) && { holds: false, ...(s.status.state === 'needs_you' && { status: { ...s.status, state: 'idle' as const } }) }) }
  }
  return { ...res,
    board: { ...res.board, sessions: res.board.sessions.map(clear), onYou: res.board.onYou && { ...res.board.onYou, needs: needs! } } }
}

const withOne = (res: BoardResponse, op: QuietRequest, now: number): BoardResponse =>
  ({ ...(op.kind === 'done' ? done(res, op.thread) : op.kind === 'clear' && op.last ? done(res, op.thread, op.session) : res), quiet: quietAfter(res.quiet ?? { later: {}, muted: {} }, op, op.kind === 'clear' ? Number.MAX_SAFE_INTEGER : now) })

export const withOptimistic = (res: BoardResponse, ops: readonly QuietRequest[], now: number): BoardResponse =>
  ops.reduce((r, op) => withOne(r, op, now), res)
