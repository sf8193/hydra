// The board as it will read once hydra has taken changes still on their way (POST /api/quiet). Pure.

import type { BoardSession } from '../shared/home-board.js'
import { clearsItem, doneClears, quietAfter } from '../shared/quiet.js'
import type { BoardResponse, QuietRequest, ShownItem } from '../shared/web-api.js'

/** Done, as app/web-quiet.ts leaves the board. */
function done(res: BoardResponse, thread: string, items: readonly ShownItem[] = [], session?: string): BoardResponse {
  const inThread = (id: string) => res.threads[id] === thread && (!session || id === session)
  const needs = res.board.onYou?.needs.filter(n => !(n.session && inThread(n.session.sessionId) && (n.key ? clearsItem(n, items) : doneClears(n))))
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

/** Done on one item, if it is still there to clear; a session that no longer asks for more is done. */
function itemDone(res: BoardResponse, op: Extract<QuietRequest, { kind: 'clear-item' }>): BoardResponse {
  const onYou = res.board.onYou, needs = onYou?.needs.filter(n => !clearsItem(n, [op]))
  if (!onYou || !needs || needs.length === onYou.needs.length) return res
  const asksMore = needs.some(n => [n, ...(n.folded ?? [])].some(m => m.session?.sessionId === op.session))
  return asksMore ? { ...res, board: { ...res.board, onYou: { ...onYou, needs } } } : done(res, op.thread, [op], op.session)
}

function boardAfter(res: BoardResponse, op: QuietRequest): BoardResponse {
  if (op.kind === 'done') return done(res, op.thread, op.items)
  if (op.kind === 'clear' && op.last) return done(res, op.thread, op.items, op.session)
  return op.kind === 'clear-item' ? itemDone(res, op) : res
}

function withOne(res: BoardResponse, op: QuietRequest, now: number): BoardResponse {
  const after = boardAfter(res, op), quiet = res.quiet ?? { later: {}, muted: {} }
  // As app/web-quiet.ts: words another line of the chat still says stay put off.
  if (op.kind === 'clear-item' && after.board.onYou?.needs.some(n => n.text === op.ask && n.session && res.threads[n.session.sessionId] === op.thread)) return { ...after, quiet }
  return { ...after, quiet: quietAfter(quiet, op, op.kind === 'clear' ? Number.MAX_SAFE_INTEGER : now) }
}

export const withOptimistic = (res: BoardResponse, ops: readonly QuietRequest[], now: number): BoardResponse =>
  ops.reduce((r, op) => withOne(r, op, now), res)
