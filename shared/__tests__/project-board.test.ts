// The pure board: every ask once, and each open item under whoever has its next step.
import { expect, test } from 'bun:test'
import type { ItemHolder, ThreadItem } from '../items.js'
import { projectBoard, type BoardMember, type BoardSnapshot, type ProjectedBoard } from '../project-board.js'

const NOW = 1_800_000_000_000
const PR = 'https://github.com/o/r/pull/42'
let at = 0, ids = 0
const item = (key: string, on: ItemHolder, over: Partial<ThreadItem> = {}): ThreadItem => ({ key, normKey: key.toLowerCase(), on, text: `${key} text`, rev: 1, createdAt: ++at, updatedAt: at, life: { state: 'open' }, ...over })
const ask = (kind: 'answer' | 'do' = 'answer', askedAt = ++at): ItemHolder => ({ kind: 'operator', ask: kind, askId: `a-${++ids}`, askedAt })
const merge = (askedAt = ++at, over: object = {}): ItemHolder => ({ kind: 'operator', ask: 'merge', askId: `a-${++ids}`, askedAt, prUrl: PR, askedSha: null, ...over })
const on = (name: string): ItemHolder => ({ kind: 'session', threadId: `t-${name}`, name })
const me: ItemHolder = { kind: 'me' }
const member = (name: string, parent?: string, over: Partial<BoardMember> = {}): BoardMember => ({ sessionId: `s-${name}`, threadId: `t-${name}`, name, ...(parent && { parentId: `s-${parent}` }), live: true, ...over })
const board = (items: Record<string, ThreadItem[]>, sessions: BoardMember[], over: Partial<BoardSnapshot> = {}): ProjectedBoard =>
  projectBoard({ threads: Object.entries(items).map(([n, its]) => ({ threadId: `t-${n}`, items: its })), sessions, now: NOW, ...over })
/** Each group as `thread key`. */
const drawn = (b: ProjectedBoard) => Object.fromEntries((['onYou', 'onMe', 'onOthers', 'notStarted'] as const).map(g => [g, b[g].map(i => `${i.threadId.slice(2)} ${i.key}`)]))
const under = (b: ProjectedBoard) => b.allAsks.map(a => [a.text, a.under && `${a.under.threadId.slice(2)} ${a.under.normKey}`])

// Guards: a parent's item that did not say what the child of the same key asks, or that ask drawn twice.
test('a parent\'s item says what the child\'s item of its key says, once; another ask of the child is under the parent\'s first item that follows it', () => {
  const b = board({
    pm: [item('Own', me), item('API', on('kid')), item('Docs', on('kid'))],
    kid: [item('api', ask(), { text: 'Ship the API?', phase: ['fixed'] }), item('docs', { kind: 'outside', name: 'Legal' }), item('Key', ask('do'), { text: 'Paste the key' })],
  }, [member('pm'), member('kid', 'pm')])
  expect(drawn(b)).toEqual({ onYou: ['pm API', 'kid Key'], onMe: ['pm Own'], onOthers: ['pm Docs'], notStarted: [] })
  expect(b.onYou[0]).toMatchObject({ text: 'Ship the API?', phase: ['fixed'], childChip: { name: 'kid', threadId: 't-kid' } })
  expect(under(b)).toEqual([['Ship the API?', 'pm api'], ['Paste the key', 'pm api']])
  expect([...b.askers]).toEqual(['s-kid'])
})

// Guards (G6.5): a grandchild's ask stopping at its parent, or lost, on a chain of three.
test('down a chain A → B → C an ask goes up to the topmost item that follows it, by key or as the first', () => {
  const people = [member('a'), member('b', 'a'), member('c', 'b')]
  const sameKey = board({ a: [item('X', on('b'))], b: [item('X', on('c'))], c: [item('X', ask(), { text: 'x?' }), item('Z', ask(), { text: 'z?' })] }, people)
  expect([drawn(sameKey).onYou, under(sameKey)]).toEqual([['a X', 'c Z'], [['x?', 'a x'], ['z?', 'a x']]])
  // A follows B under another key: C's matched item stays B's line, and its asks still reach A.
  const other = board({ a: [item('Top', on('b'))], b: [item('X', on('c'))], c: [item('X', ask(), { text: 'x?' }), item('Z', ask(), { text: 'z?' })] }, people)
  expect([drawn(other), under(other)]).toEqual([{ onYou: ['b X', 'c Z'], onMe: ['a Top'], onOthers: [], notStarted: [] }, [['x?', 'a top'], ['z?', 'a top']]])
  // Nobody follows B: B keeps them.
  expect(under(board({ b: [item('Y', on('c'))], c: [item('Z', ask(), { text: 'z?' })] }, people))).toEqual([['z?', 'b y']])
})

// Guards: threads that follow each other hanging the board, or vanishing from it with their asks.
test('a cycle ends, and every item and ask of it is still there once', () => {
  const people = [member('a'), member('b')]
  const b = board({ a: [item('K', on('b')), item('Q', ask(), { text: 'q?' })], b: [item('K', on('a')), item('R', ask(), { text: 'r?' })] }, people)
  expect(drawn(b)).toEqual({ onYou: ['a Q', 'b R'], onMe: ['a K'], onOthers: [], notStarted: [] })
  expect(under(b)).toEqual([['q?', 'a k'], ['r?', 'a k']])
  expect(b.onMe[0]!.childChip!.name).toBe('b')
  const three = board({ a: [item('K', on('b'))], b: [item('K', on('c'))], c: [item('K', on('a'))] }, [...people, member('c')])
  expect(drawn(three).onMe).toEqual(['a K'])
})

// Guards (G6.1): an ask listed under two parents, or under a different one at each read.
test('of several parents that name one child, the topmost by authority has its asks, then the oldest item, whatever the order read', () => {
  const people = [member('top'), member('mid', 'top'), member('kid', 'mid'), member('peer'), member('other')]
  const q = item('Q', ask(), { text: 'q?' }), old = item('P', on('kid'), { createdAt: 1 }), newer = item('O', on('kid'), { createdAt: 2 }), late = item('T', on('kid'), { createdAt: 9e9 }), mid = item('M', on('kid'), { createdAt: 3 })
  const all = { peer: [old], mid: [mid], top: [late], kid: [q] }
  for (const order of [Object.entries(all), Object.entries(all).reverse()]) expect(under(board(Object.fromEntries(order), people))).toEqual([['q?', 'top t']])
  for (const its of [{ other: [newer], peer: [old], kid: [q] }, { peer: [old], other: [newer], kid: [q] }]) expect(under(board(its, people))).toEqual([['q?', 'peer p']])
  // Who ended in the child's thread, under another parent, says nothing of where its session now is.
  const before = member('before', 'peer', { threadId: 't-kid', live: false })
  for (const had of [[before, ...people], [...people, before]]) expect(under(board({ peer: [old], top: [late], kid: [q] }, had))).toEqual([['q?', 'top t']])
  // Two parents with the child's own key: one says the ask, the other waits on the child.
  const both = board({ peer: [item('Q', on('kid'), { createdAt: 1 })], top: [item('Q', on('kid'), { createdAt: 2 })], kid: [q] }, people)
  expect([drawn(both).onYou, drawn(both).onMe, both.allAsks.length]).toEqual([['top Q'], ['peer Q'], 1])
})

// Guards (G6.3): a step a live session holds drawn as waiting on someone outside hydra.
test('a name that is a live session is hydra\'s own step, whoever said it; an ended one and a person are not', () => {
  const b = board({ a: [item('1', { kind: 'outside', name: 'Peer' }), item('2', { kind: 'outside', name: 'gone' }), item('3', { kind: 'queued' })] }, [member('a'), member('peer'), member('gone', undefined, { live: false })])
  expect(drawn(b)).toEqual({ onYou: [], onMe: ['a 1'], onOthers: ['a 2'], notStarted: ['a 3'] })
  expect(b.onMe[0]!.childChip).toEqual({ name: 'peer', threadId: 't-peer' })
})

// Guards (G6.4): an item whose child ended vanishing from Home; a successor in that thread called by the old name, or ended.
test('an item that follows an ended thread stays, and says so; a successor there is who it follows', () => {
  const its = { pm: [item('API', on('kid'))], kid: [item('API', me, { life: { state: 'closed', how: 'done', at: 1 } })] }
  expect(board(its, [member('pm')]).onMe).toMatchObject([{ key: 'API', childChip: { name: 'kid' }, note: 'ended', text: 'API text' }])
  const next = board(its, [member('kid', 'pm', { live: false }), member('kid2', 'pm', { threadId: 't-kid' })]).onMe[0]!
  expect([next.childChip!.name, next.note]).toEqual(['kid2', undefined])
})

// Guards: a crashed child, whose items stay open, drawn as if it still worked on them; whoever else has the step called ended.
test('an item that follows a crashed child with an open item of its key says the child ended; one that waits on someone else does not', () => {
  const people = [member('pm'), member('kid', 'pm', { live: false }), member('peer')], follows = (its: ItemHolder) => board({ pm: [item('API', on('kid'))], kid: [item('API', its)] }, people)
  expect(follows(me).onMe).toMatchObject([{ key: 'API', childChip: { name: 'kid' }, note: 'ended' }])
  expect(follows(ask()).onYou).toMatchObject([{ key: 'API', childChip: { name: 'kid' }, note: 'ended' }])
  const held = follows({ kind: 'outside', name: 'peer' }).onMe[0]!
  expect([held.childChip!.name, held.note, follows({ kind: 'outside', name: 'Ed' }).onOthers[0]!.note]).toEqual(['peer', undefined, undefined])
})

// Guards: a running session in the middle of a chain called ended, or named for a step that another one has.
test('down a chain the chip and its note are of the session at the end of it', () => {
  const people = [member('a'), member('b', 'a')]
  const gone = board({ a: [item('K', on('b'))], b: [item('K', on('c'))] }, people).onMe[0]!
  expect([gone.childChip!.name, gone.note]).toEqual(['c', 'ended'])
  const asks = board({ a: [item('K', on('b'))], b: [item('K', on('c'))], c: [item('K', ask())] }, [...people, member('c', 'b')]).onYou[0]!
  const peer = board({ a: [item('K', on('b'))], b: [item('K', { kind: 'outside', name: 'peer' })] }, [...people, member('peer')]).onMe[0]!
  expect([asks.childChip!.name, peer.childChip!.name]).toEqual(['c', 'peer'])
})

// Guards: one PR asked for twice on Home, or the ask left being the one no item follows.
test('two asks for one PR are one: the followed child\'s, else the oldest', () => {
  const people = [member('pm'), member('kid', 'pm')]
  const followed = board({ pm: [item('Mine', merge(1)), item('API', on('kid'))], kid: [item('PR', merge(5))] }, people)
  expect(followed.allAsks.map(a => [a.threadId, a.askedAt])).toEqual([['t-kid', 5]])
  expect([drawn(followed).onYou, [...followed.askers]]).toEqual([['kid PR'], ['s-kid']])
  expect(board({ kid: [item('PR', merge(5))], pm: [item('Mine', merge(1))] }, people).allAsks.map(a => a.threadId)).toEqual(['t-pm'])
})

// Guards: a parent's item gone from every group because its child's ask lost to another one for the same PR.
test('of two asks for one PR under items above, the one an item above says is kept; an item whose child\'s ask lost stays, on the child', () => {
  const people = [member('pm'), member('kid', 'pm'), member('kid2', 'pm')]
  const own = board({ pm: [item('API', on('kid'))], kid: [item('OLD', merge(1)), item('API', merge(5))] }, people)
  expect([drawn(own), own.allAsks.map(a => a.askedAt)]).toEqual([{ onYou: ['pm API'], onMe: [], onOthers: [], notStarted: [] }, [5]])
  const two = board({ pm: [item('API', on('kid')), item('UI', on('kid2'))], kid: [item('API', merge(5))], kid2: [item('PR2', merge(2))] }, people)
  expect([drawn(two), two.allAsks.map(a => a.askedAt)]).toEqual([{ onYou: ['pm API'], onMe: ['pm UI'], onOthers: [], notStarted: [] }, [5]])
  // Said by an item that is itself under one of another key.
  const deep = board({ top: [item('Top', on('pm'))], pm: [item('API', on('kid'))], kid: [item('OLD', merge(1)), item('API', merge(5))] }, [member('top'), member('pm', 'top'), member('kid', 'pm')])
  expect([drawn(deep).onYou, deep.allAsks.map(a => a.askedAt)]).toEqual([['pm API'], [5]])
  // Both said above: the older asks, and the other item stays as its parent wrote it, on whoever has the step.
  const both = board({ pm: [item('API', on('mid')), item('UI', on('kid2'))], mid: [item('API', on('kid'))], kid: [item('API', merge(5), { text: 'Merge it' })], kid2: [item('UI', merge(2))] }, [member('pm'), member('mid', 'pm'), member('kid', 'mid'), member('kid2', 'pm')])
  expect([drawn(both), both.allAsks.map(a => a.askedAt)]).toEqual([{ onYou: ['pm UI'], onMe: ['pm API'], onOthers: [], notStarted: [] }, [2]])
  expect(both.onMe[0]).toMatchObject({ text: 'API text', on: on('kid'), childChip: { name: 'kid', threadId: 't-kid' } })
})

// Guards: a guest's ask missing, taken for its host's, or hung under the host's parent.
test('a guest asks as its host does, in its own name', () => {
  const guestItems = [item('Key', ask('do'), { text: 'Paste' })]
  const b = board({ pm: [item('API', on('host')), item('Key', on('host'))], host: [item('Wire', ask(), { text: 'Resend?' })] }, [member('pm'), member('host', 'pm'), member('critic', 'host', { threadId: 't-host', guest: true, guestItems })])
  expect(b.allAsks.map(a => [a.text, a.sessionId, a.canDone, !!a.under])).toEqual([['Paste', 's-critic', true, false], ['Resend?', 's-host', false, true]])
  expect(b.onYou.find(i => i.guest)).toMatchObject({ sessionId: 's-critic', key: 'Key' })
})

// Guards: a guest's open card refusing Done on its host's item or line of that key, or the host's card on a guest's.
test('a card holds back only the item of who asked it', () => {
  const host = item('K', ask('do')), own = item('K', ask('do')), members = [member('a'), member('g', undefined, { threadId: 't-a', guest: true, guestItems: [own] })]
  const said = ['s-a', 's-g'].map(sessionId => ({ askId: `said-${sessionId}`, rev: 1, text: 'x', askedAt: 1, threadId: 't-a', sessionId, canDone: true, key: 'K' }))
  for (const by of ['s-a', 's-g']) {
    const b = board({ a: [host] }, members, { said, decisions: [{ id: 'd', threadId: 't-a', sessionId: by, case: 'K', question: 'Which?', askedAt: 1 }] })
    expect(b.allAsks.filter(a => a.kind !== 'choice' && a.canDone).map(a => a.sessionId)).toEqual(Array(2).fill(by === 's-a' ? 's-g' : 's-a'))
  }
})

// Guards: Done offered where it cannot clear, a card or trouble that can be snoozed wrongly, a push not told, a snoozed ask still active.
test('each kind of ask says what the operator may do with it, and a snoozed one is not active', () => {
  const b = board({ a: [item('Wire', ask()), item('Do', ask('do')), item('PR', merge(++at, { askedSha: 'x', headSha: 'y' }))], pm: [item('W2', on('a'))] }, [member('pm'),
    member('a', 'pm', { trouble: { kind: 'attention', text: 'needs you', since: 9 } }), member('c', undefined, { trouble: { kind: 'login_required', text: 'Send /login', since: 8 } })], {
    decisions: [{ id: 'd1', threadId: 't-a', sessionId: 's-a', case: 'WIRE', question: 'Which?', askedAt: 7 }], snoozedUntil: { d1: NOW + 1, 'tr:s-a:attention': NOW + 1, 'tr:s-c:login_required': NOW + 1 },
  })
  expect(b.allAsks.map(a => [a.kind === 'item' ? a.ask : a.kind, a.canDone, a.canSnooze]).sort()).toEqual([['answer', false, true], ['choice', false, true], ['do', true, true], ['merge', false, true], ['trouble', false, false], ['trouble', true, false]])
  expect(b.allAsks.find(a => a.kind === 'choice')).toMatchObject({ askId: 'd1', normKey: 'wire', under: { threadId: 't-pm', normKey: 'w2' } })
  expect(b.allAsks.find(a => a.kind === 'item' && a.ask === 'merge')).toMatchObject({ prUrl: PR, pushedSince: true })
  expect(b.allAsks.filter(a => !b.activeAsks.includes(a)).map(a => a.askId)).toEqual(['d1'])
  expect(board({ a: [item('W', ask())] }, [member('a')], { snoozedUntil: { [`a-${ids}`]: NOW } }).activeAsks).toHaveLength(1)
  expect(new Set(b.allAsks.map(a => a.askId)).size).toBe(b.allAsks.length)
})
