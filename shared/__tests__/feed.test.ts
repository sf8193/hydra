import { describe, expect, test } from 'bun:test'
import { caseOf, feedChanges, feedHandoffs, stepNumber, type FeedState } from '../feed.js'
import { itemAskKey, type SentItem } from '../home-board.js'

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
  test('a phase is the tag a feed compares: a phase moving posts as the label does', () => {
    expect(diff([item({ phase: ['investigating'] })], [item({ phase: ['fixed', 'deciding'] })])).toEqual([{ key: 'A-1', label: { from: 'investigating', to: 'fixed · deciding' } }])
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
  test('the turn: holder, next or phase; in_flight alone is no change', () => {
    expect(feedChanges(S, state([]), state([], { holder: 'you', next: 'approve' }))).toEqual([{ key: 'otter', url: S.url, turn: true, holder: { from: 'me', to: 'you' }, move: { from: 'go', to: 'approve' } }])
    expect(feedChanges(S, state([], { phase: ['investigating'] }), state([], { phase: ['fixed', 'deciding'] }))).toEqual([{ key: 'otter', url: S.url, turn: true, label: { from: 'investigating', to: 'fixed · deciding' } }])
    expect(feedChanges(S, state([]), state([]))).toEqual([])
  })
  test('a first progress is all new', () => {
    expect(feedChanges(S, undefined, state([item()])).map(c => [c.key, c.holder])).toEqual([['otter', { to: 'me' }], ['A-1', { from: 'new', to: 'me' }]])
  })
})

describe('feedHandoffs', () => {
  const SESSIONS = new Set(['plume', 'otter'])
  const handoffs = (was: SentItem[] | undefined, now: SentItem[]) => feedHandoffs('plume', was && state(was), state(now), n => SESSIONS.has(n))
  const step = (key: string, holder: SentItem['holder'], move: string, over: Partial<SentItem> = {}) => item({ key, holder, move, moveUrl: `https://x.test/${move.replace(/ /g, '-')}`, ...over })
  const dry = step('INC-6001', 'you', 'Start the dry runs', { url: 'https://x.test/inc' })
  const sync = step('INC-6001·2', 'me', 'Start the sync')
  const sorbet = step('INC-6001·3', 'me', 'Check the Sorbet error')

  test('a step changing hands: the holder that took it, with all its steps now; the one that gave it is not shown', () => {
    expect(handoffs([dry, sync, sorbet], [dry, { ...sync, holder: 'you' }, sorbet])).toEqual([{ key: 'INC-6001', url: 'https://x.test/inc', holders: [
      { holder: 'you', steps: [{ move: 'Start the dry runs', url: dry.moveUrl }, { move: 'Start the sync', url: sync.moveUrl }] },
    ] }])
  })
  test('a reworded step, or one relabelled, that stays with its holder posts nothing', () => {
    expect(handoffs([dry, sync], [{ ...dry, move: 'Start both dry runs', moveUrl: 'https://x.test/other' }, sync])).toEqual([])
    expect(handoffs([dry, sync], [{ ...dry, label: 'waiting' }, { ...sync, name: 'Sync' }])).toEqual([])
  })
  test('a step asked in a reply links to that reply, its move_url the direct link; with none, or a set_progress, to its move_url', () => {
    const asked = { [itemAskKey('INC-6001', 'Start the dry runs')]: 'https://x.test/reply' }
    const now = { ...state([dry]), askUrls: asked }
    expect(feedHandoffs('plume', state([]), now, () => false)).toEqual([{ key: 'INC-6001', url: 'https://x.test/inc', holders: [
      { holder: 'you', steps: [{ move: 'Start the dry runs', url: 'https://x.test/reply', direct: { url: dry.moveUrl!, label: 'x.test' } }] },
    ] }])
    expect(feedHandoffs('plume', state([]), { ...now, askUrls: { [itemAskKey('INC-6001', 'Start the dry runs')]: dry.moveUrl! } }, () => false)[0])
      .toMatchObject({ holders: [{ steps: [{ move: 'Start the dry runs', url: dry.moveUrl }] }] })
  })
  test('a step that ends while its case goes on posts nothing, nor do the steps after it renumbered', () => {
    expect(handoffs([dry, sync], [dry])).toEqual([])
    expect(handoffs([dry, sync, sorbet], [dry, { ...sorbet, key: 'INC-6001·2' }])).toEqual([])
  })
  test('a case that opens: every holder; one that closes: done, keyed and linked as before', () => {
    expect(handoffs([], [dry, sync])).toEqual([{ key: 'INC-6001', url: 'https://x.test/inc', holders: [
      { holder: 'you', steps: [{ move: 'Start the dry runs', url: dry.moveUrl }] },
      { holder: { session: 'plume' }, steps: [{ move: 'Start the sync', url: sync.moveUrl }] },
    ] }])
    expect(handoffs([dry, sync], [])).toEqual([{ key: 'INC-6001', url: 'https://x.test/inc', done: true }])
  })
  test('a session that had said nothing: all it carries opens', () => {
    expect(handoffs(undefined, [sync]).map(h => h.key)).toEqual(['INC-6001'])
  })
  test('holders sort You, then sessions, then outsiders, whatever order they were sent', () => {
    const now = [step('A-1', { external: 'the bank' }, 'Release the hold'), step('A-1·2', { external: 'otter' }, 'Merge the fix'), step('A-1·3', 'you', 'Approve')]
    expect(handoffs([], now)[0]).toMatchObject({ holders: [{ holder: 'you' }, { holder: { session: 'otter' } }, { holder: { outside: 'the bank' } }] })
  })
  test('"me" is the session the step is on, never "me"; an item that follows its builder is that builder', () => {
    expect(handoffs([], [step('B-1', 'me', 'x', { heldBy: 'otter' }), step('B-1·2', undefined, 'y', { builder: 'kid' })])[0])
      .toMatchObject({ holders: [{ holder: { session: 'otter' } }, { holder: { session: 'kid' } }] })
  })
  test('only the holders that took a step are shown, each with its full list', () => {
    const was = [dry, sync, step('INC-6001·4', { external: 'Ops' }, 'Send the note')]
    const now = [dry, sync, step('INC-6001·4', 'you', 'Send the note')]
    expect(handoffs(was, now)[0]).toMatchObject({ holders: [{ holder: 'you', steps: [{ move: 'Start the dry runs' }, { move: 'Send the note' }] }] })
  })
  test('cases come in the order sent, closed ones last; a case\'s key is its own, linked to the first page its items have', () => {
    const gone = step('D-2', 'you', 'Close it', { url: 'https://x.test/d2' })
    const other = step('C-9·2', 'you', 'Look', { url: 'https://x.test/c9' })
    expect(handoffs([dry, sync, gone], [other, { ...sync, holder: 'you' }]).map(h => [h.key, h.url, 'done' in h]))
      .toEqual([['C-9', 'https://x.test/c9', false], ['INC-6001', undefined, false], ['D-2', 'https://x.test/d2', true]])
  })
  test('a case\'s name is its own item\'s, else the first item\'s that has one, as its page is', () => {
    const named = (now: SentItem[]) => handoffs([], now).map(h => [h.name, h.url])
    expect(named([{ ...sync, name: 'Sync' }, { ...dry, name: 'Dry runs' }])).toEqual([['Dry runs', 'https://x.test/inc']])
    expect(named([{ ...sync, name: 'Sync' }, dry])).toEqual([['Sync', 'https://x.test/inc']])
    expect(named([sync])).toEqual([[undefined, undefined]])
    expect(handoffs([{ ...dry, name: 'Dry runs' }], [])).toEqual([{ key: 'INC-6001', name: 'Dry runs', url: 'https://x.test/inc', done: true }])
  })
})

describe('caseOf and stepNumber', () => {
  test('a step key\'s case is the key before its ·<n>', () => {
    expect(['INC-6001', 'INC-6001·2', 'INC-6001 · 3', 'perm-pin'].map(caseOf)).toEqual(['INC-6001', 'INC-6001', 'INC-6001', 'perm-pin'])
  })
  test('circles to ⓴ and keycaps to 🔟, then the number and a dot', () => {
    expect([0, 1, 19, 20].map(n => stepNumber(n, 'circles'))).toEqual(['❶', '❷', '⓴', '21.'])
    expect([0, 8, 9, 10].map(n => stepNumber(n, 'keycaps'))).toEqual(['1️⃣', '9️⃣', '🔟', '11.'])
  })
})
