// The tree module of the Home design language (docs/home-board-language.md): every live session is one row, nested under the session that
// spawned it; a builder an item names is a link, not a chip; the Slack tab stays inside Slack's block cap by folding the deepest rows into a count.
import { describe, expect, test } from 'bun:test'
import { discordHomePages, onYouFits as discordFits } from '../discord-home.js'
import { slackHomeBlocks, onYouFits as slackFits } from '../slack-home.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { boardOverview, LONG_IDLE_MS, type BoardSession } from '../../shared/home-board.js'
import { COMMAND_LAYOUT, STATE_LAYOUT, type HomeLayout } from '../../shared/home-layout.js'
import { foldDeepest, nest } from '../../shared/home-tree.js'
import { __test as classicTest } from '../../app/home-classic.js'
import { NOW, pmRows, row, thread } from './fixtures/rollup-board.js'

type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
const tab = (rows: Row[], layout: HomeLayout = STATE_LAYOUT) => dashboardTest!.buildBoard(rows, 0, [], { at: NOW, fits: slackFits, layout, nests: true })
/** The holder groups alone: no tree, so no row holds what a session says. */
const HOLDERS: HomeLayout = { modules: ['on_you', 'on_me', 'on_others'] }
const command = (rows: Row[], layout: HomeLayout = COMMAND_LAYOUT) => dashboardTest!.buildBoard(rows, 0, [], { at: NOW, fits: discordFits, layout })
const slackText = (b: ReturnType<typeof tab>) => slackHomeBlocks(b).flatMap(x => x.type === 'context' ? x.elements.map(e => e.text) : x.type === 'section' ? [x.text.text] : []).join('\n')
const discordText = (b: ReturnType<typeof tab>) => discordHomePages(b).flat().map(e => `${e.title ?? ''}\n${e.description ?? ''}`).join('\n')
const rowsOf = (ss: readonly BoardSession[]): BoardSession[] => ss.flatMap(s => [s, ...rowsOf(s.children ?? [])])
/** How many rows of `name` the text draws (a row names its session in bold, then a dash; a nested one may name its parent first). */
const drawn = (text: string, name: string) => text.match(new RegExp(`\\|${name}>\\*( ←[^—\\n]*)? — `, 'g'))?.length ?? 0
/** What the page says of sessions it does not draw as a row: the count of those folded, and the sessions named on a names line (its links, and the number left over). */
const aside = (blocks: ReturnType<typeof slackHomeBlocks>) => {
  let folded = 0
  let named = 0
  for (const b of blocks) {
    if (b.type !== 'context') continue
    const texts = b.elements.map(e => e.text)
    folded += Number(/\+(\d+) working or idle sessions? folded to fit/.exec(texts[0]!)?.[1] ?? 0)
    if (/block limit:_/.test(texts[0]!)) named += texts.reduce((n, t) => n + (t.match(/<https?:/g) ?? []).length, 0) + Number(/\+(\d+) more$/.exec(texts.at(-1)!)?.[1] ?? 0)
  }
  return { folded, named }
}
const kid = (name: string, parentId: string, over: Partial<Row> = {}) => row(name, '🐾', { parentId, progress: { inFlight: 'building', next: 'testing', needsYou: [], at: NOW - 3_600_000 }, ...over })

describe('the tree: a child is nested under its parent, once', () => {
  test('every session of a parent with children is one row, the children nested under it, and no builder is a chip', () => {
    const b = tab(pmRows())
    expect(b.sessions.map(s => s.name)).toEqual(['pm'])
    expect(rowsOf(b.sessions).map(s => s.name).sort()).toEqual(['crab', 'frog', 'owl', 'pm', 'squid'])
    const t = slackText(b)
    for (const n of ['pm', 'frog', 'crab', 'squid', 'owl']) expect(drawn(t, n), n).toBe(1)
    expect(t.match(/↳/g)).toHaveLength(4)
    expect(t).not.toContain('other builders')
    expect(t).not.toContain('❗')
  })

  test('an item that names a builder links it by name, never as a chip, in On you and in a row alike; the rolled-in Discord board keeps its chip', () => {
    const t = slackText(tab(pmRows()))
    const line = (key: string) => t.split('\n').filter(l => l.includes(key))
    // CASE-11 is on you (the top block); CASE-19 is held by someone else, so it is drawn in pm's row.
    expect(line('CASE-11')).toHaveLength(1)
    expect(line('CASE-11')[0]).toContain(`<${thread('frog-thread')}|frog>`)
    expect(line('CASE-19')[0]).toContain(`<${thread('crab-thread')}|crab>`)
    for (const l of [...line('CASE-11'), ...line('CASE-19')]) expect(l).not.toMatch(/[🐸🦀]|❗|\(Needs/)
    expect(discordText(command(pmRows())).split('\n').find(l => l.includes('CASE-11'))).toContain('🐸')
  })

  test('a guest reviewer in its host\'s thread is drawn under the host; with the host off the board it is a root', () => {
    const rows = [...pmRows(), row('rev', '🔎', { sessionType: 'thread_guest', hostId: 'pm' })]
    expect(rowsOf(tab(rows).sessions.find(s => s.name === 'pm')!.children!).map(s => s.name)).toContain('rev')
    expect(tab([row('rev', '🔎', { sessionType: 'thread_guest', hostId: 'gone' })]).sessions.map(s => s.name)).toEqual(['rev'])
  })

  test('a grandchild is nested two deep, once, under its own parent', () => {
    const rows = [...pmRows(), kid('mite', 'frog')]
    const b = tab(rows)
    expect(b.sessions[0]!.children!.find(c => c.name === 'frog')!.children!.map(c => c.name)).toEqual(['mite'])
    const t = slackText(b)
    expect(drawn(t, 'mite')).toBe(1)
    expect(t).toContain('\u2003\u2003↳ ')
  })

  test('a need is drawn once: in On you, not again in its session\'s row', () => {
    const t = slackText(tab(pmRows()))
    expect(t.match(/pick the vendor tier/g)).toHaveLength(1)
    expect(t.match(/approve the schema change/g)).toHaveLength(1)
  })

  test('a parent cycle does not stop the board: each member is one row', () => {
    const rows = [kid('ping', 'pong'), kid('pong', 'ping')]
    const b = tab(rows)
    expect(rowsOf(b.sessions).map(s => s.name).sort()).toEqual(['ping', 'pong'])
    expect(b.sessions).toHaveLength(1)
  })

  test('a session whose parent is not on the board is a root', () => {
    expect(tab([kid('lost', 'gone')]).sessions.map(s => s.name)).toEqual(['lost'])
  })

  test('a session idle over a day with nothing under it is on the idle line, not a row; one in trouble is always a row', () => {
    const rows = [...pmRows(), kid('stale', 'nobody', { status: 'idle', lastActive: NOW - 2 * LONG_IDLE_MS }), kid('stuck', 'pm', { status: 'login_required', lastActive: NOW - 2 * LONG_IDLE_MS })]
    const b = tab(rows)
    expect(b.longIdle.map(s => s.name)).toEqual(['stale'])
    expect(rowsOf(b.sessions).map(s => s.name)).toContain('stuck')
    expect(rowsOf(b.sessions).map(s => s.name)).not.toContain('stale')
  })
})

describe('the layout picks the modules; some guarantees are not the layout\'s to drop', () => {
  test('the holder groups are drawn in the order the layout names them, each once', () => {
    const rows = [...pmRows(), kid('mine', 'nobody', { progress: { inFlight: '', next: '', needsYou: [], at: NOW, overview: { items: [{ key: 'CASE-30', move: 'ship it', holder: 'me', seen: NOW }] } } as never })]
    const t = discordText(command(rows, HOLDERS))
    const at = ['🫵', '🤖', '🤼'].map(e => t.indexOf(e))
    expect(at.every(i => i >= 0)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
  })

  test('On me and On others are gathered board-wide, as On you is: items and sessions held by each, across sessions', () => {
    const b = command(pmRows(), HOLDERS)
    expect(b.onOthers!.items.map(n => n.key)).toEqual(['CASE-18', 'CASE-19'])
  })

  test('a layout with no tree still names every session in trouble, and counts what it cuts', () => {
    const rows = [...pmRows(), kid('stuck', 'pm', { status: 'login_required' })]
    const b = command(rows, HOLDERS)
    expect(b.troubleOnly).toBe(true)
    expect(b.sessions.map(s => s.name)).toContain('stuck')
    expect(b.sessions.every(s => s.status.state !== 'working' && s.status.state !== 'idle')).toBe(true)
    expect(discordText(b)).toContain('stuck')
    expect(slackHomeBlocks(tab(rows, { modules: ['on_you'] })).some(x => x.type === 'header' && x.text.text.startsWith('⚠ In trouble'))).toBe(true)
  })

  test('tree_root draws one session\'s subtree, the others counted; a session in trouble outside it is still drawn', () => {
    const rows = [...pmRows(), kid('other-root', 'nobody'), kid('other-stuck', 'nobody2', { status: 'login_required' })]
    const b = tab(rows, { modules: ['on_you', 'tree'], treeRoot: 'pm' })
    const names = rowsOf(b.sessions).map(s => s.name)
    expect(names).toContain('pm')
    expect(names).toContain('other-stuck')
    expect(names).not.toContain('other-root')
    expect(b.outside).toEqual({ root: 'pm', count: 1 })
    expect(slackText(b)).toContain('+1 more outside pm')
  })
})

describe('the Slack tab stays inside Slack\'s block cap', () => {
  /** `roots` sessions, each with `kids` children (every fifth one idle, the rest working). */
  const forest = (roots: number, kids: number): Row[] => Array.from({ length: roots }, (_, i) => [
    kid(`r${String(i).padStart(2, '0')}`, 'nobody', { lastActive: NOW - 60_000 * i }),
    ...Array.from({ length: kids }, (_, k) => kid(`r${String(i).padStart(2, '0')}k${k}`, `r${String(i).padStart(2, '0')}`, { status: (i + k) % 5 === 0 ? 'idle' : 'working', lastActive: NOW - 60_000 * (i + k) })),
  ]).flat()
  /** Whatever the shape: under the cap, and every session is a row, on the idle line, or in a count. */
  const accounted = (rows: Row[]) => {
    const b = tab(rows)
    expect(slackHomeBlocks(b).length).toBeLessThan(100)
    const t = slackText(b)
    const folded = Number(/\+(\d+) working or idle sessions? folded to fit/.exec(t)?.[1] ?? 0)
    // Drawn rows (each names its session then a dash) + folded + unread + the idle line's = every session.
    const rowsDrawn = (t.match(/ — /g) ?? []).length
    expect(rowsDrawn + folded + b.more + b.longIdle.length).toBe(rows.length)
    return { folded, t, b }
  }
  test('40 sessions in one tree, or 40 roots: under 100 blocks, every session accounted for', () => {
    expect(accounted(forest(1, 39)).folded).toBe(0)
    accounted(forest(40, 0))
    accounted(forest(10, 3))
  })
  test('more roots than the cap has room for: the deepest working or idle rows fold, and the count is the number folded', () => {
    const { folded, t } = accounted(forest(60, 0))
    expect(folded).toBeGreaterThan(0)
  })

  test('the deepest working or idle rows fold first; a row in trouble or on the operator never folds', () => {
    const rows = [...forest(60, 0), kid('stuck-deep', 'r05', { status: 'login_required' }), kid('asks-deep', 'r05', { status: 'needs_you', progress: { inFlight: '', next: '', needsYou: ['which one?'], at: NOW - 1000 } })]
    const t = slackText(tab(rows))
    expect(drawn(t, 'stuck-deep')).toBe(1)
    expect(drawn(t, 'asks-deep')).toBe(1)
  })

  test('even 120 sessions all in trouble stay under the cap, and the roots left out are counted', () => {
    const rows = Array.from({ length: 120 }, (_, i) => row(`t${String(i).padStart(3, '0')}`, '🐾', { status: 'login_required', lastActive: NOW - 1000 * i }))
    const blocks = slackHomeBlocks(tab(rows))
    expect(blocks.length).toBeLessThan(100)
    const t = slackText(tab(rows))
    const kept = (t.match(/ — /g) ?? []).length
    expect(kept + aside(blocks).named).toBe(120)
    for (const r of rows) expect(t).toContain(`|${r.name}>`)
  })

  test('a small board folds nothing', () => {
    expect(slackText(tab(pmRows()))).not.toContain('folded to fit')
  })
})

describe('a layout that leaves out On me or On others hides nothing: each row draws its own items of that holder', () => {
  const DAY = 24 * 3_600_000
  const holding = (name: string, items: { key: string; holder: 'me' | { external: string }; days: number }[], over: Partial<Row> = {}) => row(name, '🐾', { progress: { inFlight: 'building', next: 'testing', needsYou: [], at: NOW - 1000, overview: { at: NOW - 1000, items: items.map(i => ({ key: i.key, move: `move ${i.key}`, holder: i.holder, seen: NOW - i.days * DAY, since: NOW - i.days * DAY })) } } as never, ...over })
  const rows = [
    holding('a', [{ key: 'ME-1', holder: 'me', days: 2 }, { key: 'OT-1', holder: { external: 'legal' }, days: 3 }, { key: 'ME-2', holder: 'me', days: 0 }]),
    holding('b', [{ key: 'ME-3', holder: 'me', days: 5 }, { key: 'OT-2', holder: { external: 'bank' }, days: 0 }], { parentId: 'a' }),
    holding('c', [{ key: 'OT-3', holder: { external: 'legal' }, days: 4 }], { parentId: 'b' }),
  ]
  const layouts: HomeLayout[] = [{ modules: ['on_you', 'tree'] }, { modules: ['on_you', 'on_me', 'tree'] }, { modules: ['on_you', 'on_others', 'tree'] }, { modules: ['on_you', 'on_me', 'on_others', 'tree'] }, { modules: ['on_you', 'on_me', 'on_others'] }]
  test('every held item, and every wait past a day, is drawn somewhere, on both surfaces, in every layout', () => {
    for (const layout of layouts) {
      // Slack nests; the Discord board rolls builders in. A layout with no tree draws no rows, so the loader requires all three holders there.
      const texts = [slackText(tab(rows, layout)), discordText(command(rows, layout))]
      for (const t of texts) {
        for (const key of ['ME-1', 'ME-2', 'ME-3', 'OT-1', 'OT-2', 'OT-3']) expect(t, `${layout.modules.join()} ${key}`).toContain(key)
        for (const mark of ['⚠ 2d', '⚠ 3d', '⚠ 4d', '⚠ 5d']) expect(t, `${layout.modules.join()} ${mark}`).toContain(mark)
      }
    }
  })
})

describe('what is cut is counted', () => {
  test('30 sessions that each ask the operator: On you lists what fits and counts the rest, on both layouts, so listed + counted is all 30', () => {
    const rows = Array.from({ length: 30 }, (_, i) => row(`a${String(i).padStart(2, '0')}`, '🐾', { status: 'needs_you', progress: { inFlight: '', next: '', needsYou: [`question ${i}`], at: NOW - 60_000 * i } }))
    for (const b of [command(rows), tab(rows)]) {
      expect(b.onYou!.needs.length + b.onYou!.more + b.onYou!.older).toBe(30)
      expect(b.onYou!.more).toBeGreaterThan(0)
    }
    expect(discordText(command(rows))).toMatch(/\+\d+ more/)
  })

  test('a need older than a day is listed, not folded away, where the layout draws no row to keep it in', () => {
    const rows = [row('old', '🐾', { status: 'needs_you', progress: { inFlight: '', next: '', needsYou: ['ancient question'], at: NOW - 3 * 24 * 3_600_000 } })]
    expect(command(rows, HOLDERS).onYou!.older).toBe(0)
    expect(discordText(command(rows, HOLDERS))).toContain('ancient question')
    expect(tab(rows).onYou!.older).toBe(1)
  })
})

describe('nest and foldDeepest', () => {
  const r = (id: string, parent?: string) => ({ sessionId: id, parent })
  test('nest: a four-session cycle is one tree, each once', () => {
    const { roots, children } = nest([r('A', 'D'), r('B', 'A'), r('C', 'B'), r('D', 'C')], x => x.parent)
    const all = (rs: { sessionId: string }[]): string[] => rs.flatMap(x => [x.sessionId, ...all(children.get(x.sessionId) ?? [])])
    expect(roots.map(x => x.sessionId)).toEqual(['A'])
    expect(all(roots).sort()).toEqual(['A', 'B', 'C', 'D'])
  })

  test('nest: roots and children in input order, a cycle broken at its first member', () => {
    const { roots, children } = nest([r('a'), r('b', 'a'), r('c', 'b'), r('d', 'e'), r('e', 'd')], x => x.parent)
    expect(roots.map(x => x.sessionId)).toEqual(['a', 'd'])
    expect(children.get('a')!.map(x => x.sessionId)).toEqual(['b'])
    expect(children.get('d')!.map(x => x.sessionId)).toEqual(['e'])
  })

  test('foldDeepest: stops as soon as it fits, deepest and idle first, and nothing is changed in place', () => {
    const s = (name: string, state: string, children: BoardSession[] = [], activeAt = 0) => ({ sessionId: name, name, status: { state }, activeAt, children } as unknown as BoardSession)
    const roots = [s('root', 'working', [s('a', 'working', [s('a1', 'idle', [], 5), s('a2', 'working', [], 1)]), s('b', 'working')])]
    const out = foldDeepest(roots, (rs, folded) => folded >= 1 || rs.length === 0)
    expect(out.folded).toBe(1)
    expect(rowsOf(out.roots).map(x => x.name)).toEqual(['root', 'a', 'a2', 'b'])
    expect(rowsOf(roots)).toHaveLength(5)
    const blocked = foldDeepest([s('x', 'login_required', [s('y', 'needs_you')])], () => false)
    expect(blocked.folded).toBe(0)
  })
})

describe('the Slack tab is the classic board unless a layout is set', () => {
  test('a classic board has no `layout`, which is how the Slack gateway picks its drawer; the new board always has one', () => {
    expect('layout' in tab(pmRows())).toBe(true)
    expect('layout' in classicTest!.buildBoard(pmRows() as never, 0, [], NOW)).toBe(false)
  })
})

describe('fuzz: random forests on the Slack tab', () => {
  const STATUSES = ['working', 'idle', 'needs_you', 'login_required', 'working', 'idle'] as const
  const seeded = (seed: number) => () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296
  test('600 forests of up to 160 sessions: under the cap, every session once (row, idle line or count), every one in trouble named, every need listed or counted', () => {
    const t = { boards: 0, sessions: 0, trouble: 0, folded: 0, needs: 0, over: 0 }
    for (let seed = 1; seed <= 600; seed++) {
      const rnd = seeded(seed)
      const n = 1 + Math.floor(rnd() * 160)
      const rows: Row[] = []
      for (let i = 0; i < n; i++) {
        const name = `s${String(i).padStart(3, '0')}`
        const parent = i && rnd() < 0.8 ? `s${String(Math.floor(rnd() * i)).padStart(3, '0')}` : undefined
        const status = STATUSES[Math.floor(rnd() * STATUSES.length)]!
        const asks = status === 'needs_you' && rnd() < 0.7
        rows.push(row(name, '🐾', { ...(parent ? { parentId: parent } : {}), status, lastActive: NOW - Math.floor(rnd() * 3 * LONG_IDLE_MS), progress: { inFlight: 'building', next: 'testing', needsYou: asks ? [`q ${name}`] : [], at: NOW - 3_600_000 } }))
      }
      const b = tab(rows)
      const blocks = slackHomeBlocks(b)
      const text = slackText(b)
      expect(blocks.length, `seed ${seed}`).toBeLessThan(100)
      const { folded, named: left } = aside(blocks)
      const names = rowsOf(b.sessions).map(s => s.name)
      expect(new Set(names).size, `seed ${seed}`).toBe(names.length)
      expect(names.length + b.longIdle.length + b.more, `seed ${seed}`).toBe(n)
      // The rows left on the page, plus what was counted, are the rows built.
      const onPage = (text.match(/ — /g) ?? []).length
      expect(onPage + folded + left + b.longIdle.length + b.more, `seed ${seed}`).toBe(n)
      const troubled = rows.filter(r => r.status !== 'working' && r.status !== 'idle')
      for (const r of troubled) expect(text, `seed ${seed} ${r.name}`).toContain(`|${r.name}>`)
      const you = b.onYou!
      expect(you.needs.length + you.more + you.older, `seed ${seed}`).toBeGreaterThanOrEqual(rows.filter(r => (r.progress as { needsYou: string[] }).needsYou.length).length)
      t.boards++; t.sessions += n; t.trouble += troubled.length; t.folded += folded; t.needs += you.needs.length + you.more + you.older; t.over += left ? 1 : 0
    }
    console.log(`slack tab fuzz: ${t.boards} boards, ${t.sessions} sessions, ${t.trouble} in trouble, ${t.folded} folded into counts, ${t.over} boards past the last-resort cut, ${t.needs} needs listed or counted`)
  }, 60_000)
})

describe('fuzz: one parent with a wide family of sessions in trouble', () => {
  test('100 parents with 50 to 200 children, all in trouble, all with progress: 100 blocks at most, every session in trouble named', () => {
    let kids = 0
    let blocksMax = 0
    for (let n = 50; n < 150; n++) {
      const count = 50 + Math.floor((n - 50) * 1.5)
      const rows = [row('lead', '🧭'), ...Array.from({ length: count }, (_, i) => kid(`c${String(i).padStart(3, '0')}`, 'lead', { status: i % 2 ? 'needs_you' : 'login_required', lastActive: NOW - 1000 * i }))]
      const b = tab(rows)
      const blocks = slackHomeBlocks(b)
      expect(blocks.length, `${count} children`).toBeLessThanOrEqual(100)
      const text = slackText(b)
      for (const r of rows.filter(r => r.status !== 'working')) expect(text, `${count} children: ${r.name}`).toContain(`|${r.name}>`)
      kids += count; blocksMax = Math.max(blocksMax, blocks.length)
    }
    console.log(`wide fuzz: 100 families, ${kids} children in trouble, at most ${blocksMax} blocks`)
  }, 60_000)
})

describe('a specialist\'s home_layout', () => {
  const items = [{ key: 'A', move: 'a', holder: 'you' as const, seen: 0 }, { key: 'B', move: 'b', holder: { external: 'legal' }, seen: 0 }, { key: 'C', move: 'c', holder: 'me' as const, seen: 0 }]
  test('picks the holder groups its overview draws, in order; none picked is drawn', () => {
    const kinds = (order?: readonly ('on_you' | 'on_me' | 'on_others')[]) => boardOverview({ items }, true, false, NOW, () => false, undefined, { ...(order ? { order } : {}) }).groups.map(g => g.kind)
    expect(kinds()).toEqual(['you', 'me', 'others'])
    expect(kinds(['on_others', 'on_you', 'on_me'])).toEqual(['others', 'you', 'me'])
  })
})

describe('a specialist\'s order reaches its row', () => {
  test('a row whose specialist sets `home_layout` draws its holder groups in that order, on the session\'s own board', () => {
    const items = [{ key: 'A', move: 'a', holder: 'you', seen: NOW - 1000 }, { key: 'B', move: 'b', holder: { external: 'legal' }, seen: NOW - 1000 }, { key: 'C', move: 'c', holder: 'me', seen: NOW - 1000 }]
    const progress = { inFlight: '', next: '', needsYou: [], at: NOW - 1000, overview: { at: NOW - 1000, items } } as never
    const kinds = (holders?: Row['holders']) => dashboardTest!.buildBoard([row('ops', '🛠', { progress, ...(holders ? { holders } : {}) })], 0, [], { at: NOW, fits: slackFits, scope: { own: 'ops' } }).sessions[0]!.progress!.overview!.groups.map(g => g.kind)
    expect(kinds()).toEqual(['you', 'me', 'others'])
    expect(kinds(['on_others', 'on_you', 'on_me'])).toEqual(['others', 'you', 'me'])
  })
})

describe('an item\'s links', () => {
  test('a link spelled differently from the item\'s own url is the same link, drawn once', () => {
    const o = boardOverview({ items: [{ key: 'K', url: 'https://x.test', move: 'm', holder: 'me', seen: 0, links: ['https://x.test/', 'https://y.test/p'] }] }, true, false, NOW)
    expect(o.groups.flatMap(g => g.items)[0]!.links!.map(l => l.url)).toEqual(['https://y.test/p'])
  })
})
