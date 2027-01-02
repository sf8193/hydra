// The pure item rules: what a change list does to a thread's items, when an ask keeps its id, and what is read back from disk.
import { describe, expect, test } from 'bun:test'
import { applyItemDelta, closeItem, formatItemsNotice, formatOpenEcho, formatWithdrawnItemsNote, isPushedSince, linkOf, MAX_OPEN_ITEMS, MAX_TOMBSTONES, sanitizeStoredItems, TOMBSTONE_TTL_MS, type DeltaContext, type ThreadItem } from '../items.js'

const NOW = 1_800_000_000_000
const PR = 'https://github.com/o/r/pull/42'
let ids = 0
const ctx = (over: Partial<DeltaContext> = {}): DeltaContext => ({
  now: NOW, ownThreadId: 't-own', mintAskId: () => `a-${(++ids).toString(16).padStart(6, '0')}`,
  resolveChild: name => name === 'tower' ? { threadId: 't-tower', name } : name === 'self' ? { threadId: 't-own', name } : undefined, ...over,
})
const apply = (items: readonly ThreadItem[], deltas: unknown[], over?: Partial<DeltaContext>) => applyItemDelta(items, deltas, ctx(over))
const one = (delta: unknown, from: readonly ThreadItem[] = [], over?: Partial<DeltaContext>) => apply(from, [delta], over).items[0]!
const askId = (i: ThreadItem) => i.on.kind === 'operator' ? i.on.askId : undefined
const dismissed = (i: ThreadItem): ThreadItem => ({ ...i, life: { state: 'dismissed', at: NOW } })
const merge = { key: 'PR #42', on: 'you', ask: 'merge', text: 'Merge the card fix', url: `${PR}/files` }
const question = { key: 'Wire', on: 'you', ask: 'answer', text: 'Resend it?' }

describe('who holds an item', () => {
  test('a word, a child, the session itself and anyone else each have their own kind; the session never follows itself', () => {
    const held = apply([], ['me', 'queued', 'tower', 'self', 'Ops'].map((on, n) => ({ key: `k${n}`, on }))).items.map(i => i.on)
    expect(held).toEqual([{ kind: 'me' }, { kind: 'queued' }, { kind: 'session', threadId: 't-tower', name: 'tower' }, { kind: 'me' }, { kind: 'outside', name: 'Ops' }])
  })

  test('a merge ask keeps its PR by its canonical address and its head unknown, and is to be refreshed', () => {
    const r = apply([], [{ ...merge, url: 'http://github.com/O/R/pull/42#top' }], { contextMsgId: 'm1' })
    expect(r.items[0]).toMatchObject({ rev: 1, on: { ask: 'merge', prUrl: PR, askedSha: null, askedAt: NOW, contextMsgId: 'm1' }, life: { state: 'open' } })
    expect(r.mergeAsksToRefresh).toEqual([{ askId: askId(r.items[0]!)!, rev: 1, prUrl: PR }])
  })
})

describe('an ask is never refused for how it is labelled', () => {
  test.each([
    ['an unknown kind', { key: 'k', on: 'you', ask: 'login' }], ['a merge with no url', { ...merge, url: undefined }],
    ['a merge whose url is no PR', { ...merge, url: 'https://example.com/pull/1' }], ['a merge with a bad url', { ...merge, url: 'javascript:alert(1)' }],
  ])('%s is stored as "do", with a note', (_, delta) => {
    const r = apply([], [delta])
    expect(r.items[0]!.on).toMatchObject({ kind: 'operator', ask: 'do' })
    expect(r.notes.join()).toContain('"do"')
  })

  test('a bad entry costs only itself', () => {
    const r = apply([], [null, 7, { on: 'me' }, { key: 'x' }, { key: 'k'.repeat(41), on: 'me' }, { key: 'good', on: 'me', url: 'ftp://x', phase: 'nope' }])
    expect(r.items.map(i => [i.key, i.url, i.phase])).toEqual([['good', undefined, undefined]])
    expect(r.notes).toHaveLength(7)
  })
})

describe('the ask id', () => {
  const asked = one(merge)
  test('stays when the words change, the key is spelled otherwise, or the same PR is asked again; rev goes up only for what a person sees', () => {
    const reworded = one({ ...merge, key: ' pr  #42', text: 'Merge it (CI green)', url: PR }, [asked], { now: NOW + 5 })
    expect([askId(reworded), reworded.rev, reworded.on]).toMatchObject([askId(asked), 2, { askedAt: NOW }])
    expect(apply([one(question)], [question])).toMatchObject({ changed: false, ended: [] })
  })

  test('a field left out keeps what the open item had', () => {
    expect(one({ key: 'PR #42', on: 'you', phase: 'fixing' }, [asked])).toMatchObject({ text: merge.text, phase: ['fixing'], on: { ask: 'merge', askId: askId(asked) } })
  })

  test('a url that is none is dropped with a note, and the ask it was sent for stays as it was', () => {
    for (const url of ['not-a-url', ['https://example.com/x']]) {
      const r = apply([asked], [{ key: 'PR #42', on: 'you', url, text: 'CI green' }])
      expect([linkOf(r.items[0]!), askId(r.items[0]!), r.ended, r.notes]).toEqual([PR, askId(asked), [], [expect.stringContaining('url ignored')]])
    }
  })

  test('is new when the kind or the url changes, and when the item comes back to the operator', () => {
    const mine = one({ key: 'PR #42', on: 'me' }, [asked])
    expect(formatItemsNotice([asked], NOW)).toContain(`(${PR})`)
    expect([mine.on, mine.url]).toEqual([{ kind: 'me' }, PR])   // no ask any more: the link is its own
    for (const again of [one({ ...merge, ask: 'do' }, [asked]), one({ ...merge, url: 'https://github.com/o/r/pull/43' }, [asked]), one({ key: merge.key, on: 'you', url: 'https://github.com/o/r/pull/43' }, [asked]), one(merge, [mine]), one(merge, [closeItem(asked, 'withdrawn', NOW)])]) {
      expect(askId(again)).toBeDefined()
      expect(askId(again)).not.toBe(askId(asked))
      expect(again.life.state).toBe('open')
    }
  })

  test('after Done, the same words again change nothing and the session is told why; any change is a new ask', () => {
    const was = dismissed(one(question))
    const notes = ['"Wire": already dismissed by the operator; change its text to ask again']
    expect(apply([was], [question])).toMatchObject({ changed: false, notes, items: [{ life: { state: 'dismissed' } }] })
    expect(apply([was], [{ key: 'Wire', on: 'you' }])).toMatchObject({ changed: false, notes })
    const anew = one({ ...question, text: 'Resend it today?' }, [was])
    expect([anew.life.state, anew.rev, askId(anew) === askId(was)]).toEqual(['open', 2, false])
  })

  test('an answered question asked again in the same words is a new ask', () => {
    const was = closeItem(one(question), 'answered', NOW)
    expect(askId(one(question, [was]))).not.toBe(askId(was))
  })

  test('a merged PR is not asked for again, under any key; another PR is', () => {
    const was = closeItem(asked, 'merged', NOW)
    for (const key of ['PR #42', 'Card fix']) {
      const r = apply([was], [{ ...merge, key }])
      expect([r.changed, r.mergeAsksToRefresh.length, r.notes.join()]).toEqual([false, 0, expect.stringContaining('already merged')])
    }
    expect(one({ ...merge, url: 'https://github.com/o/r/pull/43' }, [was]).life.state).toBe('open')
  })

  // Guards: GitHub asked for the head of a PR known to have merged, each time an ask still open for it is sent again.
  test('an open ask sent again once its PR is known to have merged has no head read', () => {
    const ask = { key: 'pr', on: 'you', ask: 'merge', url: PR }
    expect(apply(apply([], [ask]).items, [ask], { isMergedPr: () => true }).mergeAsksToRefresh).toEqual([])
  })
})

describe('pushed since', () => {
  const at = (askedSha: string | null, headSha?: string): ThreadItem => { const i = one(merge); return { ...i, on: { ...i.on, askedSha, headSha } as ThreadItem['on'] } }
  test('only two known and different heads are a push', () => {
    expect([at(null, 'b'), at('a'), at('a', 'a'), at('a', 'b'), one(question)].map(isPushedSince)).toEqual([false, false, false, true, false])
  })
  test('asking again covers the new commit: the echo drops the mark before the head is read', () => {
    expect(formatOpenEcho([at('a', 'b')], NOW)).toBe('open: PR #42 → the operator (merge) (pushed since)')
    const r = apply([at('a', 'b')], [merge], { contextMsgId: 'm2' })
    expect(r).toMatchObject({ ended: [], items: [{ on: { headSha: 'b', contextMsgId: 'm2' } }], mergeAsksToRefresh: [{ rev: 2 }] })
    expect([r.changed, r.items[0]!.rev, r.items.map(isPushedSince)]).toEqual([true, 2, [false]])
  })
  test('an edit that leaves ask out asks for nothing anew: the mark stays, and no head is read', () => {
    for (const edit of [{ key: 'PR #42', on: 'you', text: 'Merge it soon' }, { key: 'PR #42', on: 'you' }]) {
      const r = apply([at('a', 'b')], [edit])
      expect([r.items.map(isPushedSince), r.mergeAsksToRefresh]).toEqual([[true], []])
    }
  })
})

describe('closing and limits', () => {
  test('an ask that gives way to a holder, a kind, a url or a done in the same list is named as ended, once', () => {
    const was = one(merge)
    for (const deltas of [[{ key: 'PR #42', on: 'me' }], [{ ...merge, ask: 'do' }], [{ ...merge, url: 'https://github.com/o/r/pull/43' }], [{ key: 'PR #42', on: 'done' }, merge]])
      expect(apply([was], deltas).ended.map(askId)).toEqual([askId(was)])
    expect(apply([was], [{ ...merge, text: 'Merge it soon' }]).ended).toEqual([])
    expect(apply([one({ key: 'x', on: 'me' })], [{ key: 'x', on: 'Ops' }]).ended).toEqual([])
    // Made and ended in one list: it was never stored, so it did not end.
    for (const then of [{ key: 'Wire', on: 'done' }, { key: 'Wire', on: 'me' }]) expect(apply([], [question, then]).ended).toEqual([])
    expect(apply([closeItem(one({ key: 'x', on: 'me' }), 'done', NOW)], [{ key: 'x', on: 'me' }, { key: 'x', on: 'done' }]).ended).toEqual([])
    expect(apply([was], [{ ...merge, text: 'Now' }, { key: 'PR #42', on: 'done' }]).ended.map(askId)).toEqual([askId(was)])
  })

  test('an item handed to the operator with no ask is a "do", with no complaint', () => {
    for (const was of [[], [one({ key: 'x', on: 'me' })]]) expect(apply(was, [{ key: 'x', on: 'you' }])).toMatchObject({ notes: [], items: [{ on: { ask: 'do' } }] })
  })

  test('"done" closes an open or dismissed item, and is nothing for an unknown or closed one', () => {
    const open = one(question), done = { key: 'WIRE', on: 'done' }
    for (const i of [open, dismissed(open)]) expect(one(done, [i], { now: NOW + 1 }).life).toEqual({ state: 'closed', how: 'done', at: NOW + 1 })
    expect(apply([closeItem(open, 'answered', NOW)], [done, { key: 'other', on: 'done' }])).toMatchObject({ changed: false, notes: [] })
  })

  test(`item ${MAX_OPEN_ITEMS + 1} is refused with the open keys named; changing and closing one still works, and frees its place`, () => {
    const full = apply([], Array.from({ length: MAX_OPEN_ITEMS }, (_, n) => ({ key: `k${n}`, on: 'me' }))).items
    const r = apply(full, [{ key: 'extra', on: 'you', ask: 'do' }, { key: 'k0', on: 'Ops' }, { key: 'k1', on: 'done' }, { key: 'later', on: 'me' }])
    expect(r.notes).toEqual([expect.stringMatching(/"extra" NOT stored.*k0, k1/)])
    expect([r.items.some(i => i.key === 'extra'), r.items.find(i => i.key === 'k0')!.on, r.items.at(-1)!.key]).toEqual([false, { kind: 'outside', name: 'Ops' }, 'later'])
  })

  test('ended items are kept for a week, the newest 50; open ones always', () => {
    const open = one(question), ended = (n: number, at: number) => closeItem({ ...open, key: `e${n}`, normKey: `e${n}` }, 'done', at)
    const old = { ...open, createdAt: 0, updatedAt: 0 }
    const r = apply([old, ended(0, NOW - TOMBSTONE_TTL_MS), ...Array.from({ length: MAX_TOMBSTONES + 5 }, (_, n) => ended(n + 1, NOW - n))], [])
    expect([r.items.length, r.items[0], r.items[1]!.key, r.items.at(-1)!.key]).toEqual([MAX_TOMBSTONES + 1, old, 'e1', 'e50'])
  })
})

describe('items read from disk', () => {
  test('a whole item comes back as it was; a malformed or repeated one is dropped alone', () => {
    const good = [one({ ...merge, phase: 'fixing' }, [], { contextMsgId: 'm' }), dismissed(one(question)), closeItem(one({ key: 'x', on: 'tower' }), 'done', NOW)]
    const g = good[0]!
    const bad = [null, {}, { ...g, key: 'b1', on: { ...g.on, prUrl: 'https://x.com' } }, { ...g, key: 'b2', on: { ...g.on, askId: undefined } }, { ...g, key: 'b3', life: { state: 'closed', at: 1, how: 'eaten' } }, { ...g, key: 'b4', on: { kind: 'session', name: 'n' } }, { ...g, key: 'PR  #42' }, { ...g, key: 'b5', rev: 'x' }, { ...g, key: 'b6', rev: 0 }, { ...g, key: 'b7', rev: 1.5 }]
    const r = sanitizeStoredItems(JSON.parse(JSON.stringify([...bad.slice(0, 6), ...good, ...bad.slice(6)])))
    expect(r.items).toEqual(good)
    expect(r.dropped).toHaveLength(bad.length)
    expect(sanitizeStoredItems([{ ...g, url: 'https://x.com' }]).items).toEqual([g])   // a merge ask has one link, its PR
    expect([sanitizeStoredItems(undefined), sanitizeStoredItems('x')]).toEqual([{ dropped: [] }, { dropped: [expect.any(String)] }])
  })
})

test('the texts name open items only, and are empty with none', () => {
  const items = apply([], [question, { key: 'Cert', on: 'Ops', text: 'Grant the role' }, { key: 'gone', on: 'me' }, { key: 'gone', on: 'done' }]).items
  expect(formatOpenEcho(items, NOW + 3 * 3_600_000)).toBe('open: Wire → the operator (answer) 3h · Cert → Ops 3h')
  expect(formatItemsNotice(items, NOW)).toContain('- Cert → Ops: Grant the role')
  expect([formatOpenEcho([], NOW), formatItemsNotice([], NOW), formatWithdrawnItemsNote([])]).toEqual(['', '', ''])
  expect(formatWithdrawnItemsNote([closeItem(items[0]!, 'withdrawn', NOW) as never])).toBe('Withdrew 1 open item: Wire, "Resend it?" (waited on the operator: answer).')
})
