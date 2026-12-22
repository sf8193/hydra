import { describe, expect, test } from 'bun:test'
import { feedChanges, type FeedState } from '../feed.js'
import type { SentItem } from '../home-board.js'

const S = { name: 'otter', url: 'https://x.test/otter' }
const item = (over: Partial<SentItem> = {}): SentItem => ({ key: 'A-1', move: 'fix it', holder: 'me', seen: 1, ...over })
const state = (items: SentItem[], over: Partial<FeedState> = {}): FeedState => ({ holder: 'me', next: 'go', overview: { items }, ...over })
const diff = (was: SentItem[], now: SentItem[]) => feedChanges(S, state(was), state(now))

describe('feedChanges', () => {
  test('nothing a feed shows changed: no line (links, since, seen, a key\'s case)', () => {
    expect(diff([item()], [item({ key: 'a-1', seen: 9, since: 4, links: ['https://x.test'] })])).toEqual([])
  })
  test('a holder change is the same item moving, one line', () => {
    expect(diff([item()], [item({ holder: 'you' })])).toEqual([{ key: 'A-1', holder: { from: 'me', to: 'you' } }])
  })
  test('label and move, old to new; the new move keeps its link', () => {
    expect(diff([item({ label: 'investigating' })], [item({ label: 'fixing', move: 'merge', moveUrl: 'https://x.test/pr' })]))
      .toEqual([{ key: 'A-1', label: { from: 'investigating', to: 'fixing' }, move: { from: 'fix it', to: 'merge' }, moveUrl: 'https://x.test/pr' }])
  })
  test('new, and removed, which repeats nothing no longer true', () => {
    expect(diff([], [item()])).toEqual([{ key: 'A-1', holder: { from: 'new', to: 'me' }, move: { to: 'fix it' } }])
    expect(diff([item({ label: 'x' })], [])).toEqual([{ key: 'A-1', holder: { from: 'me', to: 'removed' } }])
  })
  test('one key under two holders: the one that stayed is not read as the one that moved', () => {
    expect(diff([item(), item({ holder: 'you', move: 'approve' })], [item({ holder: { external: 'bank' }, move: 'fix it' }), item({ holder: 'you', move: 'approve' })]))
      .toEqual([{ key: 'A-1', holder: { from: 'me', to: { external: 'bank' } } }])
  })
  test('of two items with one identity only the first counts, as on the board', () => {
    expect(diff([item()], [item(), item({ move: 'other' })])).toEqual([])
  })
  test('an item that follows its builder is held by it', () => {
    expect(diff([item()], [item({ holder: undefined, builder: 'frog' })])[0]!.holder).toEqual({ from: 'me', to: { external: 'frog' } })
  })
  test('the turn: holder or next; in_flight alone is no change', () => {
    expect(feedChanges(S, state([]), state([], { holder: 'you', next: 'approve' }))).toEqual([{ key: 'otter', url: S.url, turn: true, holder: { from: 'me', to: 'you' }, move: { from: 'go', to: 'approve' } }])
    expect(feedChanges(S, state([]), state([]))).toEqual([])
  })
  test('a first progress is all new', () => {
    expect(feedChanges(S, undefined, state([item()])).map(c => [c.key, c.holder])).toEqual([['otter', { to: 'me' }], ['A-1', { from: 'new', to: 'me' }]])
  })
})
