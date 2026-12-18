import { describe, expect, test } from 'bun:test'
import { onYouFits, slackHomeBlocks } from '../slack-home.js'
import { cachePrTitle, cacheSlackChannel, cacheSlackThread } from '../../infra/artifacts.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { CASES, NOW } from './fixtures/home-board-cases.js'
import golden from './fixtures/slack-home.golden.json'

const TAB_ROWS = 25

// Guards: an unmeant change to what the Slack Home tab shows. slack-home.golden.json is the tab for each case, byte for byte. It was
// first what the dashboard wrote at 8221e9ef, before the board model; it changed on purpose once since, when each status came to mean
// something (Needs you, Working, Idle in that order, ages since last activity, a day's idle folded to one line, Linear and Slack links
// by key and channel, Recent rows cut at a word with no model or unknown duration). Change it only as deliberately.
describe('the Slack Home tab, drawn from the board, is the golden tab', () => {
  cacheSlackChannel('C0NAMED', 'ops-desk')
  for (const c of CASES) {
    test(c.name, () => {
      const board = dashboardTest!.buildBoard(c.sessions.slice(0, TAB_ROWS) as never, Math.max(0, c.sessions.length - TAB_ROWS), c.recent, { title: c.opts?.title, scope: c.opts ? { own: c.opts.first } : undefined, at: NOW, fits: onYouFits })
      expect(JSON.stringify(slackHomeBlocks(board), null, 1)).toBe(JSON.stringify((golden as Record<string, unknown>)[c.name], null, 1))
    })
  }
})

// Guards: the Discord board's 12-17 fixes missing from the tab: links on a line under the bullet, a thread named otherwise than "thread", an age on every item,
// the header (and its status button) of the session the title names, and a title counting it.
test('an overview item is one line with its links last, a wait is marked only past a day, the own row has no header section and the title counts the others', () => {
  const c = CASES.find(x => x.name.startsWith('an overview item that has waited'))!
  const blocks = slackHomeBlocks(dashboardTest!.buildBoard(c.sessions as never, 0, c.recent, { title: c.opts?.title, scope: { own: c.opts!.first }, at: NOW, fits: onYouFits }))
  const header = blocks.find(b => b.type === 'header') as { text: { text: string } }
  expect(header.text.text).toBe("s0name's board")   // a scoped title carries no count
  const sections = blocks.flatMap(b => b.type === 'section' ? [b.text.text] : [])
  expect(sections.filter(t => t.includes('*<'))).toHaveLength(1)   // only the child's row opens with a header
  const items = (blocks.find(b => b.type === 'context') as { elements: { text: string }[] }).elements[0]!.text.split('\n').filter(l => l.startsWith('•'))
  expect(items.map(l => l.replace(/<[^|>]+\|([^>]+)>/g, '[$1]'))).toEqual([
    '• *BANK-3* · cancel the wire · ⚠ 3d',
    '• [BANK-2] · merge the other fix · ⚠ 1d · [PR #13]',
    '• [BANK-1] · merge the fix · [PR #12] · [thread]',
  ])   // oldest first: the order is the board's (since ?? seen), not the order sent
})

// Guards: the top On you (scoped boards list past a day) and a row's Needs you drawing a long wait another way, or a short one at all.
test('a need waiting over a day reads "⚠ 3d" in the top On you and in its row; one under a day has no age', () => {
  const [row] = CASES.find(c => c.name === 'one plain row')!.sessions
  const asks = (id: string, ago: number) => ({ ...row!, name: id, sessionId: id, now: 10 * 86_400_000, progress: { inFlight: 'x', next: 'y', needsYou: [`pick ${id}`], at: 10 * 86_400_000 - ago } })
  const board = dashboardTest!.buildBoard([asks('a', 1000), asks('b', 3 * 86_400_000 + 1000), asks('c', 3_600_000)] as never, 0, [], { at: 10 * 86_400_000, scope: { own: 'a' }, title: "a's board", fits: onYouFits })
  const text = JSON.stringify(slackHomeBlocks(board))
  expect(text).toContain('pick b · ⚠ 3d')
  expect(text).not.toMatch(/pick [ac] ·/)
})

// Guards: the dropped own header having been the only place a blocked own session's status was drawn; an item's own url drawn again as a link.
test('the own row keeps a section (and its button) only for a status nothing else on it says; a link equal to the item\'s url is not repeated', () => {
  const [row] = CASES.find(c => c.name === 'one plain row')!.sessions
  const item = { key: 'K-1', url: 'https://linear.app/x/issue/K-1', move: 'm', holder: 'you', since: 0, seen: 0, links: ['https://linear.app/x/issue/K-1', 'https://github.com/o/r/pull/9'] }
  const own = (status: string) => ({ ...row!, status, progress: { inFlight: 'a', next: 'b', needsYou: [], at: 0, overview: { at: 0, items: [item] } } })
  const blocks = (status: string) => slackHomeBlocks(dashboardTest!.buildBoard([own(status)] as never, 0, [], { at: NOW, scope: { own: row!.sessionId }, title: 'x board', fits: onYouFits }))
  const sectionsOf = (status: string) => blocks(status).flatMap(b => b.type === 'section' && b.accessory ? [b.text.text] : [])
  for (const quiet of ['working', 'idle', 'needs_you']) expect(sectionsOf(quiet)).toEqual([])
  expect(sectionsOf('login_required')).toEqual(['*Login needed*'])
  const text = (blocks('working').find(b => b.type === 'context') as { elements: { text: string }[] }).elements[0]!.text
  expect(text).toContain('• <https://linear.app/x/issue/K-1|K-1> · m · <https://github.com/o/r/pull/9|PR #9>')
  expect(text.match(/linear\.app\/x\/issue\/K-1/g)).toHaveLength(1)
})

// Guards: a label's own `<`, `>` or `&` ending its link early or showing as an entity, and its `*`, `~` or backticks opening markup.
// The one change from the old dashboard, which put labels into links as they were: every label is now escaped like the rest of the text.
test('every label is escaped: a PR title, an artifact label, a thread summary, a channel name', () => {
  const thread = 'https://acme.slack.com/archives/C0HOST/p1786503000000100'
  cachePrTitle('https://github.com/o/r/pull/8', 'Ship *a* & <b> ~now~')
  cacheSlackThread(thread, 'lunch <today> & `later`')
  const [row] = CASES.find(c => c.name === 'one plain row')!.sessions
  const board = dashboardTest!.buildBoard([{
    ...row!,
    watches: [{ prUrl: 'https://github.com/o/r/pull/7', prNumber: 7, title: 'Fix <b> & `code` | pipe > end', lastCheckStatus: 'success' }],
    artifacts: ['https://github.com/o/r/pull/8'],
    contextLinks: [thread, 'slack:channel:C0HOST:a<b>&c'],
  }] as never, 0, [], { at: NOW, fits: onYouFits })
  const context = slackHomeBlocks(board).find(b => b.type === 'context') as { elements: { text: string }[] }
  expect(context.elements[0]!.text.split('\n')).toEqual([
    '• <https://github.com/o/r/pull/7|Fix &lt;b&gt; &amp; code | pipe &gt; end> ✓',
    '• 📎 <https://github.com/o/r/pull/8|Ship a &amp; &lt;b&gt; now>',
    `• 🔗 <${thread}|lunch &lt;today&gt; &amp; later>`,
    '• 🔗 <#C0HOST|a&lt;b&gt;&amp;c>',
  ])
})

// Guards: a long idle line past Slack's 3000 characters for one context element, which makes Slack refuse the whole tab.
test('so many idle names that one context element cannot hold them: the rest are counted, and it stays inside the limit', () => {
  const [row] = CASES.find(c => c.name === 'one plain row')!.sessions
  const quiet = Array.from({ length: 60 }, (_, i) => ({ ...row!, name: `quiet${i}`, sessionId: `q${i}`, status: 'idle', lastActive: -3 * 86_400_000,
    url: `https://acme.slack.com/archives/C0LONGCHANNEL/p17865030000${String(i).padStart(5, '0')}?thread_ts=1786502966.648539&cid=C0LONGCHANNEL` }))
  const blocks = slackHomeBlocks(dashboardTest!.buildBoard(quiet as never, 0, [], { at: NOW, fits: onYouFits }))
  const line = blocks.flatMap(b => b.type === 'context' ? b.elements.map(e => e.text) : []).find(t => t.startsWith('_Idle over a day (60):_'))!
  expect(line.length).toBeLessThanOrEqual(3000)
  expect(line).toMatch(/, \+\d+ more$/)
  expect(line).toContain('|quiet0>')
})

// Guards: Slack refusing the whole tab for a header past 150 characters or a section past 3000, which a long scoped title, a long session name or many needs would make.
describe('the limits Slack puts on the tab\'s own text', () => {
  const [row] = CASES.find(c => c.name === 'one plain row')!.sessions
  const sections = (blocks: ReturnType<typeof slackHomeBlocks>) => blocks.flatMap(b => b.type === 'section' ? [b.text.text] : [])

  test('a header is cut at 150 characters; a row\'s section at 3000', () => {
    const board = dashboardTest!.buildBoard([{ ...row!, name: 'n'.repeat(3500) }] as never, 0, [], { at: NOW, title: 't'.repeat(400), fits: onYouFits })
    const blocks = slackHomeBlocks(board)
    for (const b of blocks) if (b.type === 'header') expect(b.text.text.length).toBeLessThanOrEqual(150)
    for (const t of sections(blocks)) expect(t.length).toBeLessThanOrEqual(3000)
    // Cut before escaping, so the row's link and entities are whole.
    const rowSection = sections(blocks).find(t => t.includes('nnnn'))!
    expect(rowSection).toMatch(/^\S+ \*<[^<>|]+\|n{100}>\* — .* · _[^_]+_$/)
  })

  // Guards: a header counting sessions the tab has no row for (the idle line and "more not shown" say their own counts).
  test('the header counts the rows drawn, not the sessions the board counted without one', () => {
    const live = Array.from({ length: 3 }, (_, i) => ({ ...row!, name: `l${i}`, sessionId: `l${i}` }))
    const idle = Array.from({ length: 2 }, (_, i) => ({ ...row!, name: `i${i}`, sessionId: `i${i}`, status: 'idle', lastActive: NOW - 3 * 86_400_000, now: NOW }))
    const blocks = slackHomeBlocks(dashboardTest!.buildBoard([...live, ...idle] as never, 4, [], { at: NOW, fits: onYouFits }))
    expect(blocks.find(b => b.type === 'header')).toMatchObject({ text: { text: 'Active Sessions (3)' } })
  })

  // Guards: the tab past Slack's 100 blocks once the board-wide On you, the idle line and the count line are in it.
  test('the fullest tab (25 rows, idle line, more line, 5 recent) stays at 91 blocks', () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({ ...row!, name: `s${i}`, sessionId: `s${i}`, progress: { inFlight: 'a', next: 'b', needsYou: [], at: NOW } }))
    const idle = Array.from({ length: 3 }, (_, i) => ({ ...row!, name: `i${i}`, sessionId: `i${i}`, status: 'idle', lastActive: NOW - 3 * 86_400_000, now: NOW }))
    const recent = Array.from({ length: 5 }, (_, i) => ({ name: `old${i}`, desc: 'done', duration: '1m', url: 'https://a.b' }))
    const blocks = slackHomeBlocks(dashboardTest!.buildBoard([...rows, ...idle] as never, 4, recent, { at: NOW, fits: onYouFits }))
    expect(blocks).toHaveLength(91)
  })

  // Guards: a row leaving out an On you line the section had no room to draw (the top block cut by the gateway's own measure, the rows told by the board): a row draws its item only when the top block does not.
  test('On you at the field limits: fewer than ten lines fit, and a row draws the items the top could not list', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ ...row!, name: `session-${i}-${'n'.repeat(80)}`, sessionId: `s${i}`, now: NOW,
      progress: { inFlight: 'a', next: 'b', needsYou: [], at: NOW, overview: { at: NOW - i, items: [{ key: `CASE-${i}`, url: `https://linear.app/x/issue/CASE-${i}`, move: 'm'.repeat(i % 2 ? 60 : 200), holder: 'you' as const, seen: NOW - i * 1000, links: ['https://a.b/1', 'https://a.b/2'] }] } } }))
    const board = dashboardTest!.buildBoard(rows as never, 0, [], { at: NOW, fits: onYouFits })
    const drawn = board.onYou!.needs.length
    expect(drawn).toBeLessThan(10)
    expect(drawn).toBeGreaterThan(0)
    const [top] = sections(slackHomeBlocks(board))
    expect(top!.split('\n').filter(l => l.startsWith('•'))).toHaveLength(drawn)
    expect(top!.length).toBeLessThanOrEqual(3000)
    expect(top!.split('\n')[0]).toBe('*🫵 10 on you*')
    expect(top!.split('\n').at(-1)).toBe(`_+${10 - drawn} more_`)
    // The rows of the listed items draw no group (the headline counts them); the others draw their item.
    expect(board.sessions.filter(s => !s.progress?.overview?.groups.length).length).toBe(drawn)
    expect(board.sessions.filter(s => s.progress?.overview?.groups[0]?.items.length).length).toBe(10 - drawn)
  })

  // Guards: the board-wide On you listing a need twice, out of order, or past what one section holds without saying so.
  test('the board-wide On you: how many, oldest first, cut to one section with the rest counted', () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ ...row!, name: `s${i}`, sessionId: `s${i}`, openLines: true, now: NOW,
      progress: { inFlight: 'a', next: 'b', needsYou: [`need ${i} ${'word '.repeat(40).trim()}`], at: NOW - (i + 1) * 60_000 } }))
    const [top] = sections(slackHomeBlocks(dashboardTest!.buildBoard(rows as never, 0, [], { at: NOW, fits: onYouFits })))
    const lines = top!.split('\n')
    expect(lines[0]).toBe('*🫵 12 on you*')
    expect(top!.length).toBeLessThanOrEqual(3000)
    expect(lines.at(-1)).toMatch(/^_\+\d+ more_$/)
    expect(lines[1]).toContain('|s11>')   // a session's name over its run, once
    expect(lines[2]).toContain('need 11')
    expect(lines[4]).toContain('need 10')
  })

  // Guards: a session's own board naming it on each line of its block; the heading counting fewer than the lines and folds below it; a need waiting for days heading the block of every session.
  test('On you: a session\'s own lines do not name it; older needs are one closing line and counted in the heading', () => {
    const day = 24 * 3_600_000
    const asking = (id: string, at: number, text: string) => ({ ...row!, name: id, sessionId: id, openLines: true, now: NOW, progress: { inFlight: 'a', next: 'b', needsYou: [text], at } })
    const rows = [asking('own', NOW - 1000, 'pick one'), asking('kid', NOW - 2000, 'sign it'), asking('stale', NOW - 3 * day, 'old one')]
    const lines = (opts: object) => sections(slackHomeBlocks(dashboardTest!.buildBoard(rows as never, 0, [], { at: NOW, fits: onYouFits, ...opts })))[0]!.split('\n')
    const scoped = lines({ scope: { own: 'own' } })
    expect(scoped[0]).toBe('*🫵 3 on you*')
    // The board's own lines first, unnamed; then each other session's run under its name once, the oldest first (and a scoped board folds nothing).
    expect(scoped.slice(1).map(l => l.startsWith('• ') ? '•' : l.startsWith('*<') ? 'name' : l)).toEqual(['•', 'name', '•', 'name', '•'])
    expect(scoped[1]).toContain('pick one')
    const all = lines({})
    expect(all[0]).toBe('*🫵 3 on you*')
    expect(all.at(-1)).toBe('_+1 older_')
    expect(all.filter(l => l.startsWith('• '))).toHaveLength(2)
  })

  test('nothing waiting: the block says so', () => {
    const [top] = sections(slackHomeBlocks(dashboardTest!.buildBoard([row] as never, 0, [], { at: NOW, fits: onYouFits })))
    expect(top).toBe('*🫵 nothing on you*')
  })
})

// Guards: "Active Sessions (0)" drawn over nothing when every live session is idle over a day and the idle line follows.
test('a board with no row to draw has no sessions header', () => {
  const idle = { ...CASES.find(c => c.sessions.length)!.sessions[0]!, status: 'idle', lastActive: 0, now: 3 * 86_400_000, progress: undefined, openLines: false }
  const blocks = slackHomeBlocks(dashboardTest!.buildBoard([idle] as never, 0, [], { at: 3 * 86_400_000, fits: onYouFits }))
  expect(blocks.filter(b => b.type === 'header')).toEqual([])
  expect(JSON.stringify(blocks)).toContain('Idle over a day')
})

// Guards: the label lost from the item line on Slack, or a line with no label drawn differently.
test('an item\'s label is drawn as a tag after its name; none sent, the line is as before', () => {
  const [row] = CASES.find(c => c.name === 'one plain row')!.sessions
  const text = (item: Record<string, unknown>) => {
    const own = { ...row!, progress: { inFlight: 'a', next: 'b', needsYou: [], at: 0, overview: { at: 0, items: [{ move: 'm', holder: 'me', since: 0, seen: 0, ...item }] } } }
    const blocks = slackHomeBlocks(dashboardTest!.buildBoard([own] as never, 0, [], { at: NOW, scope: { own: row!.sessionId }, title: 'x board', fits: onYouFits }))
    return (blocks.find(b => b.type === 'context') as { elements: { text: string }[] }).elements[0]!.text
  }
  expect(text({ key: 'K-1', name: 'Stuck wire', label: 'cause fixed · impact restoring' })).toContain('• *K-1* Stuck wire `cause fixed · impact restoring` · m')
  expect(text({ key: 'K-1', name: 'Stuck wire' })).toContain('• *K-1* Stuck wire · m')
  expect(text({ key: 'K-1' })).not.toContain('`')
})

// Guards: a label's own `<`, `>` or `&` breaking a link or mentioning the channel (`<!here>`), and its backtick ending the code tag early: the label is escaped like the rest of the line, in the row's item line and in the top On you.
test('an item\'s label is escaped in its tag: no entity, mention or closing backtick gets out, in the row and in the top On you', () => {
  const [row] = CASES.find(c => c.name === 'one plain row')!.sessions
  const hostile = 'p95 <2s & a>b <!here> `x` *y*'
  const tag = '`p95 &lt;2s &amp; a&gt;b &lt;!here&gt; x y`'
  const own = { ...row!, progress: { inFlight: 'a', next: 'b', needsYou: [], at: 0, overview: { at: 0, items: [{ key: 'K-1', name: 'Stuck wire', label: hostile, move: 'm', holder: 'you', since: NOW - 1000, seen: NOW - 1000 }] } } }
  const textOf = (blocks: ReturnType<typeof slackHomeBlocks>, type: 'section' | 'context') => (blocks.find(b => b.type === type) as { text?: { text: string }; elements?: { text: string }[] })
  const scoped = slackHomeBlocks(dashboardTest!.buildBoard([own] as never, 0, [], { at: NOW, scope: { own: row!.sessionId }, title: 'x board', fits: onYouFits }))
  expect((textOf(scoped, 'context').elements![0]!.text)).toContain(`• *K-1* Stuck wire ${tag} · m`)
  // The top block of the all-sessions board (no scope): the line is a need, not an item of a row.
  const top = slackHomeBlocks(dashboardTest!.buildBoard([own] as never, 0, [], { at: NOW, fits: onYouFits }))
  const first = (top[0] as { text: { text: string } }).text.text
  expect(first).toContain(`• K-1 Stuck wire ${tag} · m`)
  expect(first).not.toContain('<!here>')
  // No label sent: the top line is as before.
  const bare = { ...own, progress: { ...own.progress, overview: { at: 0, items: [{ key: 'K-1', name: 'Stuck wire', move: 'm', holder: 'you', since: NOW - 1000, seen: NOW - 1000 }] } } }
  expect(((slackHomeBlocks(dashboardTest!.buildBoard([bare] as never, 0, [], { at: NOW, fits: onYouFits }))[0] as { text: { text: string } }).text.text)).toContain('• K-1 Stuck wire · m')
})
