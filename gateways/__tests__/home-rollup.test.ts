// A session that sends an overview rolls the sessions under it up into its items (app/dashboard.ts foldRows, shared/home-board.ts
// boardOverview): they are chips on the items that name them and one line for the rest, never rows of their own, and nothing they ask is lost.
import { describe, expect, test } from 'bun:test'
import type { APIEmbed } from 'discord.js'
import { discordHomePages, onYouFits as discordFits } from '../discord-home.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { boardOverview, LONG_IDLE_MS, looseCi, pinned } from '../../shared/home-board.js'
import { NOW, pmRows, pr, row, thread } from './fixtures/rollup-board.js'

type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
const board = (rows: Row[], scoped = true, fits = discordFits) => dashboardTest!.buildBoard(rows, 0, [], { at: NOW, scope: scoped ? { own: 'pm' } : undefined, title: "pm's board", fits })
const text = (pages: APIEmbed[][]) => pages.flat().map(e => `${e.title ?? ''}\n${e.description ?? ''}`).join('\n\n')
const discord = (rows: Row[], scoped = true) => text(discordHomePages(board(rows, scoped)))
const lines = (t: string) => t.split('\n')
/** The board is one card; the top On you is its `## 🫵` module. */
const topModule = (pages: APIEmbed[][]): string => pages.flat().map(e => e.description ?? '').join('\n\n').split(/\n\n(?=## )/).find(m => m.startsWith('## 🫵'))!.split('\n').slice(1).join('\n')
const without = (rows: Row[], name: string) => rows.filter(r => r.name !== name)
const edit = (rows: Row[], name: string, over: Partial<Row>) => rows.map(r => r.name === name ? { ...r, ...over } : r)
const frogThread = thread('frog-thread')

const caseLines = (t: string): number => lines(t).filter(l => /^- \[CASE-\d+\]\(<https:\/\/linear\.app\/x\/issue\/CASE-\d+>\) /.test(l)).length

describe('the sessions under an overview-sending one are rolled into its items', () => {
  test('their rows are gone: each is a chip on the item that names it, or in the line of the builders no item names', () => {
    const b = board(pmRows())
    expect(b.sessions.map(s => s.name)).toEqual(['pm'])
    const t = discord(pmRows())
    for (const kid of ['crab', 'frog']) expect(t).not.toContain(`**[${kid}]`)   // no row header for a kid
    expect(t).toContain(`- [CASE-12](<https://linear.app/x/issue/CASE-12>) **Wire cancellation** · confirm the wire is stopped · 🦀 [crab](<${thread('crab-thread')}>) · [PR #10229](<${pr(10229)}>) ✗`)
    expect(t).toContain(`+2 other builders: 🦑 [squid](<${thread('squid-thread')}>) ❗ · 🦉 [owl](<${thread('owl-thread')}>)`)
  })

  test('the name follows the key; a builder\'s thread is its chip, not also a link; a PR carries its CI mark', () => {
    const t = discord(pmRows())
    expect(t).toContain(`- [CASE-11](<https://linear.app/x/issue/CASE-11>) **Refund approval** · approve the refund · 🐸 [frog](<${frogThread}>) ❗ · [PR #1949](<${pr(1949)}>) ✓`)
    expect(lines(t).find(l => l.includes('CASE-11'))!.match(/\[thread\]/g)).toBeNull()
    // The PR CI of a builder's own watch folds on too.
    expect(t).toContain(`[PR #2041](<${pr(2041)}>) ✓`)
  })

  // Guards: the loose CI line repeating what the items now carry, or dropping a PR no item holds.
  test('the loose CI line drops the PRs an item holds and keeps the rest; with all held it is gone', () => {
    const t = discord(pmRows())
    expect(lines(t).filter(l => l.startsWith('Other PRs: '))).toEqual([`Other PRs: ⏳ [#77](https://github.com/o/r/pull/77)`])
    const held = edit(pmRows(), 'pm', { watches: pmRows()[0]!.watches.filter(w => w.prNumber !== 77) })
    expect(lines(discord(held)).some(l => l.startsWith('Other PRs'))).toBe(false)
  })

  // Guards: a session's need vanishing with its row.
  test('a folded session\'s need is drawn under the item that names it, once; an unnamed one\'s in the other-builders line', () => {
    const t = discord(pmRows())
    expect(t.match(/↳ frog: pick the vendor tier/g)).toHaveLength(1)   // two items name frog: the line is under the first
    expect(lines(t).filter(l => l.includes('frog](') && l.includes('❗'))).toHaveLength(2)   // both its chips are marked
    expect(t).toContain('↳ squid: approve the schema change')
  })

  test('on the all-sessions board the need reaches the top On you under the session\'s name and is not drawn again in the root\'s section', () => {
    const pages = discordHomePages(board(pmRows(), false))
    const top = topModule(pages)
    expect(top).toContain(`- pick the vendor tier · [frog](<${frogThread}>)`)
    expect(top).toContain('approve the schema change')
    expect(text(pages).match(/pick the vendor tier/g)).toHaveLength(1)
    expect(text(pages).match(/approve the schema change/g)).toHaveLength(1)
    // Its chip still says it holds one.
    expect(top).toContain('🐸')
    // A builder an item names only in a group the list does not draw, or in the top block, is not "another builder".
    expect(text(pages)).toContain('+2 other builders: 🦑')
    expect(lines(text(pages)).find(l => l.includes('other builders'))).not.toContain('crab')
  })

  // Guards: a need drawn twice, in the top block and again on a chip in the row.
  test('an item left in the row that names the asking builder marks the chip but does not repeat the line the top block lists', () => {
    const rows = pmRows()
    const pm = rows[0]!
    const items = pm.progress!.overview!.items.map(i => i.key === 'CASE-16' ? { ...i, builder: 'frog' } : i)
    const t = text(discordHomePages(board(edit(rows, 'pm', { progress: { ...pm.progress!, overview: { ...pm.progress!.overview!, items } } }), false)))
    expect(t.match(/pick the vendor tier/g)).toHaveLength(1)
    expect(lines(t).find(l => l.includes('CASE-16'))).toContain('🐸 [frog]')
  })

  test('the status of a folded session still ranks its root and counts in the top On you', () => {
    const quiet = [row('idle-lead', '🧭', { status: 'idle', progress: { inFlight: '', next: '', needsYou: [], at: NOW, overview: { at: NOW, items: [{ key: 'K-1', move: 'm', holder: 'me', seen: NOW, builder: 'asker' }] } as never } }),
      row('asker', '🦊', { parentId: 'idle-lead', status: 'needs_you', progress: { inFlight: '', next: '', needsYou: ['which one?'], at: NOW } }),
      row('busy', '🦫', { status: 'working' })]
    expect(dashboardTest!.buildBoard(quiet, 0, [], { at: NOW, fits: discordFits }).sessions.map(s => s.name)).toEqual(['idle-lead', 'busy'])
    expect(dashboardTest!.buildBoard(quiet, 0, [], { at: NOW, fits: discordFits }).onYou!.needs.map(n => n.text)).toEqual(['which one?'])
  })

  test('a session in trouble is folded too, its status on its chip; one that sends an overview itself, or idle past a day with no item naming it, keeps its row', () => {
    const rows = [...without(pmRows(), 'owl'),
      row('stuck', '🐙', { parentId: 'pm', status: 'login_required', progress: undefined }),
      row('sub', '🧑‍✈️', { parentId: 'pm', progress: { inFlight: '', next: '', needsYou: [], at: NOW, overview: { at: NOW, items: [{ key: 'S-1', move: 'm', holder: 'you', seen: NOW, builder: 'grandchild' }] } as never } }),
      row('grandchild', '🐝', { parentId: 'sub' }),
      row('stale', '🐌', { parentId: 'pm', status: 'idle', lastActive: NOW - 2 * LONG_IDLE_MS }),
      row('stale-named', '🦥', { parentId: 'pm', status: 'idle', lastActive: NOW - 2 * LONG_IDLE_MS })]
    const named = edit(rows, 'pm', { progress: { ...rows[0]!.progress!, overview: { ...rows[0]!.progress!.overview!, items: [...rows[0]!.progress!.overview!.items, { key: 'Z-1', move: 'm', holder: 'me' as const, seen: NOW, builder: 'stale-named' }] } } })
    const b = board(named)
    expect(b.sessions.map(s => s.name)).toEqual(['pm', 'sub'])
    expect(b.longIdle.map(s => s.name)).toEqual(['stale'])
    const t = text(discordHomePages(b))
    expect(t).toContain('🐙 [stuck](<' + thread('stuck-thread') + '>) (Login needed)')   // in the line of builders no item names
    expect(t).toContain('🦥 [stale-named]')   // named by an item: its chip
    expect(t).toContain('🐝 [grandchild]')   // folded into its own parent's overview, not the board's root
    expect(t).not.toContain('**[grandchild]')
    expect(t).not.toContain('**[stuck]')
  })

  // Guards: the headline counts items, never a builder's chip: a folded session that asks is on its item and its chip, and in the top On you, not a count of its own.
  test('the headline counts the items held by you, not a folded session that asks the operator', () => {
    // The row no longer says a count over its items (the groups say it once); the 9 items are the lines, frog and squid being chips.
    expect(caseLines(discord(pmRows()))).toBe(9)
    expect(caseLines(discord(without(without(pmRows(), 'frog'), 'squid')))).toBe(9)
  })

  test('a root that states no overview folds the sessions under it into its derived one; a root idle over a day takes none in', () => {
    const plain = pmRows().map(r => r.name === 'pm' ? { ...r, progress: { ...r.progress!, overview: undefined } } : r)
    expect(board(plain).sessions.map(s => s.name).sort()).toEqual(['pm'])
    expect(discord(plain)).toContain('other builders:')   // no item names them, so the line of other builders does
    const old = edit(pmRows(), 'pm', { status: 'idle', lastActive: NOW - 2 * LONG_IDLE_MS })
    expect(board(old, false).sessions.map(s => s.name).sort()).toEqual(['crab', 'frog', 'owl', 'squid'])
  })

  // Guards: a session folded into one that is itself folded was drawn in no row (the middle's row is gone, the root never saw it).
  describe('a chain of rows that state no overview: every session ends in the row that is drawn', () => {
    const plainProgress = { inFlight: 'sorting', next: '', needsYou: [] as string[], at: NOW }
    const chain = (grand: Partial<Row>) => [
      row('pm', '🐙', { progress: plainProgress }),
      row('mid', '🦊', { parentId: 'pm', progress: plainProgress }),
      row('grand', '🐝', { parentId: 'mid', ...grand })]
    test('a grandchild in trouble is on the root\'s row, and the middle has no row', () => {
      const rows = chain({ status: 'login_required', progress: undefined })
      expect(board(rows).sessions.map(s => s.name)).toEqual(['pm'])
      expect(discord(rows)).toContain('🐝 [grand]')
    })
    test('a grandchild\'s ask three days old is drawn, not only counted', () => {
      const rows = chain({ status: 'needs_you', lastActive: NOW - 3 * LONG_IDLE_MS, progress: { inFlight: '', next: '', needsYou: ['sign the release'], at: NOW - 3 * LONG_IDLE_MS } })
      expect(discord(rows, false)).toContain('sign the release')
    })
    test('a middle session idle over a day that no item names is on the idle line, and its child is on the root\'s row', () => {
      const rows = edit(chain({ status: 'login_required', progress: undefined }), 'mid', { status: 'idle', lastActive: NOW - 2 * LONG_IDLE_MS })
      const b = board(rows)
      expect(b.sessions.map(s => s.name)).toEqual(['pm'])
      expect(b.longIdle.map(l => l.name)).toEqual(['mid'])
      expect(discord(rows)).toContain('🐝 [grand]')
    })
  })

  test('a parent cycle (each names the other as parent) does not stop the board', () => {
    const rows = [row('a', '🐙', { parentId: 'b', progress: { inFlight: 'x', next: '', needsYou: [], at: NOW } }), row('b', '🦊', { parentId: 'a', progress: { inFlight: 'y', next: '', needsYou: [], at: NOW } })]
    expect(() => board(rows, false)).not.toThrow()
  })

  test('a parent cycle is one row: the first member keeps it, the other is a chip on it and its ask is on On you', () => {
    const rows = [row('a', '🐙', { parentId: 'b', progress: { inFlight: 'x', next: '', needsYou: [], at: NOW } }),
      row('b', '🦊', { parentId: 'a', status: 'needs_you', progress: { inFlight: '', next: '', needsYou: ['pick one'], at: NOW } })]
    const b = board(rows, false)
    expect(b.sessions.map(s => s.name)).toEqual(['a'])
    const t = discord(rows, false)
    expect(t).toContain('+1 other builder: 🦊 [b]')
    expect(b.onYou!.needs.map(n => n.text)).toContain('pick one')
    expect(t).toContain('pick one')
  })

  test('a parent cycle: the member that sends an overview keeps the row, though another is read first', () => {
    const rows = [row('a', '🐙', { parentId: 'b', status: 'needs_you', progress: { inFlight: '', next: '', needsYou: ['pick one'], at: NOW } }),
      row('b', '🦊', { parentId: 'a', progress: { inFlight: 'y', next: '', needsYou: [], at: NOW, overview: { at: NOW, items: [{ key: 'B-1', move: 'm', holder: 'me', seen: NOW }] } as never } })]
    expect(board(rows, false).sessions.map(s => s.name)).toEqual(['b'])
    const t = discord(rows, false)
    expect(t).toContain('🐙 [a]')
    expect(t).toContain('pick one')
  })

  test('a parent cycle with no sender: a member with no progress is not a row to fold into, so the one that has progress keeps it', () => {
    const rows = [row('a', '🐙', { parentId: 'b', status: 'needs_you', progress: undefined }),
      row('b', '🦊', { parentId: 'a', progress: { inFlight: 'y', next: '', needsYou: [], at: NOW } })]
    expect(board(rows, false).sessions.map(s => s.name)).toEqual(['b'])
    expect(discord(rows, false)).toContain('🐙 [a]')
  })

  test('a row that draws its asks as plain items has its CI line unlabelled (Discord, all sessions)', () => {
    const asks = Array.from({ length: 14 }, (_, i) => `ask ${i}`)
    const busy = row('solo', '🐙', { status: 'needs_you', progress: { inFlight: 'sorting', next: '', needsYou: asks, at: NOW } as never, openLines: true, watches: [{ prUrl: pr(5), prNumber: 5, lastCheckStatus: 'success' }] as never })
    const t = discord([busy], false)
    expect(t).toContain('- ask 13')   // drawn in the row itself
    expect(t).toContain(`✓ [#5](${pr(5)})`)
    expect(t).not.toContain('Other PRs')
  })

  test('the CI line of a row whose items hold no PR is not labelled "Other PRs"; one beside an item that holds a PR is', () => {
    const plain = row('solo', '🐙', { progress: { inFlight: 'sorting', next: '', needsYou: [], at: NOW } as never, watches: [{ prUrl: pr(5), prNumber: 5, lastCheckStatus: 'success' }] as never })
    expect(discord([plain], false)).not.toContain('Other PRs')
    expect(discord([plain], false)).toContain(`[#5](${pr(5)})`)
    expect(discord(pmRows())).toContain('Other PRs')
  })

  test('a builder no live session answers to is its name as plain text; a name that matches none is not a chip', () => {
    const ghost = edit(pmRows(), 'pm', { progress: { ...pmRows()[0]!.progress!, overview: { at: NOW, items: [{ key: 'G-1', move: 'm', holder: 'me', seen: NOW, builder: 'gone' }] } as never } })
    const t = discord(ghost)
    expect(t).toContain('- **G-1** · m · gone')
    expect(t).toContain('+4 other builders:')   // every live session is in the line
  })

  // Guards: a folded session's need cut away with the item that drew it, no row left to say it.
  test('an item that draws a folded session\'s need is not cut, however long the overview', () => {
    const rows = pmRows()
    const pm = rows[0]!
    const filler = Array.from({ length: 14 }, (_, i) => ({ key: `F-${i}`, move: `a long move ${'word '.repeat(30).trim()}`, holder: 'me' as const, seen: NOW }))
    const items = [...pm.progress!.overview!.items.filter(i => i.key !== 'CASE-14'), ...filler, { key: 'LAST-1', move: 'm', holder: { external: 'ops' }, seen: NOW, builder: 'squid' }]
    const t = discord(edit(rows, 'pm', { progress: { ...pm.progress!, overview: { ...pm.progress!.overview!, items: items as never } } }))
    expect(t).toContain('more_')   // something was cut
    expect(t).toContain('↳ squid: approve the schema change')
  })

  // Guards: a builder's failing PR, with no row now and no item holding it, shown nowhere.
  test('a folded session\'s watched PR that no item holds stays in the CI line', () => {
    const rows = edit(pmRows(), 'owl', { watches: [{ prUrl: pr(555), prNumber: 555, lastCheckStatus: 'failure' }] as never })
    expect(discord(rows)).toContain(`✗ [#555](${pr(555)})`)
  })

  // Guards: one PR watched by two sessions that type its repo in different cases, listed twice, or without its CI mark on the item that links it.
  test('a PR watched under another case is one in the CI line, and marks the item that links it', () => {
    const cased = (url: string) => url.replace(/^https:\/\/github\.com\/([^/]+\/[^/]+)/, (_, repo) => `http://github.com/${repo.toUpperCase()}`)
    const watched = (name: string, url: string, n: number) => (rows: Row[]) => edit(rows, name, { watches: [{ prUrl: url, prNumber: n, lastCheckStatus: 'failure' }] as never })
    expect(discord(watched('squid', cased(pr(555)), 555)(watched('owl', pr(555), 555)(pmRows()))).match(/#555\]/g)).toHaveLength(1)
    expect(discord(pmRows().map(r => ({ ...r, watches: r.watches.map(w => ({ ...w, prUrl: cased(w.prUrl) })) })))).toContain(`[PR #1949](<${pr(1949)}>) ✓`)
  })

  // Guards: a close-only watch, which never learns the checks, hiding what another watch of the PR knows, in the CI line or on its item.
  test('a PR watched twice shows the checks one of its watches knows, whichever comes first', () => {
    const cased = (n: number) => pr(n).replace(/github\.com\/[^/]+\/[^/]+/, m => `github.com${m.slice(10).toUpperCase()}`) + '/files'
    const watch = (url: string, n: number, lastCheckStatus: string) => ({ prUrl: url, prNumber: n, lastCheckStatus })
    for (const knownFirst of [true, false]) {
      const known = [watch(cased(555), 555, 'failure'), watch(cased(1949), 1949, 'success')], blind = [watch(pr(555), 555, 'unknown'), watch(pr(1949), 1949, 'unknown')]
      const rows = edit(edit(pmRows().map(r => ({ ...r, watches: [] })), 'pm', { watches: (knownFirst ? known : blind) as never }), 'owl', { watches: (knownFirst ? blind : known) as never })
      expect(board(rows).sessions.find(s => s.name === 'pm')!.progress!.ci.map(c => [c.number, c.check])).toEqual([[555, 'failure'], [1949, 'success']])
      expect(discord(rows)).toContain(`[PR #1949](<${pr(1949)}>) ✓`)
      expect(discord(rows).match(/#1949\]/g)).toHaveLength(1)
    }
  })

  // Guards: a watch on a PR's /files marking no item that links the PR and listing it again, or marking a link to a comment in it.
  test('a watch on a PR\'s /files marks the item that links the PR, and no comment in it', () => {
    const rows = (link: string) => edit(pmRows().map(r => ({ ...r, watches: [] })), 'pm', { watches: [{ prUrl: `${pr(1949)}/files`, prNumber: 1949, lastCheckStatus: 'success' }] as never, progress: { ...pmRows()[0]!.progress!, overview: { items: [{ key: 'K', move: 'm', holder: 'me', seen: NOW, links: [link] }] } } as never })
    const drawn = (link: string) => { const p = board(rows(link)).sessions.find(s => s.name === 'pm')!.progress!; return [p.overview!.groups.flatMap(g => g.items.flatMap(i => i.links?.map(l => !!l.mark) ?? [])), looseCi(p.ci, p.overview!.groups).length] }
    for (const page of [pr(1949), `${pr(1949)}/files`, `${pr(1949)}/files?w=1`]) expect(drawn(page)).toEqual([[true], 0])
    for (const inside of ['#issuecomment-1', '?w=1#issuecomment-1']) expect(drawn(pr(1949) + inside)).toEqual([[false], 1])
  })

  test('a named builder in trouble is a chip that says so', () => {
    const rows = edit(pmRows(), 'crab', { status: 'login_required' })
    expect(discord(rows)).toContain(`🦀 [crab](<${thread('crab-thread')}>) (Login needed)`)
    expect(board(rows).sessions.map(s => s.name)).toEqual(['pm'])
  })

  // Guards: a session in trouble whose only chip is on an item the all-sessions board draws above, so nowhere in the row.
  test('a named builder in trouble whose item is listed above is in the line of other builders', () => {
    const rows = edit(pmRows(), 'crab', { status: 'login_required' })
    const pm = rows[0]!
    const items = pm.progress!.overview!.items.map(i => i.key === 'CASE-19' ? { ...i, builder: undefined } : i)   // crab's other item names it no more
    const t = text(discordHomePages(board(edit(rows, 'pm', { progress: { ...pm.progress!, overview: { ...pm.progress!.overview!, items } } }), false)))
    expect(lines(t).find(l => l.includes('other builder'))).toContain('crab](<' + thread('crab-thread') + '>) (Login needed)')
  })

  test('the other builders are most recently active first', () => {
    const rows = edit(edit(pmRows(), 'owl', { lastActive: NOW - 60_000 }), 'squid', { lastActive: NOW - 3 * 3_600_000 })
    expect(discord(rows)).toMatch(/other builders: 🦉 .* · 🦑/)
  })

  test('in the line of other builders those in trouble come first', () => {
    const rows = [...edit(pmRows(), 'owl', { lastActive: NOW - 60_000 }), row('octo', '🐙', { parentId: 'pm', status: 'login_required', lastActive: NOW - 5 * 3_600_000, progress: undefined })]
    expect(discord(rows)).toMatch(/other builders: 🐙 .*\(Login needed\).* · 🦉/)
  })

  test('one other builder is not "builders"', () => {
    const rows = without(pmRows(), 'owl')
    expect(discord(rows)).toContain('+1 other builder: 🦑')
  })

  test('a link spelled differently from the item\'s own url is the same link, drawn once', () => {
    const o = boardOverview({ items: [{ key: 'K', url: 'https://x.test', move: 'm', holder: 'me', seen: 0, links: ['https://x.test/', 'https://y.test/p'] }] }, true, false, NOW)
    expect(o.groups[1]!.items[0]!.links!.map(l => l.url)).toEqual(['https://y.test/p'])
  })

  // Guards (never hidden): the overview dropped whole when what the folded sessions said could not fit beside it, a board with nothing on it.
  describe('what a folded session says is never dropped, only cut at a word', () => {
    const need = (i: number, n: number) => `question ${i}-${n} ${'because of the long reason '.repeat(8)}`.slice(0, 200)
    const crowded = () => {
      const kids = ['ant', 'bee', 'cat', 'dog'].map((n, i) => row(n, '🐾', { parentId: 'pm', status: 'needs_you', progress: { inFlight: '', next: '', needsYou: [1, 2, 3, 4, 5].map(k => need(i, k)), at: NOW } }))
      const items = [...kids.map((k, i) => ({ key: `K-${i}`, move: `move ${'word '.repeat(30).trim()}`, holder: 'me' as const, seen: NOW, builder: k.name })), { key: 'L-1', move: 'm', holder: 'me' as const, seen: NOW, builder: 'owl' }]
      const pm = row('pm', '🧭', { progress: { inFlight: '', next: '', needsYou: [], at: NOW, overview: { at: NOW, items } as never } })
      return [pm, ...kids, row('owl', '🦉', { parentId: 'pm', status: 'login_required', progress: undefined })]
    }
    test('Discord: the row stays within the embed, every session is there, the one in trouble says so, and each need is there cut at a word', () => {
      const pages = discordHomePages(board(crowded()))
      const t = text(pages)
      for (const e of pages.flat()) expect((e.description ?? '').length).toBeLessThanOrEqual(4096)
      expect(t).toContain('(Login needed)')
      for (const n of ['ant', 'bee', 'cat', 'dog']) for (const k of [1, 5]) expect(t).toContain(`↳ ${n}: question ${['ant', 'bee', 'cat', 'dog'].indexOf(n)}-${k}`)
      expect(t).toMatch(/↳ ant: question 0-1 .*…/)
    })
  })

  // Guards: the silent builder is a line in the top On you, though the headline counts items only.
  for (const [what, progress] of [['no progress', undefined], ['an empty progress', { inFlight: '', next: '', needsYou: [] as string[], at: NOW }]] as [string, Row['progress']][]) {
    test(`on the all-sessions board a builder that Needs you with no line (${what}) is in the top On you, and the headline counts items only`, () => {
      const rows = [...pmRows(), row('octo', '🐙', { parentId: 'pm', status: 'needs_you', progress })]
      const pages = discordHomePages(board(rows, false))
      const top = topModule(pages)
      expect(top).toMatch(/- `⚠ Needs you` · needs you · \[octo\]\(</)
      expect(caseLines(text(pages))).toBe(9)   // the items, octo being no item
    })
  }

  // Guards (never hidden): a child in trouble named only by an item the cut takes, drawn nowhere.
  test('a child in trouble named only on the last of many items is still drawn', () => {
    const filler = Array.from({ length: 24 }, (_, i) => ({ key: `F-${i}`, move: `a long move ${'word '.repeat(30).trim()}`, holder: 'me' as const, seen: NOW }))
    const last = { key: 'LAST', move: 'm', holder: 'me' as const, seen: NOW, builder: 'owl' }
    const rows = [row('pm', '🧭', { progress: { inFlight: '', next: '', needsYou: [], at: NOW, overview: { at: NOW, items: [...filler, last] } as never } }), row('owl', '🦉', { parentId: 'pm', status: 'login_required', progress: undefined })]
    const t = discord(rows)
    expect(t).toContain('more_')   // the filler was cut
    expect(t).toContain('LAST')   // its item is not cut: the chip stays on the item it works
    expect(t).toContain('🦉 [owl](<' + thread('owl-thread') + '>) (Login needed)')
  })

  // A chip cut with its item is in the line of the other builders, not only in "+N more".
  test('a child whose item was cut is in the line of other builders', () => {
    const filler = Array.from({ length: 24 }, (_, i) => ({ key: `F-${i}`, move: `a long move ${'word '.repeat(30).trim()}`, holder: 'me' as const, seen: NOW }))
    const rows = [row('pm', '🧭', { progress: { inFlight: '', next: '', needsYou: [], at: NOW, overview: { at: NOW, items: [...filler, { key: 'LAST', move: 'm', holder: 'me' as const, seen: NOW, builder: 'owl' }] } as never } }), row('owl', '🦉', { parentId: 'pm' })]
    const t = discord(rows)
    expect(t).toContain('more_')
    expect(lines(t).find(l => l.includes('other builder'))).toContain('🦉 [owl]')
  })

  // Guards (never hidden): a child that Needs you by status alone (no open line) has a silent chip, and is in the headline only through the item that names it.
  test('a child that Needs you with no open line says so on its chip, and is not a count of its own', () => {
    const rows = edit(pmRows(), 'frog', { progress: { inFlight: '', next: '', needsYou: [], at: NOW } })
    const t = discord(rows)
    expect(caseLines(t)).toBe(9)   // the 9 items, and no line of a count over them
    expect(t).toContain(`🐸 [frog](<${frogThread}>) (Needs you) ❗`)
    expect(t).not.toContain('↳ frog')
  })

  // Guards: a row drawing more than the page allows, or counting what is not drawn.
  test('the title counts the rows drawn, and the page stays within Discord\'s limits with every need drawn', () => {
    const pages = discordHomePages(board(pmRows(), false))
    for (const page of pages) for (const e of page) expect((e.description ?? '').length).toBeLessThanOrEqual(4096)
    expect(text(pages)).toContain("pm's board (1)")
  })
})

// Guards: a folded session's decision card drawn twice (the top On you and its chip), or lost when the session's row is gone.
describe('a folded session\'s decision card is one of its needs', () => {
  const card = (id: string, question: string) => ({ id, question, since: NOW - 3_600_000 })
  const withCards = edit(edit(pmRows(), 'crab', { decisions: [card('d1', 'Ship the crab fix?')], status: 'needs_you' }), 'owl', { decisions: [card('d2', 'Retire the owl job?')], status: 'needs_you' })
  const count = (t: string, s: string) => t.split(s).length - 1

  test('on the board of its parent, with no top block, it is under its chip or in the other builders\' line, marked ❗ and pinned', () => {
    const b = board(withCards)
    expect(b.onYou).toBeNull()
    const crab = b.sessions[0]!.progress!.overview!.groups.flatMap(g => g.items).find(i => i.chip?.name === 'crab')!
    expect(crab.chip).toMatchObject({ needs: true, lines: ['Ship the crab fix?'] })
    expect(pinned(crab)).toBe(true)
    expect(b.sessions[0]!.progress!.overview!.others!.find(c => c.name === 'owl')).toMatchObject({ needs: true, lines: ['Retire the owl job?'] })
    const t = discord(withCards)
    expect([count(t, 'Ship the crab fix?'), count(t, 'Retire the owl job?')]).toEqual([1, 1])
  })

  test('on the all-sessions board the top On you lists it, or counts it past the lines kept, and its chip does not say it again', () => {
    const b = board(withCards, false)
    // The block keeps its ten oldest needs: crab's card is among them, owl's newest-of-all is counted past them and drawn in its session's row instead.
    expect(b.onYou!.needs.filter(n => n.decision).map(n => [n.session?.name, n.text])).toEqual([['crab', 'Ship the crab fix?']])
    expect(b.onYou!.more).toBe(1)
    // Its item is listed above, in On others, and carries the chip there: the chip names the session and says it needs you, and has no line.
    const crab = b.onOthers!.items.find(i => i.chip?.name === 'crab')!
    expect(crab.chip).toMatchObject({ needs: true })
    expect(crab.chip!.lines).toBeUndefined()
    const t = discord(withCards, false)
    expect([count(t, 'Ship the crab fix?'), count(t, 'Retire the owl job?')]).toEqual([1, 1])
  })
})
