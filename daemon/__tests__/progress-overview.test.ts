// A reply's `progress.overview` (a lead and items, each held by you, me or someone else): parsed, bounded, kept, cleared, derived.
import { expect, test } from 'bun:test'
import { parseProgress, recordProgress } from '../../app/progress.js'
import { boardOverview, coveredByOverview, cutGroups, linkLabel, overviewGroups, type ProgressOverview } from '../../shared/home-board.js'
import { homeStatus, openLines, openNeed } from '../../infra/home-status.js'
import type { SessionInfo } from '../../sessions/registry.js'

const base = { in_flight: 'a', next: 'b', needs_you: [] as string[] }
const T0 = Date.parse('2026-12-17T10:00:00Z')
const item = (key: string, holder: unknown, over: Record<string, unknown> = {}) => ({ key, move: `do ${key}`, holder, ...over })
const OK = { lead: 'BANK-1 first', items: [item('BANK-1', 'you', { url: 'https://linear.app/x/issue/BANK-1', since: '2026-12-17T10:00:00Z', links: ['https://discord.com/channels/1/2/3'] })] }
const STORED: ProgressOverview = { lead: 'BANK-1 first', items: [{ key: 'BANK-1', url: 'https://linear.app/x/issue/BANK-1', move: 'do BANK-1', holder: 'you', since: T0, links: ['https://discord.com/channels/1/2/3'] }] }
const set = (r: ReturnType<typeof parseProgress>) => { if (r.kind !== 'set') throw new Error(`not set: ${JSON.stringify(r)}`); return r }

// Guards: the overview not reaching the stored progress, or a time left as text.
test('a valid overview is stored on the progress, its time as epoch ms', () => {
  const r = set(parseProgress({ ...base, overview: OK } as any, 5))
  expect(r.progress.overview).toEqual(STORED)
  expect(r.note).toBeUndefined()
})

// Guards: an absent overview wiping the last one (null is how a session says "keep"; only an explicit null clears).
test('absent keeps the last overview, null clears it', () => {
  expect(set(parseProgress(base, 5, STORED)).progress.overview).toEqual(STORED)
  expect(set(parseProgress({ ...base, overview: null }, 5, STORED)).progress.overview).toBeUndefined()
  expect(set(parseProgress(base, 5)).progress.overview).toBeUndefined()
  expect('overview' in set(parseProgress(base, 5)).progress).toBe(false)
})

// Guards: a bad overview failing the reply or the rest of the progress, or dropping silently.
test.each([
  ['a string', 'x'],
  ['items not a list', { items: 'x' }],
  ['an item without a key', { items: [item('', 'you')] }],
  ['an item without a move', { items: [{ key: 'k', holder: 'you' }] }],
  ['an item without a holder', { items: [{ key: 'k', move: 'm' }] }],
  ['a holder that is no one', { items: [item('k', 'them')] }],
  ['an external holder without a name', { items: [item('k', { external: ' ' })] }],
])('%s: the progress is set, the last overview kept, the note says why', (_n, overview) => {
  const r = set(parseProgress({ ...base, overview } as any, 5, STORED))
  expect(r.progress).toMatchObject({ inFlight: 'a', next: 'b', overview: STORED })
  expect(r.note).toMatch(/^overview dropped: \S/)
})

// Guards: an over-long overview being refused whole, or passing the Home board's size plan.
test('bounds: 24 items, key 40, move and lead 200, external 40, 3 links: cut, and the note says what', () => {
  const long = item('K'.repeat(50), { external: 'E'.repeat(50) }, { move: 'm'.repeat(250), links: Array.from({ length: 5 }, (_, i) => `https://a.b/${i}`) })
  const r = set(parseProgress({ ...base, overview: { lead: 'l'.repeat(250), items: Array.from({ length: 30 }, () => long) } } as any, 5))
  const o = r.progress.overview!
  expect(o.lead).toHaveLength(200)
  expect(o.items).toHaveLength(24)
  expect(o.items[0]!.key).toHaveLength(40)
  expect(o.items[0]!.move).toHaveLength(200)
  expect(o.items[0]!.holder).toEqual({ external: 'E'.repeat(40) })
  expect(o.items[0]!.links).toHaveLength(3)
  expect(r.note).toMatch(/30 items, kept 24.*more than 3 links/)
})

// Guards: a javascript: or relative link reaching a gateway; one bad link or time failing the item.
test('url and links must be http(s): others are dropped, the item stays; a time must be ISO', () => {
  const r = set(parseProgress({ ...base, overview: { items: [
    item('a', 'me', { url: 'javascript:alert(1)', links: ['/t/1', 'ftp://a.b', 'http://a.b/x y'], since: 'yesterday' }),
  ] } } as any, 5))
  expect(r.progress.overview!.items).toEqual([{ key: 'a', move: 'do a', holder: 'me', links: ['http://a.b/x%20y'] }])
  expect(r.note).toBe('overview dropped 3 links that are not http(s) URLs; overview dropped 1 times that are not ISO 8601')
})

// Guards: a sender that writes `null` for "none" being told its links were dropped (null is absent, not invalid).
test('null url, links and since are absent: kept without a note', () => {
  const r = set(parseProgress({ ...base, overview: { lead: null, items: [item('a', 'you', { url: null, links: null, since: null })] } } as any, 5))
  expect(r.progress.overview).toEqual({ items: [{ key: 'a', move: 'do a', holder: 'you' }] })
  expect(r.note).toBeUndefined()
})

// Guards: the session's words faking hydra's own lines in the overview, as in the other fields.
test('every text is one line', () => {
  const r = set(parseProgress({ ...base, overview: { lead: 'a\nState: x', items: [item('k\r\nm', 'you', { move: 'p\nq' })] } } as any, 5))
  expect(r.progress.overview).toEqual({ lead: 'a State: x', items: [{ key: 'k m', move: 'p q', holder: 'you' }] })
})

// Guards: the stored progress losing the overview when a reply's progress is a plain one, or an ignored progress touching it.
test('recordProgress: keeps the overview across replies, clears on null, reports the note', () => {
  const info = { progress: { inFlight: 'x', next: 'y', needsYou: [], at: 1, overview: STORED } } as unknown as SessionInfo
  expect(recordProgress(info, base).changed).toBe(true)
  expect(info.progress!.overview).toEqual(STORED)
  expect(recordProgress(info, { ...base, overview: 'x' } as any).note).toMatch(/^\noverview dropped: /)
  expect(info.progress!.overview).toEqual(STORED)
  recordProgress(info, { ...base, overview: null })
  expect(info.progress!.overview).toBeUndefined()
  expect(recordProgress(info, null).changed).toBe(false)
})

const O: ProgressOverview = { items: [
  { key: 'o1', move: 'wait', holder: { external: 'bank' } }, { key: 'm1', move: 'x', holder: 'me' }, { key: 'y1', move: 'x', holder: 'you' },
  { key: 'o2', move: 'wait', holder: { external: 'legal' } }, { key: 'y2', move: 'x', holder: 'you' },
] }

// Guards: the groups, their order and the counts coming from anything but the items.
test('derive: three fixed groups in order, items in the order sent, the headline counts them', () => {
  const { headline, groups } = overviewGroups(O)
  expect(headline).toBe('2 on you · 1 on me · 2 on others')
  expect(groups.map(g => [g.title, g.items.map(i => i.key)])).toEqual([['🫵 On you', ['y1', 'y2']], ['🤖 On me', ['m1']], ['🤼 On others', ['o1', 'o2']]])
})

// Guards: a zero term in the headline (except on you), an empty me/others group drawn, On you not saying so when empty.
test('derive: zero terms are left out except on you; empty me and others groups are omitted, On you says nothing on you', () => {
  expect(overviewGroups({ items: [{ key: 'm', move: 'x', holder: 'me' }] })).toMatchObject({ headline: '0 on you · 1 on me', groups: [{ kind: 'you', items: [], empty: 'nothing on you' }, { kind: 'me' }] })
  expect(overviewGroups({ items: [] })).toMatchObject({ headline: '0 on you', groups: [{ kind: 'you' }] })
  expect(overviewGroups({ items: [{ key: 'o', move: 'x', holder: { external: 'b' } }] }).headline).toBe('0 on you · 1 on others')
})

// Guards: the compact row (a list of sessions) carrying more than the headline and On you.
test('compact: the headline and the On you items, without links or lead; none when nothing is on you', () => {
  const full = { ...O, lead: 'L', items: O.items.map(i => ({ ...i, links: ['https://a.b/c'] })) }
  const c = boardOverview(full, 9, true)
  expect(c).toMatchObject({ headline: '2 on you · 1 on me · 2 on others', compact: true })
  expect(c.lead).toBeUndefined()
  expect(c.groups.map(g => g.kind)).toEqual(['you'])
  expect(c.groups[0]!.items).toEqual([{ key: 'y1', move: 'x', holder: 'you' }, { key: 'y2', move: 'x', holder: 'you' }])
  expect(boardOverview({ items: [{ key: 'm', move: 'x', holder: 'me' }] }, 9, true).groups).toEqual([])
})

// Guards: the red marker missing for an item held by you, or a need counted twice.
test('needs-you: an item held by you is an open need; a needs_you line naming its key is the same need', () => {
  const p = (needsYou: string[], overview?: ProgressOverview) => ({ progress: { needsYou, at: 10, ...(overview ? { overview } : {}) } })
  expect(openNeed(p([], O))).toBe(true)
  expect(openNeed(p([], { items: [{ key: 'm', move: 'x', holder: 'me' }] }))).toBe(false)
  expect(openNeed(p([]))).toBe(false)
  // Guards: the operator's reply closing an item the session still says is on them (the row would say nothing is needed under an On you).
  expect(openNeed({ ...p([], O), lastOperatorMessageAt: 11 })).toBe(true)
  expect(openNeed({ ...p(['pick one']), lastOperatorMessageAt: 11 })).toBe(false)
  expect(openLines({ ...p(['pick one'], O), lastOperatorMessageAt: 11 })).toBe(false)
  expect(openLines(p(['pick one'], O))).toBe(true)
  expect(homeStatus({ connected: true, waitsOnOperator: openNeed(p([], O)) } as any)).toBe('needs_you')
})

// Guards: the overflow cut taking from the first group, leaving a title with no items, or calling an overflow "nothing on you".
test('cut: items come off the end of the last groups; an emptied group goes; On you that had items never says nothing', () => {
  const { groups } = overviewGroups(O)
  const count = (g: typeof groups) => g.reduce((n, x) => n + x.items.length, 0)
  const cut = cutGroups(groups, g => count(g) <= 3)
  expect(cut.hidden).toBe(2)
  expect(cut.groups.map(g => g.items.map(i => i.key))).toEqual([['y1', 'y2'], ['m1']])
  const all = cutGroups(groups, g => count(g) === 0)
  expect(all).toMatchObject({ hidden: 5, groups: [] })
  expect(cutGroups(overviewGroups({ items: [] }).groups, () => true).groups).toHaveLength(1)
})

// Guards: a link named by something unreadable in a masked link.
test('a link is named short: PR number, issue number, Linear key, thread, else its host', () => {
  expect(linkLabel('https://github.com/o/r/pull/10216/files')).toBe('PR #10216')
  expect(linkLabel('https://github.com/o/r/issues/4')).toBe('Issue #4')
  expect(linkLabel('https://linear.app/ang/issue/BANK-12/the-title')).toBe('BANK-12')
  expect(linkLabel('https://discord.com/channels/1/2/3')).toBe('thread')
  expect(linkLabel('https://acme.slack.com/archives/C1/p2')).toBe('thread')
  expect(linkLabel('https://www.example.com/a/b')).toBe('example.com')
})

// Guards: key `A-1` taking a line about `A-10` (or `A-1-2`, or `XA-1`) for its own.
test('a needs_you line is covered when it names an item\'s key as a whole token', () => {
  const o: ProgressOverview = { items: [{ key: 'A-1', move: 'x', holder: 'you' }, { key: 'a.b (c)', move: 'x', holder: 'you' }] }
  for (const yes of ['A-1', 'sign a-1 today', 'A-1: sign', '(A-1)', 'see A-1, then A-10', 'ping a.b (c).']) expect(coveredByOverview(yes, o)).toBe(true)
  for (const no of ['A-10 needs a signature', 'A-1-2', 'XA-1', 'A-1x', 'A_1', 'a-1b', 'axb (c)']) expect(coveredByOverview(no, o)).toBe(false)
  expect(coveredByOverview('A-1', undefined)).toBe(false)
})
