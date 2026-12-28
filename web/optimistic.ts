// The board as it will read once hydra has taken changes still on their way (POST /api/quiet). Pure.

import type { BoardSession } from '../shared/home-board.js'
import { quietAfter } from '../shared/quiet.js'
import type { BoardResponse, QuietRequest } from '../shared/web-api.js'

/** Done, as app/web-quiet.ts leaves the board: the chat's plain reminders and put-off questions go; items, cards and states stay. */
function done(res: BoardResponse, thread: string): BoardResponse {
  const inThread = (id: string) => res.threads[id] === thread
  const needs = res.board.onYou?.needs.filter(n => !(n.session && inThread(n.session.sessionId) && !n.key && !n.state && !n.decision && !n.cards?.length))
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
  const { [thread]: _answered, ...later } = res.quiet?.later ?? {}
  return { ...res,
    quiet: { muted: res.quiet?.muted ?? {}, later },
    board: { ...res.board, sessions: res.board.sessions.map(clear), onYou: res.board.onYou && { ...res.board.onYou, needs: needs! } } }
}

const withOne = (res: BoardResponse, op: QuietRequest, now: number): BoardResponse =>
  op.kind === 'done' ? done(res, op.thread) : { ...res, quiet: quietAfter(res.quiet ?? { later: {}, muted: {} }, op, now) }

export const withOptimistic = (res: BoardResponse, ops: readonly QuietRequest[], now: number): BoardResponse =>
  ops.reduce((r, op) => withOne(r, op, now), res)
