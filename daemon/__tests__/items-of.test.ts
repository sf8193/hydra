// itemsOf (shared/home-board.ts): every session's progress as items, the one adapter the default board and a session's own overview share.
import { expect, test } from 'bun:test'
import { boardOverview, itemsOf, needsOf, type OverviewItem } from '../../shared/home-board.js'

const NOW = 1_000_000
const progress = (over: Record<string, unknown> = {}) => ({ inFlight: 'porting the parser', next: 'tests', needsYou: ['pick the split'], at: NOW, ...over })
const of = (p: ReturnType<typeof progress> | undefined, openLines = true) => itemsOf({ name: 'worker-b', openLines, progress: p })

test('a session with no overview: each open needs_you line is an item held by you, its work the session\'s own item held by me', () => {
  const r = of(progress({ needsSeen: { 'pick the split': NOW - 5000 } }))
  expect(r.stated).toBeUndefined()
  expect(r.items).toEqual([{ key: 'worker-b\npick the split', move: 'pick the split', holder: 'you', since: NOW - 5000, seen: NOW - 5000, derived: true }])
  expect(r.self).toEqual({ key: 'worker-b', move: 'porting the parser · next: tests', holder: 'me', seen: NOW, derived: true })
})

test('two needs of one session are two items, each with its own age', () => {
  const r = of(progress({ needsYou: ['one', 'two'], needsSeen: { one: 1, two: 2 } }))
  expect(r.items.map(i => [i.key, i.since])).toEqual([['worker-b\none', 1], ['worker-b\ntwo', 2]])
})

test('an answered need is no item, and neither is a line older than the overview', () => {
  expect(of(progress(), false).items).toEqual([])
  const stated = { at: NOW, items: [{ key: 'K', move: 'm', holder: 'me' as const, seen: NOW }] }
  expect(of(progress({ at: NOW, overview: stated })).items.map(i => i.key)).toEqual(['K'])
  expect(of(progress({ at: NOW + 1, overview: stated })).items.map(i => i.key)).toEqual(['K', 'worker-b\npick the split'])
})

test('a stated overview keeps its items; its session\'s own item is added unless an item is keyed as the session', () => {
  const item = (key: string): OverviewItem => ({ key, move: 'm', holder: 'me', seen: NOW })
  expect(of(progress({ needsYou: [], overview: { at: NOW, items: [item('K')] } })).self?.key).toBe('worker-b')
  expect(of(progress({ needsYou: [], overview: { at: NOW, items: [item('Worker-B')] } })).self).toBeUndefined()
})

test('in flight or next alone is the own item; neither, none', () => {
  expect(of(progress({ next: '' })).self?.move).toBe('porting the parser')
  expect(of(progress({ inFlight: '' })).self?.move).toBe('next: tests')
  expect(of(progress({ inFlight: '', next: '' })).self).toBeUndefined()
})

test('the top On you gets a derived need without a key, so it is never merged across sessions', () => {
  const row = { sessionId: 's', name: 'worker-b', url: 'u', openLines: true, progress: progress() }
  expect(needsOf(row)).toEqual([{ text: 'pick the split', since: NOW }])
})

test('a group is oldest first by since ?? seen, equal times in the order sent', () => {
  const it = (key: string, since?: number, seen = 50): OverviewItem => ({ key, move: 'm', holder: 'you', seen, ...(since ? { since } : {}) })
  const o = boardOverview({ items: [it('late', 300), it('tie-a', 200), it('tie-b', 200), it('unseen'), it('early', 100)] }, true, false, NOW)
  expect(o.groups[0]!.items.map(i => i.key)).toEqual(['unseen', 'early', 'tie-a', 'tie-b', 'late'])
})

test('a derived overview has no headline and no "nothing on you" group; a stated one has both', () => {
  const derived = boardOverview({ items: [] }, false, false, NOW)
  expect(derived.headline).toBeUndefined()
  expect(derived.groups).toEqual([])
  const stated = boardOverview({ items: [] }, true, false, NOW)
  expect(stated.headline).toBe('0 on you')
  expect(stated.groups[0]).toMatchObject({ kind: 'you', empty: 'nothing on you' })
})
