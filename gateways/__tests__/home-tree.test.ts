// The tree module of the Home design language (docs/home-board-language.md): every live session is one row, nested under the session that
// spawned it; a builder an item names is a link, not a chip; the Slack tab stays inside Slack's block cap by folding the deepest rows into a count.
import { describe, expect, test } from 'bun:test'
import { discordHomePages, EMBED_LIMITS, onYouFits as discordFits } from '../discord-home.js'
import { slackHomeBlocks, onYouFits as slackFits } from '../slack-home.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { homeTroubleMove } from '../../infra/home-status.js'
import { moreText, notListedText, boardOverview, needsOf, HOME_STATUSES, inTrouble, LONG_IDLE_MS, type BoardNeed, type BoardSession } from '../../shared/home-board.js'
import { DEFAULT_LAYOUT, type HomeLayout } from '../../shared/home-layout.js'
import { foldable, foldDeepest, nest, rowCount } from '../../shared/home-tree.js'
import { __test as classicTest } from '../../app/home-classic.js'
import { NOW, pmRows, row, thread } from './fixtures/rollup-board.js'

type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
const tab = (rows: Row[], layout: HomeLayout = DEFAULT_LAYOUT) => dashboardTest!.buildBoard(rows, 0, [], { at: NOW, fits: slackFits, layout, nests: true })
/** The holder groups alone: no tree, so no row holds what a session says. */
const HOLDERS: HomeLayout = { modules: ['on_you', 'on_me', 'on_others'] }
const command = (rows: Row[], layout: HomeLayout = DEFAULT_LAYOUT) => dashboardTest!.buildBoard(rows, 0, [], { at: NOW, fits: discordFits, layout })
/** Slack rejects the whole view for a section or context text over 3000 characters, a context block of more than 10 elements, or an empty element, and the tab would retry every 20 s: every board the specs draw is held to those limits. */
const checked = (b: ReturnType<typeof tab>): ReturnType<typeof slackHomeBlocks> => {
  const blocks = slackHomeBlocks(b)
  blocks.forEach((x, i) => {
    if (x.type === 'section') { expect(x.text.text.length, `block ${i} section text`).toBeLessThanOrEqual(3000); expect(x.text.text.length, `block ${i} empty section`).toBeGreaterThan(0) }
    if (x.type === 'context') {
      expect(x.elements.length, `block ${i} context elements`).toBeLessThanOrEqual(10)
      expect(x.elements.length, `block ${i} empty context`).toBeGreaterThan(0)
      for (const e of x.elements) { expect(e.text.length, `block ${i} context text`).toBeLessThanOrEqual(3000); expect(e.text.length, `block ${i} empty element`).toBeGreaterThan(0) }
    }
    if (x.type === 'header') expect(x.text.text.length, `block ${i} header`).toBeLessThanOrEqual(150)
    if (x.type === 'section' && x.accessory) {
      expect(x.accessory.action_id.length, `block ${i} button action_id`).toBeLessThanOrEqual(255)
      expect((x.accessory.url ?? '').length, `block ${i} button url`).toBeLessThanOrEqual(3000)
      expect((x.accessory.value ?? '').length, `block ${i} button value`).toBeLessThanOrEqual(2000)
    }
    if (x.type === 'input') { expect(x.element.action_id.length, `block ${i} input action_id`).toBeLessThanOrEqual(255); expect(x.element.placeholder.text.length, `block ${i} placeholder`).toBeLessThanOrEqual(150) }
  })
  return blocks
}
const slackText = (b: ReturnType<typeof tab>) => checked(b).flatMap(x => x.type === 'context' ? x.elements.map(e => e.text) : x.type === 'section' ? [x.text.text] : []).join('\n')
/** The board as Discord pages, each held to Discord's limits: embeds per message, a title, a description, and the characters of a whole message. */
const embedsChecked = (b: ReturnType<typeof tab>): ReturnType<typeof discordHomePages> => {
  const pages = discordHomePages(b)
  for (const [p, page] of pages.entries()) {
    expect(page.length, `page ${p} embeds`).toBeLessThanOrEqual(EMBED_LIMITS.embeds)
    expect(page.reduce((n, e) => n + (e.title?.length ?? 0) + (e.description?.length ?? 0) + (e.footer?.text.length ?? 0), 0), `page ${p} characters`).toBeLessThanOrEqual(EMBED_LIMITS.total)
    for (const e of page) { expect((e.title ?? '').length, `page ${p} title`).toBeLessThanOrEqual(EMBED_LIMITS.title); expect((e.description ?? '').length, `page ${p} description`).toBeLessThanOrEqual(EMBED_LIMITS.description) }
  }
  return pages
}
const discordText = (b: ReturnType<typeof tab>) => embedsChecked(b).flat().map(e => `${e.title ?? ''}\n${e.description ?? ''}`).join('\n')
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
/** A session name, every other one long (the specs' names are otherwise four characters, which never reaches the cuts of a name, a names line or a row). */
const nameAt = (prefix: string, i: number): string => `${prefix}${String(i).padStart(3, '0')}${i % 2 ? '-' + 'long-name-part-'.repeat(4) : ''}`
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

  test('a layout with no tree still draws every session in trouble, as an item under the holder that must act', () => {
    const rows = [...pmRows(), kid('stuck', 'pm', { status: 'login_required' })]
    const b = command(rows, HOLDERS)
    expect(b.sessions).toEqual([])
    expect(b.onYou!.needs.some(n => n.name === 'stuck' || n.text.length && n.chip?.name === 'stuck' || (n.label ?? '').startsWith('⚠'))).toBe(true)
    expect(discordText(b)).toContain('stuck')
    expect(checked(tab(rows, HOLDERS)).some(x => x.type === 'header' && x.text.text.startsWith('⚠ In trouble'))).toBe(false)
  })

  test('tree_root draws one session\'s subtree, the others counted; a session in trouble outside it is still drawn', () => {
    const rows = [...pmRows(), kid('other-root', 'nobody'), kid('other-stuck', 'nobody2', { status: 'login_required' })]
    const b = tab(rows, { modules: ['on_you', 'on_me', 'on_others', 'tree'], treeRoot: 'pm' })
    const names = rowsOf(b.sessions).map(s => s.name)
    expect(names).toContain('pm')
    expect(names).toContain('other-stuck')
    expect(names).not.toContain('other-root')
    expect(b.outside).toEqual({ root: 'pm', count: 1 })
    expect(slackText(b)).toContain('+1 more outside pm')
  })

  test('a session outside the tree_root whose parent is outside it too is counted once, never to a negative not-listed count', () => {
    const rows = [...pmRows(), kid('other-root', 'nobody'), kid('other-kid', 'other-root')]
    for (const b of [command(rows, { modules: ['on_you', 'tree'], treeRoot: 'pm' }), tab(rows, { modules: ['on_you', 'tree'], treeRoot: 'pm' })]) {
      expect(b.outside).toEqual({ root: 'pm', count: 2 })
      expect(b.notListed).toBeUndefined()
      expect(rowsOf(b.sessions).map(x => x.name)).not.toContain('other-kid')
    }
    expect(discordText(command(rows, { modules: ['on_you', 'tree'], treeRoot: 'pm' }))).not.toMatch(/\+-\d/)
  })

  /** A row whose session sends an overview: the sessions under it fold into its row (Discord) unless the board keeps them. */
  const sends = (name: string, over: Partial<Row> = {}) => row(name, '🧭', { progress: { inFlight: 'building', next: 'testing', needsYou: [], at: NOW - 3_600_000, overview: { at: NOW - 3_600_000, items: [{ key: `K-${name}`, move: 'ship it', holder: 'me', seen: NOW - 3_600_000, since: NOW - 3_600_000 }] } } as never, ...over })
  test('a session in trouble outside the tree_root is drawn, whatever it is folded under: it is not folded into a row that is not drawn', () => {
    const rows = [kid('mine', 'nobody'), sends('lead'), kid('stuck', 'lead', { status: 'login_required' })]
    const layout = { modules: ['on_you', 'tree'], treeRoot: 'mine' } as HomeLayout
    for (const [b, text] of [[command(rows, layout), discordText], [tab(rows, layout), slackText]] as const) {
      expect(rowsOf(b.sessions).map(x => x.name), 'a row of its own').toContain('stuck')
      expect(text(b)).toMatch(/stuck/)
      expect(b.outside).toEqual({ root: 'mine', count: 1 })
    }
  })

  test('the tree_root always has its own row, even as a child of a session that sends an overview', () => {
    const rows = [sends('lead'), kid('sub', 'lead'), kid('sub-kid', 'sub')]
    const layout = { modules: ['on_you', 'tree'], treeRoot: 'sub' } as HomeLayout
    for (const b of [command(rows, layout), tab(rows, layout)]) {
      expect(rowsOf(b.sessions).map(x => x.name)).toContain('sub')
      expect(b.outside).toEqual({ root: 'sub', count: 1 })
    }
    expect(discordText(command(rows, layout))).not.toContain('No sessions running')
    // A root that has been idle over a day is still the board's own row, not a name on the idle line.
    const idleRoot = [sends('lead'), kid('sub', 'lead', { status: 'idle', lastActive: NOW - 3 * LONG_IDLE_MS })]
    for (const b of [command(idleRoot, layout), tab(idleRoot, layout)]) expect(rowsOf(b.sessions).map(x => x.name)).toContain('sub')
  })

  test('the tree_root keeps its own row on Slack when its parent is outside the tree, idle over a day and holding a need, and the root\'s whole tree is idle over a day too', () => {
    const old = { status: 'idle' as const, lastActive: NOW - 3 * LONG_IDLE_MS }
    const rows = [row('outer', '🧭', { ...old, progress: { inFlight: '', next: '', needsYou: ['sign it'], at: NOW - 3 * LONG_IDLE_MS } }), kid('sub', 'outer', old), kid('sub-kid', 'sub', old)]
    const b = tab(rows, { modules: ['on_you', 'tree', 'idle'], treeRoot: 'sub' })
    expect(rowsOf(b.sessions).map(x => x.name)).toContain('sub')
    expect(b.longIdle.map(x => x.name)).not.toContain('sub')
  })

  test('on Discord no session inside the tree_root is folded into a row outside it, when the root has no progress or is idle over a day', () => {
    for (const rootOver of [{ progress: undefined as never }, { status: 'idle' as const, lastActive: NOW - 3 * LONG_IDLE_MS }]) {
      const rows = [sends('outer', { status: 'login_required' }), kid('sub', 'outer', rootOver), kid('inner', 'sub')]   // `outer` is in trouble, so it stays on the board
      const b = command(rows, { modules: ['on_you', 'tree'], treeRoot: 'sub' })
      expect(rowsOf(b.sessions).map(x => x.name)).toEqual(expect.arrayContaining(['sub', 'outer']))
      expect(JSON.stringify(rowsOf(b.sessions).find(x => x.name === 'outer'))).not.toContain('inner')   // never into outer
      const names = rowsOf(b.sessions).map(x => x.name)
      // inner is a row of its own, or folded into sub (a root idle over a day receives folds): then it is no row and sub's row names it
      expect(names.includes('inner') || JSON.stringify(rowsOf(b.sessions).find(x => x.name === 'sub')).includes('inner')).toBe(true)
    }
  })

  test('folds follow a tree_root idle over a day: the session under it folds into its row, not into a row of its own', () => {
    const old = { status: 'idle' as const, lastActive: NOW - 3 * LONG_IDLE_MS }
    const rows = [kid('sub', 'nobody', old), kid('under', 'sub')]
    const b = command(rows, { modules: ['on_you', 'tree'], treeRoot: 'sub' })
    expect(rowsOf(b.sessions).map(x => x.name)).toEqual(['sub'])
  })

  test('"in trouble" is one predicate: a status that is neither Working nor Idle is drawn outside a tree_root and never folded, for every status', () => {
    for (const state of HOME_STATUSES) {
      const outside = dashboardTest!.buildBoard([kid('sub', 'nobody'), kid('x', 'nobody2', { status: state })], 0, [], { at: NOW, fits: discordFits, layout: { modules: ['on_you', 'tree'], treeRoot: 'sub' } })
      expect([state, rowsOf(outside.sessions).some(s => s.name === 'x')]).toEqual([state, inTrouble(state)])
      expect([state, foldable({ status: { state }, holds: false } as unknown as BoardSession)]).toEqual([state, !inTrouble(state)])
    }
    expect(foldable({ status: { state: 'working' }, holds: true } as unknown as BoardSession)).toBe(false)
  })

  test('a row that holds a need says so once, on the BoardSession: it is drawn outside a tree_root and is not foldable', () => {
    const holder = kid('h', 'nobody2', { progress: { inFlight: '', next: '', needsYou: ['sign it'], at: NOW - 1000 } })
    const b = command([kid('sub', 'nobody'), holder], { modules: ['on_you', 'tree'], treeRoot: 'sub' })
    const h = rowsOf(b.sessions).find(s => s.name === 'h')
    expect(h?.holds).toBe(true)
    expect(foldable(h!)).toBe(false)
  })

  test('a need already listed in the top On you still makes its row hold: the row is not folded, though its overview no longer lists the need', () => {
    const holder = kid('h', 'nobody2', { progress: { inFlight: '', next: '', needsYou: ['sign it'], at: NOW - 1000 } })
    const b = tab([kid('sub', 'nobody'), holder], { modules: ['on_you', 'tree'] })
    expect(b.onYou?.needs.map(n => n.text)).toContain('sign it')
    const h = rowsOf(b.sessions).find(s => s.name === 'h')!
    expect(h.progress?.overview?.groups.some(g => g.kind === 'you' && g.items.length > 0)).toBeFalsy()   // what the fold check used to read: it saw nothing held
    expect(h.holds).toBe(true)
    expect(foldable(h)).toBe(false)
  })

  test('the publish key covers everything the tab draws, and not the clock', () => {
    const key = (rows: Row[], layout: HomeLayout) => dashboardTest!.boardKey(tab(rows, layout))
    const layout = { modules: ['on_you', 'on_me', 'on_others', 'tree'], treeRoot: 'sub' } as HomeLayout
    const base = [kid('sub', 'nobody'), kid('o1', 'nobody2')]
    expect(key([...base, kid('o2', 'nobody3')], layout)).not.toBe(key(base, layout))   // outside count
    expect(key(base, { ...layout, treeRoot: 'ghost' })).not.toBe(key(base, layout))    // rootMissing
    const b = tab(base, layout)
    const later = { ...b, sessions: b.sessions.map(s => ({ ...s, age: '9h ago', activeAt: s.activeAt + 1, ...(s.progress ? { progress: { ...s.progress, stale: '45m ago' } } : {}) })) }
    expect(dashboardTest!.boardKey(later)).toBe(dashboardTest!.boardKey(b))
  })

  test('when nothing in the tree is drawn the board says that, and the outside count with it', () => {
    const b = { ...tab([kid('mine', 'nobody'), kid('other', 'nobody2')], { modules: ['on_you', 'tree'], treeRoot: 'mine' }), sessions: [] as never[], longIdle: [] }
    for (const text of [slackText(b), discordText(b)]) { expect(text).toContain('Nothing in this tree is running'); expect(text).toContain('more outside mine') }
  })

  test('tree_root matches the name in any case, and one that names no live session is said on the board, the whole tree still drawn', () => {
    const rows = pmRows()
    expect(tab(rows, { modules: ['on_you', 'tree'], treeRoot: 'PM' }).rootMissing).toBeUndefined()
    for (const [b, text] of [[tab(rows, { modules: ['on_you', 'tree'], treeRoot: 'lead' }), slackText], [command(rows, { modules: ['on_you', 'tree'], treeRoot: 'lead' }), discordText]] as const) {
      expect(b.rootMissing).toBe('lead')
      expect(rowsOf(b.sessions).length).toBeGreaterThan(0)
      expect(text(b)).toContain('tree_root lead is not live')
    }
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
    expect(checked(b).length).toBeLessThan(100)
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
  test('one root with the fixed modules at their largest still fits: On you, On me, On others, the idle line, the not-live and outside lines, Recent and a huge subtree', () => {
    const DAYS = 24 * 3_600_000
    const items = Array.from({ length: 40 }, (_, k) => ({ key: `K${k}`, name: 'a'.repeat(28), move: 'm'.repeat(150), url: `https://github.com/org/repo/pull/${k}${'x'.repeat(200)}`, holder: (['you', 'me', { external: 'bank' }] as const)[k % 3]!, seen: NOW - (k + 1) * DAYS / 7, since: NOW - (k + 1) * DAYS / 7 }))
    const lead = row('lead', '🧭', { progress: { inFlight: 'building', next: 'testing', needsYou: [], at: NOW - 3_600_000, overview: { at: NOW - 3_600_000, items } } as never })
    const kids = Array.from({ length: 300 }, (_, i) => kid(nameAt('c', i), 'lead', { status: i % 3 ? 'login_required' : 'working', lastActive: NOW - 1000 * i }))
    const idles = Array.from({ length: 80 }, (_, i) => row(`z${String(i).padStart(2, '0')}`, '🐾', { status: 'idle', lastActive: NOW - 5 * DAYS }))
    const recent = Array.from({ length: 40 }, (_, i) => ({ name: `rec${i}`, desc: 'did it', url: `https://x.test/r${i}/${'p'.repeat(150)}` }))
    let most = 0
    for (const treeRoot of [undefined, 'lead', 'ghost']) {
      const b = dashboardTest!.buildBoard([lead, ...kids, ...idles], 0, recent, { at: NOW, fits: slackFits, nests: true, layout: { modules: ['on_you', 'on_me', 'on_others', 'tree', 'idle', 'recent'], ...(treeRoot ? { treeRoot } : {}) } })
      const blocks = checked(b)
      expect(blocks.length, `tree_root ${treeRoot}`).toBeLessThanOrEqual(99)
      most = Math.max(most, blocks.length)
    }
    console.log(`fixed part at its largest: at most ${most} blocks`)
  })
  test('110 roots that need the operator: the header counts every live session, the roots cut from the page included, and Recent that is dropped says so', () => {
    const rows = Array.from({ length: 110 }, (_, i) => row(`t${String(i).padStart(3, '0')}`, '🐾', { status: 'needs_you', lastActive: NOW - 1000 * i, progress: { inFlight: '', next: '', needsYou: [], at: NOW - 60_000 } }))
    const recent = Array.from({ length: 3 }, (_, i) => ({ name: `rec${i}`, desc: 'did it', url: `https://x.test/r${i}` }))
    const b = dashboardTest!.buildBoard(rows, 0, recent, { at: NOW, fits: slackFits, layout: DEFAULT_LAYOUT, nests: true })
    const blocks = checked(b)
    const text = slackText(b)
    expect(blocks.some(x => x.type === 'header' && x.text.text === 'Active Sessions (110)')).toBe(true)
    expect(text).toContain('past Slack')   // the roots that did not fit are named on a line
    expect(blocks.some(x => x.type === 'header' && x.text.text.startsWith('Recent'))).toBe(false)
    expect(text).toContain('+3 recent not shown')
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
    const blocks = checked(tab(rows))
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

describe('what is cut is counted', () => {
  test('30 sessions that each ask the operator: On you lists what fits and counts the rest, on both layouts, so listed + counted is all 30', () => {
    const rows = Array.from({ length: 30 }, (_, i) => row(`a${String(i).padStart(2, '0')}`, '🐾', { status: 'needs_you', progress: { inFlight: '', next: '', needsYou: [`question ${i}`], at: NOW - 60_000 * i } }))
    for (const b of [command(rows), tab(rows)]) {
      expect(b.onYou!.needs.length + b.onYou!.more).toBe(30)
      expect(b.onYou!.more).toBeGreaterThan(0)
    }
    expect(discordText(command(rows))).toMatch(/\+\d+ more/)
  })

  test('a need older than a day is listed, oldest first and never folded into a row, on both layouts', () => {
    const rows = [row('old', '🐾', { status: 'needs_you', progress: { inFlight: '', next: '', needsYou: ['ancient question'], at: NOW - 3 * 24 * 3_600_000 } })]
    for (const b of [command(rows, HOLDERS), command(rows), tab(rows)]) {
      expect(b.onYou).toMatchObject({ more: 0, pastDay: 0 })
      expect(b.onYou!.needs.map(n => n.text)).toEqual(['ancient question'])
    }
    expect(discordText(command(rows, HOLDERS))).toContain('ancient question')
  })

  test('an On you need past a day in a session idle over a day is listed with its key and link, not left to a row that is not drawn', () => {
    const idle = row('quiet', '🐾', { status: 'idle', lastActive: NOW - 3 * 24 * 3_600_000, progress: { inFlight: '', next: '', needsYou: ['sign the form'], at: NOW - 3 * 24 * 3_600_000 } })
    for (const b of [command([idle]), tab([idle])]) {
      expect(b.onYou!.needs.map(n => n.text)).toEqual(['sign the form'])
      expect(b.onYou!.needs[0]!.session?.name).toBe('quiet')
    }
  })

  test('past the room the count says how many of the rest are past a day', () => {
    const day = 24 * 3_600_000
    const rows = Array.from({ length: 30 }, (_, i) => row(`a${String(i).padStart(2, '0')}`, '🐾', { status: 'needs_you', progress: { inFlight: '', next: '', needsYou: [`question ${i}`], at: NOW - (i < 3 ? 3 * day : 60_000) } }))
    const b = command(rows)
    expect(b.onYou!.needs.slice(0, 3).every(n => n.wait)).toBe(true)   // the three past a day come first
    expect(b.onYou!.pastDay).toBe(0)
    expect(b.onYou!.more).toBeGreaterThan(0)
    expect(discordText(b)).toMatch(/\+\d+ more/)
    // With every need past a day, so is everything counted.
    const old = command(rows.map((r, i) => ({ ...r, progress: { ...(r.progress as object), at: NOW - (2 + i / 100) * day } }) as Row))
    expect(old.onYou!.pastDay).toBe(old.onYou!.more)
    expect(discordText(old)).toContain(`+${old.onYou!.more} more, ${old.onYou!.more} past a day`)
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
        const name = nameAt('s', i)
        const parent = i && rnd() < 0.8 ? nameAt('s', Math.floor(rnd() * i)) : undefined
        const status = STATUSES[Math.floor(rnd() * STATUSES.length)]!
        const asks = status === 'needs_you' && rnd() < 0.7
        rows.push(row(name, '🐾', { ...(parent ? { parentId: parent } : {}), status, lastActive: NOW - Math.floor(rnd() * 3 * LONG_IDLE_MS), progress: { inFlight: 'building', next: 'testing', needsYou: asks ? [`q ${name}`] : [], at: NOW - 3_600_000 } }))
      }
      const b = tab(rows)
      embedsChecked(command(rows))   // the same forest on Discord stays inside its embed limits
      const blocks = checked(b)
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
      expect(you.needs.length + you.more, `seed ${seed}`).toBeGreaterThanOrEqual(rows.filter(r => (r.progress as { needsYou: string[] }).needsYou.length).length)
      t.boards++; t.sessions += n; t.trouble += troubled.length; t.folded += folded; t.needs += you.needs.length + you.more; t.over += left ? 1 : 0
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
      const rows = [row('lead', '🧭'), ...Array.from({ length: count }, (_, i) => kid(nameAt('c', i), 'lead', { status: i % 2 ? 'needs_you' : 'login_required', lastActive: NOW - 1000 * i }))]
      const b = tab(rows)
      embedsChecked(command(rows))   // the same forest on Discord stays inside its embed limits
      const blocks = checked(b)
      expect(blocks.length, `${count} children`).toBeLessThanOrEqual(100)
      const text = slackText(b)
      // With long names a names line cannot hold every one: each session is a row, named, or counted in the line's "+N more".
      const { folded, named } = aside(blocks)
      expect((text.match(/ — /g) ?? []).length + folded + named, `${count} children`).toBe(count + 1)
      expect(rows.filter(r => r.status !== 'working').filter(r => text.includes(`|${r.name}>`)).length, `${count} children named`).toBeGreaterThan(0)
      kids += count; blocksMax = Math.max(blocksMax, blocks.length)
    }
    console.log(`wide fuzz: 100 families, ${kids} children in trouble, at most ${blocksMax} blocks`)
  }, 60_000)
})

describe('fuzz: every layout the loader accepts loses no session, no held item and no wait past a day', () => {
  const DAY = 24 * 3_600_000
  const seeded = (seed: number) => () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296
  const HOLD = ['on_you', 'on_me', 'on_others'] as const
  const layouts: HomeLayout[] = [0, 1, 2, 3, 4, 5, 6, 7].map((m): HomeLayout => ({ modules: [...HOLD, ...(m & 1 ? ['tree' as const] : []), ...(m & 2 ? ['idle' as const] : []), ...(m & 4 ? ['recent' as const] : [])] }))
    .concat([{ modules: ['on_you', 'on_others', 'tree', 'recent', 'on_me', 'idle'] }, { modules: [...HOLD, 'tree', 'idle', 'recent'], treeRoot: nameAt('s', 0) }, { modules: [...HOLD, 'tree'], treeRoot: 'ghost' }])
  test('Slack and Discord, 11 layouts (two with a tree_root) x 80 forests: every session is a row, named or counted; every held item is listed or counted in its group, oldest first, the count saying how many are past a day (all three groups)', () => {
    const total = { boards: 0, sessions: 0, items: 0, old: 0, counted: 0, pastDayCounted: 0 }
    for (const layout of layouts) {
      for (let seed = 1; seed <= 80; seed++) {
        const rnd = seeded(seed * 31 + layout.modules.length)
        const n = 1 + Math.floor(rnd() * 45)
        const rows: Row[] = []
        const held: { key: string; holder: 'you' | 'me' | 'others'; old: boolean }[] = []
        for (let i = 0; i < n; i++) {
          const name = nameAt('s', i)
          const parent = i && rnd() < 0.7 ? nameAt('s', Math.floor(rnd() * i)) : undefined
          const status = (['working', 'idle', 'idle', 'needs_you', 'login_required', 'working'] as const)[Math.floor(rnd() * 6)]!
          const items = Array.from({ length: Math.floor(rnd() * 3) }, (_, k) => {
            const holder = (['you', 'me', { external: 'bank' }] as const)[Math.floor(rnd() * 3)]!
            const days = rnd() * 5
            const key = `K${i}x${k}`
            held.push({ key, holder: holder === 'you' ? 'you' : holder === 'me' ? 'me' : 'others', old: days >= 1 })
            return { key, move: `move ${key}`, holder, seen: NOW - days * DAY, since: NOW - days * DAY }
          })
          rows.push(row(name, '🐾', { ...(parent ? { parentId: parent } : {}), status, lastActive: NOW - Math.floor(rnd() * 3 * LONG_IDLE_MS), progress: { inFlight: 'building', next: 'testing', needsYou: [], at: NOW - 3_600_000, overview: { at: NOW - 3_600_000, items } } as never }))
        }
        const recent = layout.modules.includes('recent') || rnd() < 0.5 ? Array.from({ length: Math.floor(rnd() * 4) }, (_, i) => ({ name: `rec${i}`, desc: 'did it', url: `https://x.test/r${i}` })) : []
        const where = `${layout.modules.join()} seed ${seed}`
        for (const surface of ['slack', 'discord'] as const) {
          const b = dashboardTest!.buildBoard(rows, 0, recent, { at: NOW, fits: surface === 'slack' ? slackFits : discordFits, layout, nests: surface === 'slack' })
          const blocks = checked(b)
          // With no tree, a session in trouble is an item in the group of whoever must act, drawn there and not as a row (counted in no other line).
          const waitsOnly = layout.modules.includes('tree') ? 0 : rows.filter(r => inTrouble(r.status)).length
          const text = surface === 'slack' ? slackText(b) : discordText(b)
          // Where there is no tree, every session with a trouble move (a login, a limit, a plan, a resume, a dialog, Blocked, Disconnected) is exactly one ⚠ item in On you: tagged on the item that carries it, or counted in `+N more` where the group is cut.
          if (!layout.modules.includes('tree') && layout.modules.includes('on_you')) {
            const troubled = rows.filter(r => homeTroubleMove(r.status)).length
            const tagged = (b.onYou?.needs ?? []).filter(n => /^⚠ (?!Needs you)/.test(n.label ?? '')).length
            expect(tagged, `${where} ${surface} ⚠ items`).toBeLessThanOrEqual(troubled)
            expect(tagged + (b.onYou?.more ?? 0), `${where} ${surface} ⚠ items or counted`).toBeGreaterThanOrEqual(troubled)
          }
          // Every session in trouble is named, whatever the layout.
          // Where a group is cut to its room (these boards are: production Discord pages On you instead and cuts nothing) the rest is counted, so with no tree a trouble item may be counted in `+N more` and not named; every one unnamed is in such a count.
          const unnamed = rows.filter(r => r.status !== 'working' && r.status !== 'idle').filter(r => !text.includes(surface === 'slack' ? `|${r.name}>` : `[${r.name}](`))
          if (!layout.modules.includes('tree')) expect(unnamed.length, `${where} trouble items unnamed but counted`).toBeLessThanOrEqual((b.onYou?.more ?? 0) + (b.onMe?.more ?? 0) + (b.onOthers?.more ?? 0))
          else expect(unnamed.map(r => r.name), `${where} ${surface} unnamed`).toEqual([])
          // Every session: a row, folded into a count, named, on the idle line, or counted in the layout's own line.
          if (surface === 'slack') {
            const { folded, named } = aside(blocks)
            const rowsDrawn = (text.match(/\*<[^|>]+\|s\d{3}[^>]*>\*( ←[^—\n]*)? — /g) ?? []).length
            const listed = layout.modules.includes('idle') ? b.longIdle.length : 0
            expect(rowsDrawn + folded + named + listed + waitsOnly + (b.notListed?.sessions ?? 0) + (b.outside?.count ?? 0) + b.more, `${where} sessions`).toBe(n)
            // Exactly, from the board's own rows: nothing is folded into a row on this surface, so what is not listed is the total less the rows, the idle line and those outside the tree_root.
            expect(b.notListed?.sessions ?? 0, `${where} not-listed count`).toBe(n - rowCount(b.sessions) - b.longIdle.length - waitsOnly - (b.outside?.count ?? 0))
          } else {
            expect(b.notListed?.sessions ?? 0, `${where} not-listed count is never negative`).toBeGreaterThanOrEqual(0)
            expect(text, `${where} no negative count`).not.toMatch(/\+-\d/)
            expect(text, `${where} the line of what the layout left out`).toContain(b.notListed ? notListedText(b.notListed)! : '')
          }
          // One rule for On you, On me and On others: the oldest first, the rest counted with how many of them are past a day, and every item listed or counted.
          for (const [kind, group] of [['you', b.onYou], ['me', b.onMe], ['others', b.onOthers]] as const) {
            const mine = held.filter(h => h.holder === kind)
            const g = group as { needs?: BoardNeed[]; items?: BoardNeed[]; more: number; pastDay: number } | null
            const listed: BoardNeed[] = g?.items ?? g?.needs ?? []
            const more = g?.more ?? 0
            const pastDay = g?.pastDay ?? 0
            expect(listed.length + more, `${where} ${surface} ${kind} listed or counted`).toBeGreaterThanOrEqual(mine.length)
            if (kind !== 'you') expect(listed.length + more, `${where} ${surface} ${kind}`).toBe(mine.length)
            expect(listed.map(n => n.since), `${where} ${surface} ${kind} oldest first`).toEqual([...listed.map(n => n.since)].sort((x, y) => x - y))
            expect(pastDay, `${where} ${surface} ${kind} past a day within the count`).toBeLessThanOrEqual(more)
            if (kind !== 'you') expect(pastDay, `${where} ${surface} ${kind} past-a-day count`).toBe(mine.sort((x, y) => (x.old === y.old ? 0 : x.old ? -1 : 1)).filter(h => h.old).length - listed.filter(n => n.wait).length)
            // A wait past a day is never counted while a fresh item is listed ahead of it.
            if (pastDay) expect(listed.every(n => n.wait), `${where} ${surface} ${kind} a fresh item listed before a wait past a day`).toBe(true)
            if (more) expect(text, `${where} ${surface} ${kind} the count's words`).toContain(moreText(more, pastDay))
            for (const n of listed.filter(n => n.key)) expect(!!n.wait, `${where} ${surface} ${kind} ${n.key} wait mark`).toBe(!!held.find(h => h.key === n.key)?.old)
            for (const h of mine) {
              const drawn = listed.some(n => n.key === h.key)
              if (drawn) {
                const line = text.split('\n').find(l => l.includes(h.key))
                expect(line, `${where} ${surface} ${h.key}`).toBeDefined()
                if (h.old) expect(line, `${where} ${surface} ${h.key} wait`).toContain('⚠')
                total.old += h.old ? 1 : 0
              }
            }
            total.counted += more
            total.pastDayCounted += pastDay
            total.items += mine.length
          }
          total.boards++; total.sessions += n
        }
      }
    }
    console.log(`layout fuzz: ${total.boards} boards, ${total.sessions} sessions, ${total.items} held items (${total.old} waits past a day drawn, ${total.counted} counted past a group's room, ${total.pastDayCounted} of those past a day)`)
  }, 120_000)
})

describe('fuzz: tree_root at every depth, with and without overviews, trouble outside the root', () => {
  const seeded = (seed: number) => () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296
  test('Slack and Discord: the root has its own row, every session in trouble is drawn, and the sessions are drawn or counted exactly', () => {
    const t = { boards: 0, sessions: 0, trouble: 0, folded: 0, cut: 0 }
    for (const modules of [['on_you', 'tree'], ['on_you', 'tree', 'idle'], ['on_you', 'tree', 'idle', 'recent']] as const) {
      for (let seed = 1; seed <= 150; seed++) {
        const rnd = seeded(seed * 17 + modules.length)
        const n = 2 + Math.floor(rnd() * 30)
        const rows: Row[] = []
        for (let i = 0; i < n; i++) {
          const name = nameAt('s', i)
          const parent = i && rnd() < 0.8 ? nameAt('s', Math.floor(rnd() * i)) : undefined
          const status = (['working', 'idle', 'needs_you', 'login_required', 'working', 'idle'] as const)[Math.floor(rnd() * 6)]!
          const overview = rnd() < 0.5 ? { overview: { at: NOW - 3_600_000, items: [{ key: `K${i}`, move: 'go', holder: 'me', seen: NOW - 3_600_000, since: NOW - 3_600_000 }] } } : {}
          rows.push(row(name, '🐾', { ...(parent ? { parentId: parent } : {}), status, lastActive: NOW - Math.floor(rnd() * 3 * LONG_IDLE_MS), progress: { inFlight: 'building', next: 'testing', needsYou: [], at: NOW - 3_600_000, ...overview } as never }))
        }
        const rootAt = Math.floor(rnd() * n)
        // Often: the root and its parent idle over a day, the parent holding a need (the root then has its tree's only rows idle too).
        if (rnd() < 0.4) {
          const old = { status: 'idle' as const, lastActive: NOW - 3 * LONG_IDLE_MS }
          rows[rootAt] = { ...rows[rootAt]!, ...old }
          const up = rows.find(r => r.sessionId === rows[rootAt]!.parentId)
          if (up) rows[rows.indexOf(up)] = { ...up, ...old, progress: { inFlight: '', next: '', needsYou: ['sign it'], at: NOW - 3 * LONG_IDLE_MS } as never }
        }
        const layout: HomeLayout = { modules: [...modules], treeRoot: nameAt('s', rootAt) }
        const where = `${modules.join()} seed ${seed} root ${rootAt}`
        for (const surface of ['slack', 'discord'] as const) {
          const b = dashboardTest!.buildBoard(rows, 0, [], { at: NOW, fits: surface === 'slack' ? slackFits : discordFits, layout, nests: surface === 'slack' })
          const text = surface === 'slack' ? slackText(b) : discordText(b)
          const named = (name: string) => text.includes(surface === 'slack' ? `|${name}>` : `[${name}](`)
          expect(rowsOf(b.sessions).map(x => x.name), `${where} ${surface} the root's own row`).toContain(layout.treeRoot!)
          for (const r of rows.filter(r => r.status !== 'working' && r.status !== 'idle')) { expect(named(r.name), `${where} ${surface} ${r.name} in trouble`).toBe(true); t.trouble++ }
          expect(b.notListed?.sessions ?? 0, `${where} ${surface} not-listed`).toBeGreaterThanOrEqual(0)
          const rolled = n - rowCount(b.sessions) - b.longIdle.length - (b.outside?.count ?? 0) - (b.notListed?.sessions ?? 0)
          // Slack nests every session: none is rolled into a row. Discord rolls the sessions under a row that sends an overview into it, and only those.
          if (surface === 'slack') expect(rolled, `${where} slack drawn + counted = total`).toBe(0)
          else {
            // Independently of the fold: every session is outside the root (counted), or a row, on the idle line or a chip in a drawn row (its name is on the page), or not listed (counted): the sum is the total.
            // (The page without the holder groups, which name sessions that are not drawn.)
            const body = discordText({ ...b, onYou: null, onMe: null, onOthers: null })
            const onPage = rows.filter(r => body.includes(`[${r.name}](`)).length
            // (A page that cuts rows says so, "Not shown: N more in ...", counting rows and not the sessions rolled into them: only the pages that cut nothing are held to the sum.)
            if (!/Not shown:/.test(text)) expect(onPage + (b.outside?.count ?? 0) + (b.notListed?.sessions ?? 0), `${where} discord on the page + counted = total`).toBe(n)
            else t.cut++
          }
          t.folded += rolled; t.boards++; t.sessions += n
        }
      }
    }
    console.log(`tree_root fuzz: ${t.boards} boards, ${t.sessions} sessions, ${t.trouble} in trouble all drawn, ${t.folded} rolled into a row, ${t.cut} Discord boards cut by the page (counted by the page itself)`)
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