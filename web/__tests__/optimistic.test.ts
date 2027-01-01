import { expect, test } from 'bun:test'
import type { BoardNeed } from '../../shared/home-board.js'
import { isQuietTime, LATER_MAX_MS } from '../../shared/quiet.js'
import type { BoardResponse, QuietRequest } from '../../shared/web-api.js'
import { boardOf, itemsShown } from '../board.js'
import { withOptimistic } from '../optimistic.js'
import { clock } from '../quiet.js'
import type { Waiting } from '../tree.js'

const session = (id: string) => ({ sessionId: id, name: id, emoji: '', description: '', url: '', age: '', links: [], holds: true, activeAt: 0, status: { state: 'needs_you', actionable: false, url: '' },
  progress: { prs: [], ci: [], self: { key: id, move: 'ship it?', holder: 'you', seen: 0 } } })
const need = (id: string, text: string, more: Partial<BoardNeed> = {}): BoardNeed => ({ text, since: 0, session: { sessionId: id, name: id, url: '' }, ...more })
const board = (needs: BoardNeed[]) => ({
  threads: { s1: 'web-1', s2: 'web-2' }, own: ['s1', 's2'], crashed: [], starting: [], mainThread: 'web-main',
  board: { sessions: [session('s1'), session('s2')], recent: [], longIdle: [], more: 0, onYou: { needs, more: 0, pastDay: 0 } },
}) as unknown as BoardResponse
const rowOf = (res: BoardResponse, thread: string) => boardOf(res).rowOf(thread)!
const doneOf = (b: ReturnType<typeof boardOf>, w: Waiting, ask: string) => b.doneOf('web-1', w, ask, w.lines[w.asks.indexOf(ask)])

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

// Guards: Done on one reminder clearing its neighbours or another chat's, or a reminder its session asks again staying cleared.
test('Done on named reminders clears just those, until their session asks again', () => {
  const res = board([need('s1', 'one?'), need('s1', 'two?'), need('s2', 'one?')])
  const done = withOptimistic(res, [{ kind: 'clear', thread: 'web-1', session: 's1', asks: ['one?'] }], 5)
  expect([rowOf(done, 'web-1').asks, rowOf(done, 'web-2').asks]).toEqual([['two?'], ['one?']])
  expect(rowOf(done, 'web-1').mark).toBe('you')
  const again = board([need('s1', 'one?', { since: 6 }), need('s1', 'two?')])
  again.quiet = { later: {}, muted: {}, done: { 'web-1': { s1: { 'one?': 5 } } } }
  expect(rowOf(again, 'web-1').asks).toEqual(['one?', 'two?'])
})

// Guards: a reminder worded like an Object.prototype member being hidden by any cleared reminder in its chat.
test('a cleared reminder hides only its own words', () => {
  const res = board([need('s1', 'constructor'), need('s1', 'toString'), need('s1', 'one?')])
  res.quiet = { later: {}, muted: {}, done: { 'web-1': { s1: { 'one?': 5 } } } }
  expect(rowOf(res, 'web-1').asks).toEqual(['constructor', 'toString'])
})

// Guards: a session whose cleared reminder is all it lists reading as a bare "Needs you" no one can clear, or a clear that hides the last of a session's lines.
test('a cleared reminder returns when it is all its session lists', () => {
  const res = board([need('s1', 'one?')])
  res.quiet = { later: {}, muted: {}, done: { 'web-1': { s1: { 'one?': 5 } } } }
  expect(rowOf(res, 'web-1').asks).toEqual(['one?'])
  const two = board([need('s1', 'one?'), need('s1', 'two?')])
  two.quiet = res.quiet
  expect(rowOf(two, 'web-1').asks).toEqual(['two?'])
})

// Guards: a reminder put off and then cleared coming back, when its session asks it again, still put off.
test('Done on a reminder also takes it off the put-off list', () => {
  const res = board([need('s1', 'one?'), need('s1', 'two?')])
  res.quiet = { later: { 'web-1': { 'one?': 10, 'two?': 10 } }, muted: {} }
  const done = withOptimistic(res, [{ kind: 'clear', thread: 'web-1', session: 's1', asks: ['one?'] }], 5)
  expect(done.quiet!.later).toEqual({ 'web-1': { 'two?': 10 } })
  const last = withOptimistic(done, [{ kind: 'clear', thread: 'web-1', session: 's1', asks: ['two?'] }], 6)
  expect(last.quiet!.later).toEqual({})
})

// Guards: a Done that changes nothing: a session whose lines were all cleared through others in a shared chat, shown again with per-reminder buttons.
test('a session left with only cleared lines gets the chat\'s own Done', () => {
  const res = board([need('s1', 'A'), need('s1', 'B'), need('s2', 'B'), need('s2', 'C')])
  res.threads = { s1: 'web-1', s2: 'web-1' }
  res.quiet = { later: {}, muted: {}, done: { 'web-1': { s1: { A: 5, B: 5 } } } }
  const b = boardOf(res), [s1, s2] = b.needsIn('web-1') as [Waiting, Waiting]
  expect(s1.asks).toEqual(['A', 'B'])
  expect([doneOf(b, s1, 'A'), doneOf(b, s1, 'B'), doneOf(b, s2, 'C')]).toEqual(['last', 'last', 'ask'])
})

// Guards: a put-off in another chat lost to a Done here, or a clear that outlives a newer ask, or one leaking to another session's words.
test('a clear touches only its own chat, session and moment', () => {
  const res = board([need('s1', 'one?'), need('s1', 'two?'), need('s2', 'one?', { since: 5 })])
  res.quiet = { later: { 'web-1': { 'one?': 10 }, 'web-2': { 'one?': 10 } }, muted: {}, done: { 'web-1': { s1: { 'one?': 5 } } } }
  const done = withOptimistic(res, [{ kind: 'clear', thread: 'web-1', session: 's1', asks: ['one?'] }], 6)
  expect(done.quiet!.later).toEqual({ 'web-2': { 'one?': 10 } })
  expect([rowOf(res, 'web-1').asks, rowOf(res, 'web-2').asks]).toEqual([['two?'], ['one?']])
  const equal = board([need('s1', 'one?', { since: 5 }), need('s1', 'two?')])
  equal.quiet = res.quiet
  expect(rowOf(equal, 'web-1').asks).toEqual(['two?'])
})

// Guards: Done on one session's last reminder clearing another session's in a shared chat.
test('Done for a session clears only that session\'s reminders', () => {
  const res = board([need('s1', 'A'), need('s2', 'B')])
  res.threads = { s1: 'web-1', s2: 'web-1' }
  res.quiet = { later: { 'web-1': { A: 10, B: 10 }, 'web-2': { A: 10 } }, muted: {} }
  const done = withOptimistic(res, [{ kind: 'clear', thread: 'web-1', session: 's1', last: true, asks: ['A'] }], 5)
  expect([boardOf(done).needsIn('web-1').map(w => [w.id, w.asks])]).toEqual([[['s2', ['B']]]])
  expect([done.quiet!.later, done.quiet!.done]).toEqual([{ 'web-1': { B: 10 }, 'web-2': { A: 10 } }, {}])
})

// Guards: a bare "Needs you" losing its Done, or an item and a plain reminder of the same words cleared as one.
test('Done is offered for a bare "Needs you", and tells an item from a plain reminder of the same words', () => {
  const bare = board([])
  const b = boardOf(bare), w = b.needsIn('web-1')[0]!
  expect(b.doneOf('web-1', w, w.asks[0]!, undefined)).toBe('chat')
  const keyed = board([need('s1', 'Merge PR'), need('s1', 'Merge PR', { key: 'k' })])
  const k = boardOf(keyed), kw = k.needsIn('web-1')[0]!
  expect([k.doneOf('web-1', kw, 'Merge PR', kw.lines[0]), k.doneOf('web-1', kw, 'Merge PR', kw.lines[1])]).toEqual(['ask', { key: 'k' }])
  const plain = withOptimistic(keyed, [{ kind: 'clear', thread: 'web-1', session: 's1', asks: ['Merge PR'] }], 5)
  expect(boardOf(plain).needsIn('web-1')[0]!.lines.map(l => l.key)).toEqual(['k'])
  const item = withOptimistic(keyed, [{ kind: 'clear-item', thread: 'web-1', session: 's1', key: 'k', ask: 'Merge PR' }], 5)
  expect(boardOf(item).needsIn('web-1')[0]!.lines.map(l => l.key)).toEqual([undefined])
})

// Guards: Done on one of two items taking both, the last one not closing the chat, or Done on what a card, a builder or a child's own item decides.
test('Done is offered for an overview item, unless a card, a merge, a builder or a child holds it', () => {
  const two = board([need('s1', 'Review PR', { key: 'a' }), need('s1', 'Review PR', { key: 'b' })])
  const b = boardOf(two), w = b.needsIn('web-1')[0]!
  expect([b.doneOf('web-1', w, 'Review PR', w.lines[0]), b.canDoneIn('web-1')]).toEqual([{ key: 'a' }, true])
  const left = withOptimistic(two, [{ kind: 'clear-item', thread: 'web-1', session: 's1', key: 'a', ask: 'Review PR' }], 5)
  const one = boardOf(left), lw = one.needsIn('web-1')[0]!
  expect([lw.lines.map(l => l.key), doneOf(one, lw, 'Review PR')]).toEqual([['b'], 'chat'])
  expect(boardOf(withOptimistic(left, [{ kind: 'done', thread: 'web-1', ...itemsShown([lw]) }], 6)).needsIn('web-1')).toEqual([])
  // One its session added since the press stays, as hydra leaves it.
  const added = { ...left, board: { ...left.board, onYou: { ...left.board.onYou!, needs: [...left.board.onYou!.needs, need('s1', 'approve the wire', { key: 'NEW' })] } } }
  for (const op of [{ kind: 'done', thread: 'web-1' }, { kind: 'clear', thread: 'web-1', session: 's1', last: true, asks: ['Review PR'] }] as const)
    expect(boardOf(withOptimistic(added, [{ ...op, ...itemsShown([lw]) } as QuietRequest], 6)).needsIn('web-1')[0]!.lines.map(l => l.key)).toEqual(['NEW'])
  // The page thought another item was left.
  expect(boardOf(withOptimistic(left, [{ kind: 'clear-item', thread: 'web-1', session: 's1', key: 'b', ask: 'Review PR' }], 6)).needsIn('web-1')).toEqual([])
  for (const more of [{ cards: ['1'] }, { follows: true as const }, { state: true as const }, { act: { verb: 'merge', via: 'pr' } as const, moveUrl: 'https://github.com/o/r/pull/1' }, { folded: [need('s2', 'x', { key: 'a' })] }]) {
    const held = boardOf(board([need('s1', 'Review PR', { key: 'a', ...more })])), hw = held.needsIn('web-1')[0]!
    expect([doneOf(held, hw, 'Review PR'), held.canDoneIn('web-1')]).toEqual([undefined, false])
  }
})

// Guards: the page closing a turn hydra leaves open when the item is already gone, or bringing back from Later an item of the same words.
test('Done on an item changes nothing when it is gone, and keeps another of its words put off', () => {
  const op: QuietRequest = { kind: 'clear-item', thread: 'web-1', session: 's1', key: 'a', ask: 'Review PR' }
  const gone = board([need('s2', 'Review PR', { key: 'a' })])
  expect(withOptimistic(gone, [op], 5).board).toEqual(gone.board)
  const two = { ...board([need('s1', 'Review PR', { key: 'a' }), need('s1', 'Review PR', { key: 'b' })]), quiet: { later: { 'web-1': { 'Review PR': 10 } }, muted: {} } }
  const one = withOptimistic(two, [op], 5)
  expect(one.quiet!.later).toEqual(two.quiet.later)
  expect(withOptimistic(one, [{ ...op, key: 'b' }], 5).quiet!.later).toEqual({})
})

// Guards: a Done that changes nothing, or none offered at all, when a session's own lines share words while the chat holds others.
test('a session whose lines share words gets the session\'s Done', () => {
  const same = board([need('s1', 'd'), need('s1', 'd', { since: 1 }), need('s2', 'other')])
  same.threads = { s1: 'web-1', s2: 'web-1' }
  const a = boardOf(same), first = a.needsIn('web-1')[0]!
  expect(doneOf(a, first, 'd')).toBe('last')
  const keyed = board([need('s1', 'd'), need('s2', 'd'), need('s2', 'd', { key: 'k' })])
  keyed.threads = { s1: 'web-1', s2: 'web-1' }
  const b = boardOf(keyed)
  expect(doneOf(b, b.needsIn('web-1')[0]!, 'd')).toBe('last')
})

// Guards: a guest left with no way to clear its reminders, a host's clear hiding a guest's identical words, the chat-wide Done offered where another session's reminder is a copy, or a session's Done keeping its earlier clears.
test('guests get the session\'s Done, and a host\'s words never clear a guest\'s', () => {
  const res = board([need('s1', 'Review PR'), need('s1', 'Reply', { since: 1 }), need('s2', 'Review PR', { since: 1 }), need('s2', 'Other', { since: 2 })])
  res.threads = { s1: 'web-1', s2: 'web-1' }
  res.own = ['s1']
  const b = boardOf(res), [host, guest] = b.needsIn('web-1') as [Waiting, Waiting]
  expect([doneOf(b, host, 'Review PR'), doneOf(b, guest, 'Review PR'), doneOf(b, guest, 'Other')]).toEqual(['ask', 'ask', 'ask'])
  const cleared = withOptimistic(res, [{ kind: 'clear', thread: 'web-1', session: 's1', asks: ['Review PR'] }], 5)
  expect(boardOf(cleared).needsIn('web-1').map(w => [w.id, w.asks])).toEqual([['s1', ['Reply']], ['s2', ['Review PR', 'Other']]])
  const guestOne = withOptimistic(res, [{ kind: 'clear', thread: 'web-1', session: 's2', asks: ['Review PR'] }], 5)
  expect(boardOf(guestOne).needsIn('web-1').map(w => [w.id, w.asks])).toEqual([['s1', ['Review PR', 'Reply']], ['s2', ['Other']]])
  const closed = withOptimistic(res, [{ kind: 'clear', thread: 'web-1', session: 's2', last: true, asks: ['Review PR', 'Other'] }], 5)
  expect(boardOf(closed).needsIn('web-1').map(w => w.id)).toEqual(['s1'])
  const alone = board([need('s1', 'Review PR'), need('s2', 'Review PR')])
  alone.threads = { s1: 'web-1', s2: 'web-1' }
  const c = boardOf(alone)
  expect(doneOf(c, c.needsIn('web-1')[0]!, 'Review PR')).toBe('last')
  const earlier = board([need('s1', 'A'), need('s1', 'B'), need('s2', 'G')])
  earlier.threads = { s1: 'web-1', s2: 'web-1' }
  earlier.quiet = { later: {}, muted: {}, done: { 'web-1': { s1: { A: 5 }, s2: { G: 5 } } } }
  const after = withOptimistic(earlier, [{ kind: 'clear', thread: 'web-1', session: 's1', last: true, asks: ['B', 'A'] }], 6)
  expect(after.quiet!.done).toEqual({ 'web-1': { s2: { G: 5 } } })
})

// Guards: the session's Done offered while a card or merge waits in the chat, where the chat shows no reminders to press it on.
test('a session\'s last reminder gets no Done while the chat holds a card', () => {
  const res = board([need('s1', 'd'), need('s2', 'other')])
  res.threads = { s1: 'web-1', s2: 'web-1' }
  expect(doneOf(boardOf(res), boardOf(res).needsIn('web-1')[0]!, 'd')).toBe('last')
  res.cards = { 'web-1': [{ id: 'c1', question: 'Merge?', options: [] }] } as never
  expect(doneOf(boardOf(res), boardOf(res).needsIn('web-1')[0]!, 'd')).toBeUndefined()
})

// Guards: a per-reminder clear outliving a chat-wide Done, or a phone whose clock runs behind keeping a reminder it cleared.
test('a chat-wide Done forgets the per-reminder clears, and a clear counts whatever the device clock says', () => {
  const res = board([need('s1', 'one?', { since: 100 }), need('s1', 'two?', { since: 100 })])
  const once = withOptimistic(res, [{ kind: 'clear', thread: 'web-1', session: 's1', asks: ['one?'] }], 5)
  expect(rowOf(once, 'web-1').asks).toEqual(['two?'])
  const wide = withOptimistic(once, [{ kind: 'done', thread: 'web-1' }], 6)
  expect(wide.quiet!.done).toEqual({})
})

// Guards: a second Done replacing the first, or a card with the same words as a cleared reminder going with it.
test('Done on named reminders adds up, and clears only plain lines', () => {
  const res = board([need('s1', 'one?'), need('s1', 'two?'), need('s1', 'three?'), need('s1', 'one?', { decision: '1' })])
  const done = withOptimistic(res, [{ kind: 'clear', thread: 'web-1', session: 's1', asks: ['one?'] }, { kind: 'clear', thread: 'web-1', session: 's1', asks: ['two?'] }], 5)
  expect(Object.keys(done.quiet!.done!['web-1']!['s1']!)).toEqual(['one?', 'two?'])
  expect(rowOf(done, 'web-1').asks).toEqual(['three?', 'one?'])
})

// Guards: a reminder offered Done that clears nothing (a guest's, one an item carries, a card), or the wrong line's test read for it.
test('Done is offered for one own plain reminder, judged by its own line', () => {
  const res = board([need('s1', 'one?'), need('s1', 'pick', { decision: '1' }), need('s2', 'guest?')])
  res.own = ['s1']
  const [s1, s2] = [boardOf(res).needsIn('web-1')[0]!, boardOf(res).needsIn('web-2')[0]!]
  const how = (w: typeof s1, ask: string) => doneOf(boardOf(res), w, ask)
  expect([how(s1, 'one?'), how(s1, 'pick'), how(s2, 'guest?')]).toEqual(['ask', undefined, 'last'])
  const carried = board([need('s1', 'one?'), need('s2', 'item', { key: 'k', chip: { name: 's1' } as never })])
  expect(doneOf(boardOf(carried), boardOf(carried).needsIn('web-1')[0]!, 'one?')).toBeUndefined()
})

// Guards: Done on a session's last reminder clearing another session's, or leaving the session counted as waiting; or the last words in a chat clearing only themselves.
test('Done is the chat\'s own on the last words, and the session\'s on its last reminder while another\'s wait', () => {
  const alone = board([need('s1', 'one?'), need('s1', 'one?', { since: 1 })]), b = boardOf(alone)
  expect(doneOf(b, b.needsIn('web-1')[0]!, 'one?')).toBe('chat')
  const shared = board([need('s1', 'one?'), need('s2', 'two?')])
  shared.threads = { s1: 'web-1', s2: 'web-1' }
  const c = boardOf(shared), [first, second] = c.needsIn('web-1') as [Waiting, Waiting]
  expect([doneOf(c, first, 'one?'), doneOf(c, second, 'two?')]).toEqual(['last', 'last'])
  shared.board.onYou!.needs.push(need('s2', 'pick', { decision: '1' }))
  const withCard = boardOf(shared)
  expect(doneOf(withCard, withCard.needsIn('web-1')[0]!, 'one?')).toBe('last')
  const item = board([need('s1', 'one?'), need('s2', 'item', { key: 'k', chip: { name: 's1' } as never })])
  item.threads = { s1: 'web-1', s2: 'web-1' }
  const carried = boardOf(item)
  expect(doneOf(carried, carried.needsIn('web-1')[0]!, 'one?')).toBeUndefined()
  const more = board([need('s1', 'one?'), need('s1', 'two?'), need('s2', 'three?')])
  more.threads = { s1: 'web-1', s2: 'web-1' }
  const d = boardOf(more)
  expect(doneOf(d, d.needsIn('web-1')[0]!, 'one?')).toBe('ask')
})

// Guards: Later on one reminder reading as put off, or bringing back, for its neighbours.
test('Later on one reminder is told apart from the others', () => {
  const res = board([need('s1', 'one?'), need('s1', 'two?')])
  res.quiet = { later: { 'web-1': { 'one?': 10 } }, muted: {} }
  const b = boardOf(res)
  expect([b.laterIn('web-1'), b.laterIn('web-1', ['one?']), b.laterIn('web-1', ['two?']), b.puttableIn('web-1', ['two?'])]).toEqual([undefined, 10, undefined, ['two?']])
})

// Guards: Done leaving the row's dot lit, or clearing what hydra keeps (items, cards, states) or another chat's reminder.
test('Done clears only that chat\'s plain reminders', () => {
  const done = withOptimistic(board([need('s1', 'ship it?'), need('s2', 'other?')]), [{ kind: 'done', thread: 'web-1' }], 1)
  expect([rowOf(done, 'web-1').mark, rowOf(done, 'web-1').asks]).toEqual(['others', []])
  expect(rowOf(done, 'web-2').asks).toEqual(['other?'])
  const kept = [need('s1', 'item', { key: 'k', follows: true }), need('s1', 'card', { decision: '1' }), need('s1', 'log in', { state: true }), need('s1', 'folded', { cards: ['1'] })]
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
