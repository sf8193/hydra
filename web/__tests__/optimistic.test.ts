import { expect, test } from 'bun:test'
import type { BoardNeed } from '../../shared/home-board.js'
import type { BoardResponse } from '../../shared/web-api.js'
import { boardOf } from '../board.js'
import { withOptimistic } from '../optimistic.js'

const session = (id: string) => ({ sessionId: id, name: id, emoji: '', description: '', url: '', age: '', links: [], holds: true, activeAt: 0, status: { state: 'needs_you', actionable: false, url: '' },
  progress: { prs: [], ci: [], self: { key: id, move: 'ship it?', holder: 'you', seen: 0 } } })
const need = (id: string, text: string, more: Partial<BoardNeed> = {}): BoardNeed => ({ text, since: 0, session: { sessionId: id, name: id, url: '' }, ...more })
const board = (needs: BoardNeed[]) => ({
  threads: { s1: 'web-1', s2: 'web-2' }, own: ['s1', 's2'], crashed: [], starting: [], mainThread: 'web-main',
  board: { sessions: [session('s1'), session('s2')], recent: [], longIdle: [], more: 0, onYou: { needs, more: 0, pastDay: 0 } },
}) as unknown as BoardResponse
const rowOf = (res: BoardResponse, thread: string) => boardOf(res).rowOf(thread)!

// Guards: a tap that shows nothing until hydra answers (a response with no `quiet` included), or writes into the board hydra sent.
test('Later, Mute and Unmute show on a board that had nothing put off, and leave hydra\'s copy alone', () => {
  const res = board([need('s1', 'ship it?')]), was = structuredClone(res)
  const later = withOptimistic(res, [{ kind: 'later', thread: 'web-1', asks: ['ship it?'], until: 10 }], 1)
  expect(boardOf(later).putOff('web-1', 'ship it?')).toBe(true)
  expect(boardOf(withOptimistic(later, [{ kind: 'later', thread: 'web-1', asks: ['ship it?'], until: 0 }], 1)).putOff('web-1', 'ship it?')).toBe(false)
  const muted = withOptimistic(res, [{ kind: 'mute', thread: 'web-1', until: null }], 1)
  expect(boardOf(muted).mutedIn('web-1')).toBeNull()
  expect(boardOf(withOptimistic(muted, [{ kind: 'unmute', thread: 'web-1' }], 1)).mutedIn('web-1')).toBeUndefined()
  expect(res).toEqual(was)
})

// Guards: Done missing a session under another, rewriting hydra's own state lines or a working status, or leaving the chat put off.
test('Done reaches a session under another and leaves what hydra decides', () => {
  const res = board([need('s1', 'ship it?')])
  const [s1, s2] = res.board.sessions
  s1!.status.state = 'working'
  s1!.progress!.self!.state = true
  res.board.sessions = [{ ...s2!, children: [s1!] }]
  res.quiet = { later: { 'web-1': { 'ship it?': 10 } }, muted: {} }
  const done = withOptimistic(res, [{ kind: 'done', thread: 'web-1' }], 1)
  const child = done.board.sessions[0]!.children![0]!
  expect([child.holds, child.status.state, child.progress!.self!.holder, done.quiet!.later]).toEqual([false, 'working', 'you', {}])
})

// Guards: Done leaving the row's dot lit, or clearing what hydra keeps (items, cards, states) or another chat's reminder.
test('Done clears only that chat\'s plain reminders', () => {
  const done = withOptimistic(board([need('s1', 'ship it?'), need('s2', 'other?')]), [{ kind: 'done', thread: 'web-1' }], 1)
  expect([rowOf(done, 'web-1').mark, rowOf(done, 'web-1').asks]).toEqual(['others', []])
  expect(rowOf(done, 'web-2').asks).toEqual(['other?'])
  const kept = [need('s1', 'item', { key: 'k' }), need('s1', 'card', { decision: '1' }), need('s1', 'log in', { state: true }), need('s1', 'folded', { cards: ['1'] })]
  const after = withOptimistic(board([need('s1', 'ship it?'), ...kept]), [{ kind: 'done', thread: 'web-1' }], 1)
  expect(rowOf(after, 'web-1').asks).toEqual(['item', 'card', 'log in', 'folded'])
  // A session whose own item is listed under another's line is still held.
  const under = withOptimistic(board([need('s2', 'item', { key: 'k', folded: [need('s1', 'its step', { key: 'k' })] }), need('s1', 'ship it?')]), [{ kind: 'done', thread: 'web-1' }], 1)
  expect(under.board.sessions[0]!.holds).toBe(true)
})

// Guards: Done leaving hydra's bare call lit until it answers, or clearing a trouble's line with it.
test('Done clears hydra\'s bare call for attention, not a trouble', () => {
  const needs = [need('s1', 'needs you', { state: true, label: '⚠ Needs you' }), need('s1', 'Log in', { state: true, label: '⚠ Login needed' })]
  expect(rowOf(withOptimistic(board(needs), [{ kind: 'done', thread: 'web-1' }], 1), 'web-1').asks).toEqual(['Log in'])
})

// Guards: a put-off question leaving its line behind, so the next one is read with its act and card.
test('the lines of what is waiting stay in step with its questions when one is put off', () => {
  const res = board([need('s1', 'first?', { decision: '1' }), need('s1', 'second?')])
  res.quiet = { later: { 'web-1': { 'first?': 10 } }, muted: {} }
  const [w] = boardOf(res).waiting
  expect([w!.asks, w!.lines.map(l => l.text)]).toEqual([['second?'], ['second?']])
})
