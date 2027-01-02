import { expect, test } from 'bun:test'
import { saidAskId, saidItemId, troubleAskId, type BoardNeed } from '../../shared/home-board.js'
import type { ProjectedAsk } from '../../shared/project-board.js'
import { isQuietTime, LATER_MAX_MS } from '../../shared/quiet.js'
import type { BoardResponse, DoneTarget, QuietRequest } from '../../shared/web-api.js'
import { boardOf } from '../board.js'
import { withOptimistic } from '../optimistic.js'
import { clock } from '../quiet.js'

const session = (id: string) => ({ sessionId: id, name: id, emoji: '', description: '', url: '', age: '', links: [], holds: true, activeAt: 0, status: { state: 'needs_you', actionable: false, url: '' },
  progress: { prs: [], ci: [], self: { key: id, move: 'ship it?', holder: 'you', seen: 0 } } })
const need = (id: string, text: string, more: Partial<BoardNeed> = {}): BoardNeed => ({ text, since: 0, session: { sessionId: id, name: id, url: '' }, askId: more.decision ?? (more.key ? saidItemId(id, more.key) : saidAskId(id, text)), ...more })
const ask = (n: BoardNeed, rev = 1): ProjectedAsk => ({ kind: 'said', askId: n.askId!, rev, text: n.text, askedAt: 0, threadId: '', sessionId: n.session!.sessionId, canDone: !n.decision && !n.state && !n.cards, canSnooze: !n.state })
const board = (needs: BoardNeed[], asks = needs.map(n => ask(n))) => ({
  threads: { s1: 'web-1', s2: 'web-2' }, own: ['s1', 's2'], crashed: [], starting: [], mainThread: 'web-main', asks,
  board: { sessions: [session('s1'), session('s2')], recent: [], longIdle: [], more: 0, onYou: { needs, more: 0, pastDay: 0 } },
}) as unknown as BoardResponse
const texts = (res: BoardResponse, thread: string) => boardOf(res).needsIn(thread).map(w => [w.id, w.asks.map(a => a.text)])
const snooze = (until: number, ...askIds: [string, ...string[]]): QuietRequest => ({ kind: 'snooze', askIds, until })
const done = (...ns: [BoardNeed, ...BoardNeed[]]): QuietRequest => ({ kind: 'done', targets: ns.map(n => ({ askId: n.askId!, rev: 1 })) as [DoneTarget] })

// Guards: a tap that shows nothing until hydra answers (a response with no `quiet` included), or writes into the board hydra sent.
test('Later, Mute and Unmute show on a board that had nothing put off, and leave hydra\'s copy alone', () => {
  const one = need('s1', 'ship it?'), res = board([one]), was = structuredClone(res)
  const later = withOptimistic(res, [snooze(10, one.askId!)], 1)
  expect([boardOf(later).quietIn('web-1'), boardOf(later).waiting.map(w => w.id)]).toEqual([true, ['s2']])
  expect(boardOf(withOptimistic(later, [snooze(0, one.askId!)], 1)).quietIn('web-1')).toBe(false)
  const muted = withOptimistic(res, [{ kind: 'mute', thread: 'web-1', until: null }], 1)
  expect(boardOf(muted).mutedIn('web-1')).toBeNull()
  expect(boardOf(withOptimistic(muted, [{ kind: 'unmute', thread: 'web-1' }], 1)).mutedIn('web-1')).toBeUndefined()
  expect(res).toEqual(was)
})

// Guards: an ask its session rewords coming back from Later, or its neighbour put off with it.
test('an item put off stays so in other words, and is told apart from the others', () => {
  const item = need('s1', 'Pay it?', { key: 'Wire' }), other = need('s1', 'Resend it?')
  const res = { ...board([{ ...item, text: 'Pay the wire?' }, other]), quiet: { snoozedUntil: { [item.askId!]: 10 }, mutedThreads: {} } }
  const b = boardOf(res)
  expect(b.waiting.find(w => w.id === 's1')!.asks.map(a => a.text)).toEqual(['Resend it?'])
  expect([b.laterIn('web-1'), b.laterIn('web-1', [item.askId!]), b.puttableIn('web-1', [other.askId!])]).toEqual([undefined, 10, [other.askId!]])
})

// Guards: Done clearing a neighbour, another session's ask of the same words, or one put off staying so; or leaving the row lit once nothing is left.
test('Done clears what it names, and the row once nothing is left', () => {
  const [a, b, c] = [need('s1', 'one?'), need('s1', 'two?'), need('s2', 'one?')]
  const res = board([a, b, c])
  res.threads = { s1: 'web-1', s2: 'web-1' }
  const once = withOptimistic(res, [done(a)], 5)
  expect(texts(once, 'web-1')).toEqual([['s1', ['two?']], ['s2', ['one?']]])
  const all = withOptimistic(once, [done(b)], 6)
  expect([texts(all, 'web-1'), boardOf(all).every.find(r => r.s.sessionId === 's1')!.mark]).toEqual([[['s2', ['one?']]], 'others'])
})

// Guards: Done rewriting a working status or hydra's own state line, missing a session under another, or clearing one whose ask is listed under another's line.
test('Done reaches a session under another and leaves what hydra decides', () => {
  const mine = need('s1', 'ship it?'), res = board([mine]), [s1, s2] = res.board.sessions
  s1!.status.state = 'working'
  s1!.progress!.self!.state = true
  res.board.sessions = [{ ...s2!, children: [s1!] }]
  const child = withOptimistic(res, [done(mine)], 1).board.sessions[0]!.children![0]!
  expect([child.holds, child.status.state, child.progress!.self!.holder]).toEqual([false, 'working', 'you'])
  const under = withOptimistic(board([need('s2', 'item', { key: 'k', folded: [need('s1', 'its step', { key: 'k' })] }), mine]), [done(mine)], 1)
  expect(under.board.sessions[0]!.holds).toBe(true)
})

// Guards: Done offered on a card, a merge, a trouble or an item with its card open, on a chat where it would leave one of them, or not for a guest or a bare "Needs you".
test('Done is offered where hydra says it can be, a guest\'s ask and its own bare call included', () => {
  const plain = need('s1', 'one?'), card = need('s1', 'pick', { decision: 'd1' }), filed = need('s1', 'sign', { key: 'k', cards: ['d2'] }), guest = need('s2', 'guest?')
  const res = board([plain, card, filed, guest]); res.own = ['s1']
  const b = boardOf(res), of = (thread: string) => b.needsIn(thread).flatMap(w => w.asks)
  expect([...of('web-1'), ...of('web-2')].map(a => !!b.doneOf([a]))).toEqual([true, false, false, true])
  expect(b.doneOf(of('web-1'))).toBeUndefined()
  // One ask on two lines is done once.
  expect(b.doneOf([...of('web-2'), ...of('web-2')])).toEqual([{ askId: guest.askId!, rev: 1 }])
  const called: ProjectedAsk = { kind: 'trouble', troubleKind: 'attention', askId: troubleAskId('s1', 'attention'), rev: 7, text: 'Needs you', askedAt: 7, threadId: 'web-1', sessionId: 's1', canDone: true, canSnooze: false }
  const bare = board([], [called]); delete bare.board.sessions[0]!.progress
  const row = boardOf(bare).needsIn('web-1')[0]!
  expect([boardOf(bare).doneOf(row.asks), boardOf(bare).puttableIn('web-1')]).toEqual([[{ askId: called.askId, rev: 7 }], []])
  expect(texts(withOptimistic(bare, [{ kind: 'done', targets: [{ askId: called.askId, rev: 7 }] }], 8), 'web-1')).toEqual([])
})

// Guards: isQuietTime accepting NaN/now/past/>7d timestamps, or clock omitting/adding the weekday on the wrong day.
test('isQuietTime enforces (now, now + LATER_MAX_MS] and clock includes weekday only for other days', () => {
  const base = new Date(2026, 11, 30, 12, 0)
  const now = base.getTime()
  expect([isQuietTime(NaN, now), isQuietTime(now, now), isQuietTime(now - 1, now), isQuietTime(now + 1, now), isQuietTime(now + LATER_MAX_MS, now), isQuietTime(now + LATER_MAX_MS + 1, now)])
    .toEqual([false, false, false, true, true, false])
  const sameDay = clock(now + 2 * 3600_000, base)
  const nextDay = clock(now + 24 * 3600_000, base)
  const todayWeekday = base.toLocaleString([], { weekday: 'short' })
  const nextWeekday = new Date(now + 24 * 3600_000).toLocaleString([], { weekday: 'short' })
  expect(sameDay).not.toContain(todayWeekday)
  expect(nextDay).toContain(nextWeekday)
})
