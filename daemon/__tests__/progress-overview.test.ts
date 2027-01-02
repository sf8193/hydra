// A reply's `progress.overview` (a lead and items, each held by you, me or someone else): parsed, bounded, kept, cleared, derived.
import { expect, test } from 'bun:test'
import { parseProgress, recordProgress } from '../../app/progress.js'
import { asksNow } from '../../app/thread-board.js'
import { moreText, boardOverview, cutGroups, fitOverview, itemsFollowing, itemsOf, linesAreNeeds, heldOf, linkLabel, needMark, OLD_NEED_MS, onYouOf as onYouAt, overviewGroups, waitMark, type ProgressOverview } from '../../shared/home-board.js'
import { homeStatus, needsOperator, openLines, openNeed } from '../../infra/home-status.js'
import { registry, type SessionInfo, SessionProgress } from '../../sessions/registry.js'

const base = { in_flight: 'a', next: 'b', needs_you: [] as string[], holder: 'me' as const }
const T0 = Date.parse('2026-12-17T10:00:00Z')
const item = (key: string, holder: unknown, over: Record<string, unknown> = {}) => ({ key, move: `do ${key}`, holder, ...over })
const OK = { lead: 'BANK-1 first', items: [item('BANK-1', 'you', { url: 'https://linear.app/x/issue/BANK-1', since: '2026-12-17T10:00:00Z', links: ['https://discord.com/channels/1/2/3'] })] }
const STORED: ProgressOverview = { at: 5, lead: 'BANK-1 first', items: [{ key: 'BANK-1', url: 'https://linear.app/x/issue/BANK-1', move: 'do BANK-1', seen: 5, holder: 'you', since: T0, links: ['https://discord.com/channels/1/2/3'] }] }
const ovOf = (items: ProgressOverview['items']): ProgressOverview => ({ items, at: 5 })
const prog = (overview: ProgressOverview): SessionProgress => ({ inFlight: '', next: '', needsYou: [], at: 0, overview })
// The On you as of a time before anything is older than a day, its block never null (the tests of null and of age call onYouAt).
const onYouOf = (rows: Parameters<typeof onYouAt>[0], fits: Parameters<typeof onYouAt>[1], scope?: Parameters<typeof onYouAt>[3]) => { const r = onYouAt(rows, fits, 1000, scope); return { ...r, onYou: r.onYou! } }
/** The note without the warnings on how items read (their own spec: overview-reads.test.ts): what these specs are about is parsing. */
const parsed = (note?: string) => note?.split('; ').filter(n => !n.includes(' reads badly: ')).join('; ') || undefined
const set = (r: ReturnType<typeof parseProgress>) => { if (r.kind !== 'set') throw new Error(`not set: ${JSON.stringify(r)}`); return r }

// Guards: the overview not reaching the stored progress, or a time left as text.
test('a valid overview is stored on the progress, its time as epoch ms', () => {
  const r = set(parseProgress({ ...base, overview: OK } as any, 5))
  expect(r.progress.overview).toEqual(STORED)
  expect(parsed(r.note)).toBeUndefined()
})

// Guards: an absent overview wiping the last one (null is how a session says "keep"; only an explicit null clears).
test('absent keeps the last overview, null clears it', () => {
  expect(set(parseProgress(base, 5, prog(STORED))).progress.overview).toEqual(STORED)
  expect(set(parseProgress({ ...base, overview: null }, 5, prog(STORED))).progress.overview).toBeUndefined()
  expect(set(parseProgress(base, 5)).progress.overview).toBeUndefined()
  expect('overview' in set(parseProgress(base, 5)).progress).toBe(false)
})

// Guards: a cleared item back each time its session sends its list again, or one asked anew (other words, a newer time, another holder first) staying hidden.
test('an item the operator cleared stays cleared until it is asked anew', () => {
  const at = T0 + 1000, was = prog({ at: 5, items: [{ key: 'A', move: 'do A', holder: 'you', seen: 5, since: T0, dismissed: at }] })
  const open = (over: Record<string, unknown>, prior = was) => openNeed({ progress: set(parseProgress({ ...base, overview: { items: [item('A', 'you', over)] } } as any, at + 5000, prior)).progress })
  const iso = (ms: number) => new Date(ms).toISOString()
  expect([open({}), open({ since: iso(T0) }), open({ move: 'Do  a' })]).toEqual([false, false, false])
  expect([open({ since: iso(at + 1) }), open({ move: 'do A again' })]).toEqual([true, true])
  const mine = set(parseProgress({ ...base, overview: { items: [item('A', 'me')] } } as any, at + 1, was)).progress
  expect(open({}, mine)).toBe(true)
  // Cleared, an item named as its session no longer stands in for the session's own line.
  expect(itemsOf({ name: 'a', url: '', openLines: false, progress: { ...was, inFlight: 'on it' } }).self?.move).toBe('on it')
})

// Guards: a cleared review hiding the merge that follows it under the same words, or the same words about another PR or page.
test('an item the operator cleared comes back with another act or link', () => {
  const pr = (n: number) => `https://github.com/o/r/pull/${n}`, review = { verb: 'review', via: 'pr' }
  const send = (over: Record<string, unknown>, prior?: SessionProgress) => set(parseProgress({ ...base, overview: { items: [{ key: 'PR-1', move: 'the login fix', holder: 'you', act: review, url: 'https://example.com/case', move_url: pr(1), ...over }] } } as any, T0, prior)).progress
  const cleared = (over: Record<string, unknown>) => { const p = send(over); p.overview!.items[0]!.dismissed = T0; return p }
  const was = cleared({}), login = cleared({ act: { verb: 'login', via: 'page' } })
  const open = (over: Record<string, unknown>, prior = was) => openNeed({ progress: send(over, prior) })
  expect(open({})).toBe(false)
  expect([{ act: { verb: 'merge', via: 'pr' } }, { act: null }, { move_url: pr(2) }, { url: 'https://example.com/other' }].map(o => open(o))).toEqual([true, true, true, true])
  expect(open({ act: { verb: 'check', via: 'page' } }, login)).toBe(true)
  expect(asked(send({ act: { verb: 'merge', via: 'pr' } }, was)).merges).toEqual([pr(1)])
})

// What a progress puts before the operator: the merge cards, and whether Done is offered on each line.
const asked = (progress: SessionProgress) => {
  registry.set('s1', { sessionId: 's1', tmuxName: 's1', threadId: 'web-1', engine: 'claude', sessionType: 'thread_owner', createdAt: 1, progress } as never)
  try { const asks = asksNow(); return { merges: asks.flatMap(a => 'prUrl' in a && a.prUrl ? [a.prUrl] : []), done: asks.map(a => a.canDone) } } finally { registry.delete('s1') }
}

// Guards: a merge asked by the turn behind a `needs_you` line having no card, or one offered for another act, a link that is no PR or someone else's turn.
test('a turn that merges is one merge card, and neither it nor the line said in its place has a Done', () => {
  const url = 'https://github.com/o/r/pull/7', turn = { ...prog({ at: 5, items: [] }), overview: undefined, at: 5, next: 'PR 7', needsYou: ['Merge #7?'], holder: 'you' as const, act: { verb: 'merge', via: 'pr' } as const, nextUrl: url }
  expect(asked(turn)).toEqual({ merges: [url], done: [false, false] })
  for (const other of [{ act: { verb: 'review', via: 'pr' } as const }, { nextUrl: 'https://evil.test/o/r/pull/7' }, { act: undefined }, { holder: 'me' as const }]) expect(asked({ ...turn, ...other }).merges).toEqual([])
})

// Guards: a merge whose `url` is the PR too, which drops its `move_url`, losing its card and taking a Done.
test('a merge item whose url is its PR has a merge card and no Done', () => {
  const url = 'https://github.com/o/r/pull/1'
  const { progress } = set(parseProgress({ ...base, overview: { items: [item('PR-1', 'you', { act: { verb: 'merge', via: 'pr' }, url, move_url: url })] } } as any, T0))
  expect(asked(progress)).toEqual({ merges: [url], done: [false] })
})

// Guards: an item waiting since a later time than the one cleared staying hidden because that time is before the press.
test('a cleared item comes back with a later since than it had, even one before the press', () => {
  const at = (hhmm: string) => `2026-12-17T${hhmm}:00Z`
  const was = prog({ at: 5, items: [{ key: 'A', move: 'do A', holder: 'you', seen: 5, since: Date.parse(at('09:00')), dismissed: Date.parse(at('10:02')) }] })
  const send = (since?: string, prior = was) => set(parseProgress({ ...base, overview: { items: [item('A', 'you', since ? { since: at(since) } : {})] } } as any, T0, prior)).progress
  const open = (since: string, prior = was) => openNeed({ progress: send(since, prior) })
  expect([open('09:00'), open('10:00')]).toEqual([false, true])
  // Sent once without a since, or with an earlier one, in between.
  expect([open('09:00', send()), open('10:00', send()), open('09:00', send('08:00'))]).toEqual([false, true, false])
})

// Guards: a card filed under another session's item of the same key, which leaves the item it decides open to Done.
test('a decision card folds into its own session\'s item when another has the same key', () => {
  const row = (id: string, more: object = {}) => ({ sessionId: id, name: id, url: '', openLines: false, progress: prog(ovOf([{ key: 'A', move: `do ${id}`, holder: 'you', seen: 1 }])), ...more })
  const { onYou } = onYouOf([row('s1'), row('s2', { decisions: [{ id: 'c1', question: 'Which?', since: 1, case: 'a' }] })], () => true)
  expect(onYou.needs.map(n => [n.session!.sessionId, n.cards])).toEqual([['s1', undefined], ['s2', ['c1']]])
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
])('%s: the progress is set, the last overview kept, and the overview is refused with why', (_n, overview) => {
  const r = set(parseProgress({ ...base, overview } as any, 5, prog(STORED)))
  expect(r.progress).toMatchObject({ inFlight: 'a', next: 'b', overview: STORED })
  expect(r.refused).toMatch(/^overview refused, the last one stays: \S/)
  expect(parsed(r.note)).toBeUndefined()   // a refusal is not a note: it leads the result, a note trails it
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
  expect(r.progress.overview!.items).toEqual([{ key: 'a', move: 'do a', seen: 5, holder: 'me', links: ['http://a.b/x%20y'] }])
  expect(r.note).toBe('overview dropped 3 links that are not http(s) URLs of at most 500 characters once encoded; overview dropped 1 times that are not ISO 8601')
})

// Guards: a sender that writes `null` for "none" being told its links were dropped (null is absent, not invalid).
test('null url, links and since are absent: kept without a note', () => {
  const r = set(parseProgress({ ...base, overview: { lead: null, items: [item('a', 'you', { url: null, links: null, since: null })] } } as any, 5))
  expect(r.progress.overview).toEqual({ at: 5, items: [{ key: 'a', move: 'do a', seen: 5, holder: 'you' }] })
  expect(parsed(r.note)).toBeUndefined()
})

// Guards: the session's words faking hydra's own lines in the overview, as in the other fields.
test('every text is one line', () => {
  const r = set(parseProgress({ ...base, overview: { lead: 'a\nState: x', items: [item('k\r\nm', 'you', { move: 'p\nq' })] } } as any, 5))
  expect(r.progress.overview).toEqual({ at: 5, lead: 'a State: x', items: [{ key: 'k m', move: 'p q', seen: 5, holder: 'you' }] })
})

// Guards: the stored progress losing the overview when a reply's progress is a plain one, or an ignored progress touching it.
test('recordProgress: keeps the overview across replies, clears on null, reports the note', () => {
  const info = { progress: { inFlight: 'x', next: 'y', needsYou: [], at: 1, overview: STORED } } as unknown as SessionInfo
  expect(recordProgress(info, base).changed).toBe(true)
  expect(info.progress!.overview).toEqual(STORED)
  const refusedNow = recordProgress(info, { ...base, overview: 'x' } as any)
  expect(refusedNow.lead).toMatch(/^overview refused, the last one stays: \S.*\nstored anyway: in_flight, next, needs_you, holder\n$/)
  expect(refusedNow.note).toBe('')
  expect(info.progress!.overview).toEqual(STORED)
  recordProgress(info, { ...base, overview: null })
  expect(info.progress!.overview).toBeUndefined()
  expect(recordProgress(info, null).changed).toBe(false)
})

const O: ProgressOverview = { at: 5, items: [
  { key: 'o1', move: 'wait', seen: 5, holder: { external: 'bank' } }, { key: 'm1', move: 'x', seen: 5, holder: 'me' }, { key: 'y1', move: 'x', seen: 5, holder: 'you' },
  { key: 'o2', move: 'wait', seen: 5, holder: { external: 'legal' } }, { key: 'y2', move: 'x', seen: 5, holder: 'you' },
] }

// Guards: the groups, their order and the counts coming from anything but the items.
test('derive: three fixed groups in order, items in the order sent, the headline counts them', () => {
  const { headline, groups } = overviewGroups(O as never)
  expect(headline).toBe('2 on you · 1 on me · 2 on others')
  expect(groups.map(g => [g.title, g.items.map(i => i.key)])).toEqual([['🫵 On you', ['y1', 'y2']], ['🤖 On me', ['m1']], ['🤼 On others', ['o1', 'o2']]])
})

// Guards: a zero term in the headline (except on you), an empty me/others group drawn, On you not saying so when empty.
test('derive: zero terms are left out except on you; empty me and others groups are omitted, On you says nothing on you', () => {
  expect(overviewGroups(ovOf([{ key: 'm', move: 'x', seen: 5, holder: 'me' }]) as never)).toMatchObject({ headline: '0 on you · 1 on me', groups: [{ kind: 'you', items: [], empty: 'nothing on you' }, { kind: 'me' }] })
  expect(overviewGroups(ovOf([]) as never)).toMatchObject({ headline: '0 on you', groups: [{ kind: 'you' }] })
  expect(overviewGroups(ovOf([{ key: 'o', move: 'x', seen: 5, holder: { external: 'b' } }]) as never).headline).toBe('0 on you · 1 on others')
})

// Guards: the compact row (a list of sessions) carrying more than the headline and On you.
test('compact: the headline, the On you items and the items that have a builder, links inline, no lead; none when nothing else is drawn', () => {
  const full = { ...O, lead: 'L', items: [...O.items.map(i => ({ ...i, links: ['https://a.b/c'] })), { key: 'b1', move: 'x', seen: 5, holder: 'me' as const, builder: 'frog' }] }
  const c = boardOverview(full as never, true, true, 0)
  expect(c).toMatchObject({ headline: '2 on you · 2 on me · 2 on others', compact: true })
  expect(c.lead).toBeUndefined()
  expect(c.groups.map(g => g.kind)).toEqual(['you', 'me'])
  expect(c.groups[0]!.items.map(i => [i.key, i.links])).toEqual([['y1', [{ url: 'https://a.b/c', label: 'a.b' }]], ['y2', [{ url: 'https://a.b/c', label: 'a.b' }]]])
  expect(c.groups[1]!.items.map(i => i.key)).toEqual(['b1'])
  expect(boardOverview(ovOf([{ key: 'm', move: 'x', seen: 5, holder: 'me' }]) as never, true, true, 0).groups).toEqual([])
})

// Guards: the red marker missing for an item held by you, or a need counted twice.
test('needs-you: an item held by you is an open need; a needs_you line naming its key is the same need', () => {
  const p = (needsYou: string[], overview?: ProgressOverview) => ({ progress: { needsYou, at: 10, ...(overview ? { overview } : {}) } })
  expect(openNeed(p([], O))).toBe(true)
  expect(openNeed(p([], ovOf([{ key: 'm', move: 'x', seen: 5, holder: 'me' }])))).toBe(false)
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
  const { groups } = overviewGroups(O as never)
  const count = (g: typeof groups) => g.reduce((n, x) => n + x.items.length, 0)
  const cut = cutGroups(groups, g => count(g) <= 3)
  expect(cut.hidden).toBe(2)
  expect(cut.groups.map(g => g.items.map(i => i.key))).toEqual([['y1', 'y2'], ['m1']])
  const all = cutGroups(groups, g => count(g) === 0)
  expect(all).toMatchObject({ hidden: 5, groups: [] })
  expect(cutGroups(overviewGroups(ovOf([]) as never).groups, () => true).groups).toHaveLength(1)
})

// Guards: the cut emptying On you of its unlisted items and taking the "listed above" count with it.
test('cut: an On you group that says how many are listed above stays when every item of it is cut', () => {
  const [you, ...rest] = overviewGroups(O as never).groups
  const cut = cutGroups([{ ...you!, items: you!.items.slice(0, 1), above: 3 }, ...rest], g => g.every(x => x.items.length === 0))
  expect(cut.groups.map(g => g.kind)).toEqual(['you'])
  expect(cut.groups[0]).toMatchObject({ above: 3 })
})

// Guards: a link named by something unreadable in a masked link.
test('a link is named for what it opens: PR number, issue number, Linear key, thread, Slack, task, else its host', () => {
  expect(linkLabel('https://github.com/o/r/pull/10216/files')).toBe('PR #10216')
  expect(linkLabel('https://github.com/o/r/issues/4')).toBe('Issue #4')
  expect(linkLabel('https://linear.app/ang/issue/BANK-12/the-title')).toBe('BANK-12')
  expect(linkLabel('https://discord.com/channels/1/2/3')).toBe('thread')
  expect(linkLabel('https://acme.slack.com/archives/C1/p2')).toBe('Slack')
  expect(linkLabel('https://acme.slack.com/archives/C1/p2?thread_ts=1.2')).toBe('Slack')
  expect(linkLabel('https://ops.example.com/maintenance_tasks/ui/tasks/Maintenance::CatchUpTask')).toBe('task')
  expect(linkLabel('https://www.example.com/a/b')).toBe('example.com')
})

// Guards: a session that sends an overview also drawing its older needs_you lines (one case twice, perhaps held by someone else), or a kept overview hiding the session's newer line from every surface.
test('with an overview, a needs_you line counts only when sent after it', () => {
  expect(linesAreNeeds({ at: 1 })).toBe(true)
  expect(linesAreNeeds({ at: 5, overview: ovOf([]) })).toBe(false)
  expect(linesAreNeeds({ at: 6, overview: ovOf([]) })).toBe(true)
  const sent = set(parseProgress({ ...base, needs_you: ['CASE-83 needs a nod', 'approve the plan'], overview: { items: [item('CASE-83', { external: 'legal' }), item('K-2', 'you', { since: '2026-12-17T10:00:00Z' })] } } as any, 100)).progress
  const r1 = onYouOf([{ ...rowOf('a', {}), progress: sent }], () => true)
  expect(r1.onYou.needs.map(n => n.key ?? n.text)).toEqual(['K-2'])
  expect(r1.shown.size).toBe(0)
  // A later reply that leaves the overview out and asks something new: the line shows beside the kept items, and the status says Needs you.
  const later = set(parseProgress({ ...base, needs_you: ['pick a vendor'] } as any, 900, sent)).progress
  expect(later.overview!.at).toBe(100)
  const info = { progress: later, lastOperatorMessageAt: 0, attentionAt: 0 }
  const r2 = onYouOf([{ ...rowOf('a', {}), progress: later }], () => true)
  expect(r2.onYou.needs.map(n => n.key ?? n.text)).toEqual(['pick a vendor', 'K-2'])   // oldest first
  expect(needsOperator(info, [])).toBe(true)
  // With the overview holding nothing for the operator, the newer line alone is what shows.
  const nothing = set(parseProgress({ ...base, overview: { items: [item('K-9', 'me')] } } as any, 100)).progress
  const later2 = set(parseProgress({ ...base, needs_you: ['pick a vendor'] } as any, 900, nothing)).progress
  expect(openNeed({ progress: later2, lastOperatorMessageAt: 0 })).toBe(true)
  expect(onYouOf([{ ...rowOf('a', {}), progress: later2 }], () => true).onYou.needs.map(n => n.text)).toEqual(['pick a vendor'])
  expect(openNeed({ progress: nothing, lastOperatorMessageAt: 0 })).toBe(false)
})

// Guards: a needs_you sent in the same reply as an overview vanishing without a word (the overview speaks for the operator's needs, so the line is not shown).
test('a needs_you beside an overview sent in the same reply is noted; one in a later reply, or an overview-less reply, is not', () => {
  const same = set(parseProgress({ ...base, needs_you: ['pick one'], overview: OK } as any, 5))
  expect(parsed(same.note)).toBe('needs_you is not shown beside an overview sent in the same reply; put it in the overview as an item held by "you"')
  const later = set(parseProgress({ ...base, needs_you: ['pick one'] } as any, 9, same.progress))
  expect(later.note).toBeUndefined()
  expect(set(parseProgress({ ...base, needs_you: ['pick one'] } as any, 9)).note).toBeUndefined()
  expect(parsed(set(parseProgress({ ...base, overview: OK } as any, 9)).note)).toBeUndefined()
})

// Guards: a reply that leaves the overview out making its items newer (an item with no `since` was dated by the reply's time).
test('a kept overview keeps the time it was sent: an item with no `since` is not made newer by a later reply', () => {
  const first = set(parseProgress({ ...base, overview: { items: [item('K-1', 'you')] } } as any, 100)).progress
  const later = set(parseProgress(base, 900, first)).progress
  expect(later.at).toBe(900)
  expect(later.overview!.at).toBe(100)
  const row = { sessionId: 'a', name: 'a', url: 'u', openLines: false, progress: later }
  expect(onYouOf([row], () => true).onYou.needs.map(n => n.since)).toEqual([100])
})

// Guards: re-sending an overview making every item with no `since` as new as the reply, which resets how long it has waited on the operator.
test('an item sent again with the same key and holder keeps the time it was first seen; a new key or another holder starts again', () => {
  const send = (items: unknown[], at: number, prior?: ProgressOverview) => set(parseProgress({ ...base, overview: { items } } as any, at, prior && prog(prior))).progress.overview!
  const first = send([item('K-1', 'you'), item('K-2', 'me')], 100)
  const again = send([item('k-1', 'you', { move: 'reworded' }), item('K-2', 'you'), item('K-3', 'you')], 900, first)
  expect(again.items.map(i => [i.key, i.seen])).toEqual([['k-1', 100], ['K-2', 900], ['K-3', 900]])
  expect(again.at).toBe(900)
  const dated = send([item('K-1', 'you', { since: '2026-12-17T10:00:00Z' })], 1500, again)
  expect(dated.items[0]).toMatchObject({ since: T0, seen: 100 })
  expect(onYouOf([{ sessionId: 'a', name: 'a', url: 'u', openLines: false, progress: { needsYou: [], at: 900, overview: again } }], () => true).onYou.needs.map(n => n.since)).toEqual([100, 900, 900])
})

// Guards: sending a `needs_you` line again making it as new as the reply, which puts a long-waiting line first into "+N more".
test('a needs_you line sent again keeps the time it was first seen; one dropped and sent later starts again', () => {
  const send = (lines: string[], at: number, prior?: SessionProgress) => set(parseProgress({ ...base, needs_you: lines } as any, at, prior)).progress
  const first = send(['Pick one', 'Sign it'], 100)
  const again = send(['pick ONE', 'New one'], 900, first)
  expect(again.needsSeen).toEqual({ 'pick one': 100, 'new one': 900 })
  const back = send(['Sign it'], 1500, again)
  expect(back.needsSeen).toEqual({ 'sign it': 1500 })
  const row = (progress: SessionProgress) => ({ sessionId: 'a', name: 'a', url: 'u', openLines: true, progress })
  expect(onYouOf([row(again)], () => true).onYou.needs.map(n => [n.text, n.since])).toEqual([['pick ONE', 100], ['New one', 900]])
  // A record from before the field: the line is as old as the progress was.
  const { needsSeen: _n, ...old } = first
  expect(send(['Pick one'], 900, old).needsSeen).toEqual({ 'pick one': 100 })
  expect(onYouOf([row(old)], () => true).onYou.needs.map(n => n.since)).toEqual([100, 100])
})

// Guards: a gateway with no measure listing every line, which on Slack fails the whole publish.
test('On you: a measure that fits nothing lists nothing and counts all', () => {
  const r = onYouOf([{ sessionId: 'a', name: 'a', url: 'u', openLines: true, progress: { needsYou: ['x', 'y'], at: 1 } }], () => false)
  expect(r.onYou).toMatchObject({ needs: [], more: 2 })
  expect(r.shown.size).toBe(0)
})

// Guards: the top block drawing fewer lines than it counted, or a row saying "listed above" of a line that was cut for room.
test('On you: the lines that fit are the lines listed, and a row says "listed above" of those alone', () => {
  const rows = Array.from({ length: 4 }, (_, i) => ({ sessionId: `s${i}`, name: `s${i}`, url: 'u', openLines: false,
    progress: { needsYou: [], at: 0, overview: { at: 50 + i, items: [{ key: `K-${i}`, move: 'x', holder: 'you' as const, seen: 50 + i }] } } }))
  const r = onYouOf(rows, needs => needs.length <= 2)
  expect(r.onYou.needs.map(n => n.key)).toEqual(['K-0', 'K-1'])
  expect(r.onYou.more).toBe(2)
  expect([...r.listed]).toEqual(['s0\nK-0', 's1\nK-1'])
  expect(onYouOf(rows, () => false)).toMatchObject({ onYou: { needs: [], more: 4 }, listed: new Set() })
})

// Guards: a bad `links` value being reported as bad links, which hides that it was not a list.
test('links that are not a list get their own note', () => {
  const r = set(parseProgress({ ...base, overview: { items: [item('a', 'me', { links: 'https://a.b' })] } } as any, 5))
  expect(r.progress.overview!.items).toEqual([{ key: 'a', move: 'do a', seen: 5, holder: 'me' }])
  expect(r.note).toBe('overview dropped the links of 1 items: links must be a list')
})

const rowOf = (sessionId: string, progress: object, openLines = true) => ({ sessionId, name: sessionId, url: `u/${sessionId}`, openLines, progress: { needsYou: [] as string[], at: 50, ...progress } as any })

// Guards: two sessions asking the same thing becoming one need.
test('On you: equal lines from two sessions are two entries, each in its own row; a session with an overview adds none', () => {
  const a = rowOf('a', { needsYou: ['approve the plan', 'K-1 needs a nod'], overview: { at: 60, items: [{ key: 'K-1', move: 'nod', holder: 'you', since: 10, seen: 10 }] } })
  const b = rowOf('b', { needsYou: ['approve the plan'] })
  const c = rowOf('c', { needsYou: ['approve the plan'] })
  const { onYou, shown, listed } = onYouOf([a, b, c], () => true)
  expect(onYou.needs.map(n => [n.session?.name, n.key ?? n.text])).toEqual([['a', 'K-1'], ['b', 'approve the plan'], ['c', 'approve the plan']])
  expect([...shown].sort()).toEqual(['b\napprove the plan', 'c\napprove the plan'])
  expect([...listed]).toEqual(['a\nK-1'])
})

// Guards: a board of one session's tree showing a block that only repeats its own row, or naming its own session on every line.
test('On you on a scoped board: its own lines do not name it; with an overview of its own there is no block', () => {
  const own = rowOf('own', { needsYou: ['pick one'] })
  const kid = rowOf('kid', { needsYou: ['sign it'], at: 60 })
  const scoped = onYouOf([own, kid], () => true, { own: 'own' })
  expect(scoped.onYou.needs.map(n => [n.session?.name, n.text])).toEqual([[undefined, 'pick one'], ['kid', 'sign it']])
  const ov = { at: 40, items: [{ key: 'K-1', move: 'nod', holder: 'you' as const, since: 10, seen: 10 }] }
  expect(onYouAt([rowOf('own', { overview: ov }), kid], () => true, 1000, { own: 'own' })).toEqual({ onYou: null, shown: new Set(), listed: new Set() })
  // A line it sent after its overview is not in that overview: the block is drawn, and has it.
  const newer = onYouAt([rowOf('own', { overview: ov, needsYou: ['pick a vendor'], at: 90 })], () => true, 1000, { own: 'own' }).onYou
  expect(newer?.needs.map(n => [n.session, n.key ?? n.text])).toEqual([[undefined, 'K-1'], [undefined, 'pick a vendor']])
  // An all-sessions board, and a scoped board whose own session is not live (it has no row): the block is drawn.
  expect(onYouAt([rowOf('own', { overview: ov })], () => true, 1000).onYou?.needs.map(n => n.key)).toEqual(['K-1'])
  expect(onYouAt([kid], () => true, 1000, { own: undefined }).onYou?.needs.map(n => n.text)).toEqual(['sign it'])
})

// Guards: a wait drawn from 23 hours, a mark at 24 hours differing from the fold's, or "⚠ NaNd" for an item with no time.
test('waitMark: nothing under a day, whole days from a day, nothing for a time that is missing', () => {
  expect([waitMark(0, OLD_NEED_MS - 1), waitMark(0, OLD_NEED_MS), waitMark(0, 3 * OLD_NEED_MS + 1)]).toEqual([undefined, '⚠ 1d', '⚠ 3d'])
  expect(waitMark(Number.NaN, 5 * OLD_NEED_MS)).toBeUndefined()
  expect(waitMark(undefined as unknown as number, 5 * OLD_NEED_MS)).toBeUndefined()
})

// Guards: a need waiting for days taking the top of the block of every session, past the ones that need the operator now.
test('On you: oldest first, so a wait past a day is listed before a fresh one; past the room the count says how many are past a day', () => {
  const NOW = 10 * OLD_NEED_MS
  const rows = [rowOf('old', { needsYou: ['stale'], at: NOW - OLD_NEED_MS - 1 }), rowOf('edge', { needsYou: ['a day'], at: NOW - OLD_NEED_MS }), rowOf('new', { needsYou: ['fresh'], at: NOW - 1000 })]
  const all = onYouAt(rows, () => true, NOW)
  expect(all.onYou!.needs.map(n => n.text)).toEqual(['stale', 'a day', 'fresh'])   // a day exactly is old: the same test as the wait mark
  expect(all.onYou).toMatchObject({ more: 0, pastDay: 0 })
  expect([...all.shown].sort()).toEqual(['edge\na day', 'new\nfresh', 'old\nstale'])
  // Room for one: the oldest is listed; of the two counted, 'a day' is past a day.
  const room = onYouAt(rows, needs => needs.length <= 1, NOW)
  expect(room.onYou!.needs.map(n => n.text)).toEqual(['stale'])
  expect(room.onYou).toMatchObject({ more: 2, pastDay: 1 })
  expect(moreText(2, 1)).toBe('+2 more, 1 past a day')
  expect(moreText(2, 0)).toBe('+2 more')
  expect(onYouAt(rows, () => true, NOW, {}).onYou!.needs).toHaveLength(3)
})

// Guards: the status saying Needs you for a line the board no longer draws.
test('a needs_you line older than the overview is not a need: the status follows the items', () => {
  const info = { progress: { needsYou: ['pick one'], at: 30, overview: { at: 40, items: [{ key: 'K-1', move: 'wait', holder: 'me' as const, seen: 10 }] } }, lastOperatorMessageAt: 0, attentionAt: 0 }
  expect(openLines(info)).toBe(true)
  expect(openNeed(info)).toBe(false)
  expect(needsOperator(info, [])).toBe(false)
  expect(openNeed({ ...info, progress: { ...info.progress, overview: undefined } })).toBe(true)
})

// Guards: the view saying On you while the status says nothing is needed: the two are one rule, so an operator's reply moves neither for an item.
test('an item held by you: the status and the On you block agree after the operator writes', () => {
  const info = { progress: { needsYou: ['pick one'], at: 50, overview: { at: 40, items: [{ key: 'K-1', move: 'nod', holder: 'you', since: 10 }] } }, lastOperatorMessageAt: 99, attentionAt: 0 } as any
  expect(needsOperator(info, [])).toBe(true)
  expect(onYouOf([{ sessionId: 's', name: 's', url: 'u', openLines: openLines(info), progress: info.progress }], () => true).onYou.needs.map(n => n.key)).toEqual(['K-1'])
  info.progress.overview.items[0].holder = 'me'
  expect(needsOperator(info, [])).toBe(false)
  expect(onYouOf([{ sessionId: 's', name: 's', url: 'u', openLines: openLines(info), progress: info.progress }], () => true).onYou.needs).toEqual([])
})

// Guards: a row drawing the items the top block lists, or hiding the ones it could not list.
test('a row leaves out the On you items the top lists (the headline counts them), and keeps the ones the top could not list', () => {
  const o = ovOf(Array.from({ length: 3 }, (_, i) => ({ key: `K-${i}`, move: 'x', seen: 5, holder: 'you' as const })))
  const all = boardOverview(o as never, true, false, 0, () => true)
  expect(all.groups).toEqual([])
  expect(all.headline).toBe('3 on you')
  const some = boardOverview(o as never, true, false, 0, i => i.key !== 'K-2').groups[0]!
  expect(some.items.map(i => i.key)).toEqual(['K-2'])
  expect(some.above).toBe(2)
  expect(boardOverview(o as never, true, true, 0, () => true).groups).toEqual([])
  expect(boardOverview(ovOf([]) as never, true, false, 0, () => true).groups[0]).toMatchObject({ empty: 'nothing on you' })
})

// Guards: a short name or a builder not reaching the stored item, a long name cut to half a name, or refused without the session being told.
test('an item keeps its short name and its builder; a name past 28 characters refuses the overview, and the reply says why', () => {
  const ok = set(parseProgress({ ...base, overview: { items: [item('C-1', 'you', { name: 'Refund approval', builder: ' frog ' })] } } as any, 5))
  expect(ok.progress.overview!.items[0]).toMatchObject({ key: 'C-1', name: 'Refund approval', builder: 'frog' })
  expect(parsed(ok.note)).toBeUndefined()
  const exact = 'x'.repeat(28)
  expect(set(parseProgress({ ...base, overview: { items: [item('C-1', 'you', { name: exact })] } } as any, 5)).progress.overview!.items[0]!.name).toBe(exact)
  const long = set(parseProgress({ ...base, overview: { items: [item('C-1', 'you', { name: 'x'.repeat(29) })] } } as any, 5, prog(STORED)))
  expect(long.progress.overview).toEqual(STORED)   // refused: the last one is kept
  expect(long.refused).toBe('overview refused, the last one stays: item C-1 has a name of more than 28 characters: a name is 2 to 4 words')
})

test('fitOverview: the session\'s own line is cut before any item is; it keeps a floor while items are cut', () => {
  const items = ['a', 'b', 'c', 'd'].map(k => ({ key: k, move: `move ${k}`, holder: 'me' as const, seen: 1 }))
  const ov = { stated: true, headline: 'h', groups: [{ kind: 'me' as const, title: 'On me', items }], compact: false } as never
  const room = (o: { groups: { items: unknown[] }[] }, selfLimit: number) => o.groups.reduce((n, g) => n + g.items.length * 10, 0) + Math.min(300, selfLimit)
  // 4 items (40) + an own line of up to 300 is 340: over 200 until the own line is cut to 120 (160); no item is lost.
  const a = fitOverview(ov, (o, _h, sl) => room(o, sl) <= 200)
  expect(a.hidden).toBe(0)
  expect(a.selfLimit).toBe(120)
  // Even at the floor (50: 90) three items fit but four do not at 80: the items are cut only then.
  const b = fitOverview(ov, (o, _h, sl) => room(o, sl) <= 80)
  expect(b.selfLimit).toBe(50)
  expect(b.hidden).toBeGreaterThan(0)
  // Nothing to cut: no own line is cut.
  expect(fitOverview(ov, () => true)).toMatchObject({ hidden: 0, selfLimit: Infinity })
})

// Guards: the last resort returning an overview over the room it was given (Slack rejects a block that long); it cuts the asks too, and counts every one it cuts.
test('fitOverview: the result is never over the room, even when the held-by-you asks alone were: it drops asks from the end and counts them', () => {
  const asks = Array.from({ length: 12 }, (_, i) => ({ key: `A-${i}`, move: `approve change number ${i} with all of its reasons`, holder: 'you' as const, seen: 1, since: i, chip: { name: `k${i}`, url: `https://x.test/k${i}`, lines: [`k${i} needs a ruling`], needs: true } }))
  const ov = { stated: true, headline: 'h', groups: [{ kind: 'you' as const, title: 'On you', items: asks }], compact: false } as never
  // Each ask takes 30 whatever its words (cutting words cannot help), and the "+N more" 10 when any were cut: room for 3 asks.
  const used = (o: { groups: { items: unknown[] }[] }, hidden: number) => o.groups.reduce((n, g) => n + g.items.length * 30, 0) + (hidden ? 10 : 0)
  const r = fitOverview(ov, (o, hidden) => used(o, hidden) <= 100)
  expect(used(r.overview as never, r.hidden)).toBeLessThanOrEqual(100)
  const kept = r.overview.groups.reduce((n, g) => n + g.items.length, 0)
  expect(kept + r.hidden).toBe(12)
  expect(kept).toBeGreaterThan(0)
  expect(r.overview.groups[0]!.items[0]!.key).toBe('A-0')   // the oldest kept
})

// Guards: the label lost between the reply and the stored item, a label past its bound cut mid-word, and an item with no label changing.
test('label: kept as sent, a label of more than 40 characters refuses the overview whole, none sent adds no field', () => {
  const label = 'cause fixed · impact restoring'
  const sent = (over: Record<string, unknown>) => parseProgress({ ...base, overview: { items: [item('INC-1', 'me', over)] } } as any, 5, prog(STORED))
  expect(set(sent({ name: 'Stuck wire', label })).progress.overview!.items[0]).toMatchObject({ name: 'Stuck wire', label })
  expect('label' in set(sent({ name: 'Stuck wire' })).progress.overview!.items[0]!).toBe(false)
  expect('label' in set(sent({ label: '  ' })).progress.overview!.items[0]!).toBe(false)
  expect(set(sent({ label: 'x'.repeat(40) })).progress.overview!.items[0]!.label).toHaveLength(40)
  const r = set(sent({ label: 'x'.repeat(41) }))
  expect(r.progress.overview).toEqual(STORED)
  expect(r.refused).toMatch(/^overview refused, the last one stays: item INC-1 has a label of more than 40 characters/)
})

// Guards: a label reaching the board model (the item, and the On you need it is) and drawn after the name; no label, the same line as before.
test('label: the board item and the On you need carry it, and a board with no label has no label field', () => {
  const ov = ovOf([{ key: 'INC-1', name: 'Stuck wire', label: 'cause fixed · impact restoring', move: 'call', seen: 5, holder: 'you' }, { key: 'INC-2', move: 'call', seen: 5, holder: 'me' }])
  const b = boardOverview(ov as never, true, false, 0)
  expect(b.groups.flatMap(g => g.items).map(i => i.label)).toEqual(['cause fixed · impact restoring', undefined])
  const r = onYouAt([{ sessionId: 'a', name: 'a', url: 'u', openLines: false, progress: { needsYou: [], at: 5, overview: ov } }], () => true, 1000)
  expect(r.onYou!.needs[0]).toMatchObject({ key: 'INC-1', name: 'Stuck wire', label: 'cause fixed · impact restoring' })
  expect(JSON.stringify(boardOverview(ovOf([{ key: 'K', move: 'm', seen: 5, holder: 'me' }]) as never, true, false, 0))).not.toContain('label')
})

// Guards: an item leaving its holder out without a builder to follow, a bad holder read as left out, and a followed turn's age starting again on every send.
test('an item may leave its holder out only when it names a builder; a holder that is none of the three is refused, not read as left out', () => {
  const kept = set(parseProgress({ ...base, overview: { items: [{ key: 'k', move: 'm', builder: 'crab' }] } } as any, 5))
  expect(kept.progress.overview!.items).toEqual([{ key: 'k', seen: 5, builder: 'crab', move: 'm' }])
  for (const bad of [{ key: 'k', move: 'm' }, { key: 'k', move: 'm', holder: 'someone', builder: 'crab' }, { key: 'k', move: 'm', holder: {}, builder: 'crab' }]) {
    const r = set(parseProgress({ ...base, overview: { items: [bad] } } as any, 5, prog(STORED)))
    expect(r.progress.overview).toEqual(STORED)
    expect(r.refused).toMatch(/^overview refused, the last one stays: \S/)
  }
})

test('an item that follows keeps the time hydra first saw it, while it sends no holder', () => {
  const first = set(parseProgress({ ...base, overview: { items: [{ key: 'k', move: 'm', builder: 'crab' }] } } as any, 5))
  const again = set(parseProgress({ ...base, overview: { items: [{ key: 'k', move: 'm2', builder: 'crab' }] } } as any, 900, first.progress))
  expect(again.progress.overview!.items[0]!.seen).toBe(5)
})

test('a declared turn keeps the time hydra first saw it while the same holder and next are sent again, and starts again when either changes', () => {
  const first = set(parseProgress({ ...base, holder: 'me' } as any, 5))
  expect(first.progress.turnSeen).toBe(5)
  const same = set(parseProgress({ ...base, holder: 'me' } as any, 900, first.progress))
  expect(same.progress.turnSeen).toBe(5)
  expect(set(parseProgress({ ...base, holder: 'you' } as any, 901, same.progress)).progress.turnSeen).toBe(901)
  expect(set(parseProgress({ ...base, holder: 'me', next: 'other' } as any, 902, same.progress)).progress.turnSeen).toBe(902)
})

test('a turn keeps its age when only the wording changes: the case of a next step, and any next step of someone else\'s turn', () => {
  const you = set(parseProgress({ ...base, holder: 'you', next: 'Approve the refund' } as any, 5))
  expect(set(parseProgress({ ...base, holder: 'you', next: 'approve the refund' } as any, 900, you.progress)).progress.turnSeen).toBe(5)
  expect(set(parseProgress({ ...base, holder: 'you', next: 'approve the refund today' } as any, 901, you.progress)).progress.turnSeen).toBe(901)
  const bank = set(parseProgress({ ...base, holder: { external: 'bank' }, next: 'bank confirms the return' } as any, 5))
  expect(set(parseProgress({ ...base, holder: { external: 'bank' }, next: 'waiting on the bank' } as any, 900, bank.progress)).progress.turnSeen).toBe(5)
  expect(set(parseProgress({ ...base, holder: { external: 'legal' }, next: 'waiting on the bank' } as any, 901, bank.progress)).progress.turnSeen).toBe(901)
})

// Guards: a decision card waiting on the operator absent from the 🫵 On you block, so the board said nothing was on them while a card sat open.
test('On you: each decision card waiting on the operator is a line, by its question, among the rest oldest first, with or without Progress', () => {
  const cards = [{ id: 'd1', question: 'Ship the fix now?', since: 50 }, { id: 'd2', question: 'Name it Foo or Bar?', since: 300 }]
  const withProgress = { sessionId: 'a', name: 'a', url: 'ua', openLines: true, progress: { needsYou: ['review the PR'], at: 200 }, decisions: cards }
  const cardsOnly = { sessionId: 'b', name: 'b', url: 'ub', openLines: false, decisions: [{ id: 'd3', question: 'Retry the job?', since: 100 }] }
  const { onYou } = onYouOf([withProgress, cardsOnly], () => true)
  expect(onYou.needs.map(n => [n.session?.name, n.text, n.since])).toEqual([['a', 'Ship the fix now?', 50], ['b', 'Retry the job?', 100], ['a', 'review the PR', 200], ['a', 'Name it Foo or Bar?', 300]])
  expect(onYou.needs.filter(n => n.decision).map(n => [n.decision, n.key])).toEqual([['d1', undefined], ['d3', undefined], ['d2', undefined]])
  expect(onYouOf([{ ...cardsOnly, decisions: [] }], () => true).onYou).toEqual({ needs: [], more: 0, pastDay: 0 })
})

// Guards: the card's id lives in `decision` alone (its row key is the session and its question, like a line's): two cards with one question, and a
// card and a `needs_you` line with the same words, are still each their own entry, marked by the id or the words.
test('On you: the card id is the card\'s only identity: equal questions are two entries, and a line with the same words is a third', () => {
  const row = { sessionId: 'a', name: 'a', url: 'u', openLines: true, progress: { needsYou: ['Ship it?'], at: 1 }, decisions: [{ id: 'd1', question: 'Ship it?', since: 5 }, { id: 'd2', question: 'Ship it?', since: 6 }] }
  const r = onYouOf([row], () => true)
  expect(r.onYou!.needs.map(n => n.decision ?? 'line')).toEqual(['line', 'd1', 'd2'])
  expect([...r.shown].sort()).toEqual(['a\nShip it?', 'a\ndecision:d1', 'a\ndecision:d2'])
})

// Guards: a card is a need of the operator; On me and On others (items held by me, or by someone else) never list it, whoever else holds items in that session.
test('a decision card is in On you only, never in On me or On others', () => {
  const overview = ovOf([{ key: 'K-1', move: 'mine to do', seen: 5, holder: 'me' as const }, { key: 'K-2', move: 'the bank replies', seen: 6, holder: { external: 'bank' } as const }])
  const rows = [{ sessionId: 'a', name: 'a', url: 'u', openLines: false, progress: { needsYou: [], at: 1, overview }, decisions: [{ id: 'd1', question: 'Ship it?', since: 2 }] }]
  expect(onYouOf(rows, () => true).onYou!.needs.map(n => n.decision ?? n.key)).toEqual(['d1'])
  const me = heldOf(rows, 'me', () => true, 1000), others = heldOf(rows, 'others', () => true, 1000)
  expect(me.held!.items.map(n => n.key)).toEqual(['K-1'])
  expect(others.held!.items.map(n => n.key)).toEqual(['K-2'])
  expect([...me.listed, ...others.listed].some(k => k.includes('d1'))).toBe(false)
})

// Guards: a card drawn twice (top block and row) or in neither, under the rules of one source per session and the own board's missing block.
test('On you: a card is listed once, in the top block or, cut, counted; on its own board it brings the block back', () => {
  const DAY = 24 * 3_600_000
  const row = (decisions: { id: string; question: string; since: number }[], extra = {}) => ({ sessionId: 'a', name: 'a', url: 'u', openLines: false, decisions, ...extra })
  const fresh = { id: 'd1', question: 'Ship it?', since: 2 * DAY }, stale = { id: 'd2', question: 'Old one?', since: 0 }
  const all = onYouAt([row([fresh, stale])], () => true, 2 * DAY + 1000)
  // Oldest first, none folded for its age: a card two days old is listed with its mark, the fresh one without.
  expect(all.onYou!.needs.map(n => [n.decision, n.wait])).toEqual([['d2', '⚠ 2d'], ['d1', undefined]])
  expect([...all.shown].sort()).toEqual([needMark('a', { decision: 'd1', text: 'Ship it?' }), needMark('a', { decision: 'd2', text: 'Old one?' })].sort())
  const cut = onYouAt([row([fresh])], () => false, 2 * DAY + 1000)
  expect([cut.onYou!.more, cut.shown.size]).toEqual([1, 0])
  const overview = ovOf([{ key: 'K-1', move: 'x', seen: 5, holder: 'you' as const }])
  const own = onYouAt([row([], { progress: { needsYou: [], at: 1, overview } })], () => true, 1000, { own: 'a' })
  expect(own.onYou).toBeNull()
  const ownWithCard = onYouAt([row([{ ...fresh, since: 10 }], { progress: { needsYou: [], at: 1, overview } })], () => true, 1000, { own: 'a' })
  expect(ownWithCard.onYou!.needs.map(n => [n.session, n.key ?? n.decision])).toEqual([[undefined, 'K-1'], [undefined, 'd1']])
  // The block lists the needs of every session, oldest first, a card beside that session's lines.
  const mixed = onYouAt([row([{ ...fresh, since: 30 }], { openLines: true, progress: { needsYou: ['Review it'], at: 10 } }), { ...row([{ id: 'd9', question: 'Other?', since: 20 }]), sessionId: 'b', name: 'b' }], () => true, 1000)
  expect(mixed.onYou!.needs.map(n => [n.session?.name, n.decision ?? n.text])).toEqual([['a', 'Review it'], ['b', 'd9'], ['a', 'd1']])
  // A card and a line with the same words are two needs: the card listed does not mark the line as listed.
  const twin = onYouAt([row([{ ...fresh, since: 10 }], { openLines: true, progress: { needsYou: ['Ship it?'], at: 20 } })], (needs) => needs.length <= 1, 1000)
  expect(twin.onYou!.needs.map(n => n.decision ?? 'line')).toEqual(['d1'])
  expect(twin.shown.has(needMark('a', { text: 'Ship it?' }))).toBe(false)
})

test('On you: decision cards past the lines that fit are counted, not listed', () => {
  const decisions = Array.from({ length: 12 }, (_, i) => ({ id: `d${i}`, question: `Q${i}?`, since: i }))
  const { onYou } = onYouOf([{ sessionId: 'a', name: 'a', url: 'u', openLines: false, decisions }], () => true)
  expect(onYou.needs.map(n => n.text)).toEqual(decisions.slice(0, 10).map(d => d.question))
  expect(onYou.more).toBe(2)
})

// Guards: a persisted holderless item with no builder (e.g. from a newer build after a revert) crashing itemsFollowing.
test('itemsFollowing skips an item that has neither holder nor builder', () => {
  const bare = { key: 'K-1', move: 'queued', seen: 5 }
  expect(itemsFollowing([bare], { sessionId: 'a', name: 'a' })).toEqual([{ item: bare as any }])
})
