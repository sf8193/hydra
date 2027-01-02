// The board as it will read once hydra has taken changes still on their way (POST /api/quiet). Pure.

import type { BoardNeed, BoardSession } from '../shared/home-board.js'
import { quietAfter } from '../shared/quiet.js'
import type { BoardResponse, QuietRequest } from '../shared/web-api.js'

/** Done, as app/web-quiet.ts leaves the board. */
function done(res: BoardResponse, ids: ReadonlySet<string>): BoardResponse {
  const removed = (n: BoardNeed) => ids.has(n.askId ?? '')
  const onYou = res.board.onYou, needs = onYou?.needs.filter(n => !removed(n))
  const asked = new Set([...res.asks?.filter(a => ids.has(a.askId)).map(a => a.sessionId) ?? [], ...onYou?.needs.filter(removed).map(n => n.session?.sessionId) ?? []])
  const held = new Set(needs?.flatMap(n => [n, ...(n.folded ?? [])]).map(n => n.session?.sessionId))
  // With no line listed, a row still reads its own turn and status (shared/waiting.ts linesOf).
  const clear = (s: BoardSession): BoardSession => {
    const kept = s.children ? { ...s, children: s.children.map(clear) } : s
    if (!asked.has(s.sessionId) || held.has(s.sessionId)) return kept
    const self = s.progress?.self
    return { ...kept, holds: false, ...(s.status.state === 'needs_you' && { status: { ...s.status, state: 'idle' as const } }),
      ...(self?.holder === 'you' && !self.state && { progress: { ...s.progress!, self: { ...self, holder: 'me' as const } } }) }
  }
  return { ...res, asks: res.asks?.filter(a => !ids.has(a.askId)), board: { ...res.board, sessions: res.board.sessions.map(clear), onYou: onYou && { ...onYou, needs: needs! } } }
}

export const withOptimistic = (res: BoardResponse, ops: readonly QuietRequest[], now: number): BoardResponse => ops.reduce((r, op) =>
  op.kind === 'done' ? done(r, new Set(op.targets.map(t => t.askId))) : { ...r, quiet: quietAfter(r.quiet ?? { snoozedUntil: {}, mutedThreads: {} }, op, now) }, res)
