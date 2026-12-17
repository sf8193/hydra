import { describe, expect, test } from 'bun:test'
import type { APIEmbed } from 'discord.js'
import { discordHomePages, EMBED_LIMITS, HOME_COMMAND, MAX_PAGES, registerHomeCommand } from '../discord-home.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import type { HomeBoard } from '../../shared/home-board.js'

type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
type Recent = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[2][number]
const boardOf = (rows: Row[], recent: Recent[] = [], more = 0): HomeBoard => dashboardTest!.buildBoard(rows, more, recent)
const NAMES = ['lead', 'builder', 'reviewer', 'tester', 'writer', 'scout', 'fixer', 'porter', 'keeper', 'runner']
const url = (i: number) => `https://discord.com/channels/1350000000000000000/${1582166272206970952n + BigInt(i)}/${1582166310195036234n + BigInt(i)}`
/** A session as the board shows it, its progress fields as long as sessions write them. */
const row = (i: number): Row => ({
  name: `${NAMES[i % NAMES.length]}${i >= NAMES.length ? i : ''}`, sessionId: `s${i}`, emoji: '🧭', desc: `Discord /home command PR, part ${i} of the board work`,
  lastActive: 600_000 - 125 * 60_000, status: i % 3 ? 'working' : 'needs_you', actionable: false, url: url(i), oauthUrl: null,
  watches: [{ prUrl: `https://github.com/o/hydra/pull/${1150 + i}`, prNumber: 1150 + i, lastCheckStatus: 'pending' }] as Row['watches'],
  contextLinks: [], artifacts: [], sessionType: 'thread_owner', openNeed: true, now: 600_000,
  progress: {
    inFlight: `Writing the renderer tests for #${1150 + i}; the page packer keeps every row whole and under the embed limits`,
    next: 'Render a real sample, run every check-* gate and the three builds, then open the PR against main',
    needsYou: i % 4 === 0 ? ['Say whether the board should also answer in DMs (needs a global command)'] : [],
    at: 0,
  },
})
const recent = Array.from({ length: 5 }, (_, i) => ({ name: `old${i}`, desc: 'a finished review', duration: '41m', url: url(100 + i) }))
const board = (n: number, more = 0) => boardOf(Array.from({ length: n }, (_, i) => row(i)), recent, more)
const textOf = (pages: APIEmbed[][]) => pages.flat().map(e => e.description ?? '').join('\n\n')
const size = (e: APIEmbed) => (e.title?.length ?? 0) + (e.description?.length ?? 0)

function expectWithinLimits(pages: APIEmbed[][]): void {
  for (const page of pages) {
    expect(page.length).toBeLessThanOrEqual(EMBED_LIMITS.embeds)
    expect(page.reduce((n, e) => n + size(e), 0)).toBeLessThanOrEqual(EMBED_LIMITS.total)
    for (const e of page) expect(e.description?.length ?? 0).toBeLessThanOrEqual(EMBED_LIMITS.description)
  }
}

describe('the board as Discord markdown', () => {
  test('a row: its link in bold, the status as a label; the time is drawn in the reader\'s zone', () => {
    const pages = discordHomePages(boardOf([{ ...row(0), progress: undefined, watches: [] }]))
    const [first, footer] = pages[0]![0]!.description!.split('\n\n')
    expect(first).toBe(`🧭 **[lead](${url(0)})** — Discord /home command PR, part 0 of the board work · _2h 5m ago_ · \`●\u2002Needs you\``)
    expect(footer).toMatch(/^Updated <t:\d+:t>$/)
  })

  // Guards: session text quoting a ping. The board's text is model output, and nothing in it may become a Discord mention, markup or a link of its own.
  test('session text stays text: no user, role or channel mention, no @everyone or @here, no masked link, no markup', () => {
    const out = textOf(discordHomePages(boardOf([
      { ...row(0), desc: 'ping <@123> <@&456> <#789> @everyone @here [click](https://evil.test)' },
      { ...row(1), desc: 'a||b|| *bold* _it_ ~s~ `c`' },
    ])))
    expect(out).not.toMatch(/(?<!\\)<[@#]/)
    expect(out).not.toMatch(/@(everyone|here)/)
    expect(out).not.toMatch(/(?<!\\)\[click(?<!\\)\]/)
    expect(out).toContain('\\<@123\\> \\<@&456\\> \\<#789\\>')
    expect(out).toContain('a\\|\\|b\\|\\| \\*bold\\* \\_it\\_ \\~s\\~ \\`c\\`')
  })

  // Guards: a session's topic (its spawn prompt, often several lines) turning its row into a heading or a list.
  test('a description on several lines is one line in its row', () => {
    const text = textOf(discordHomePages(boardOf([{ ...row(0), desc: 'fix login\n# Plan\n- step\n> quote' }])))
    expect(text).toContain('— fix login # Plan - step \\> quote ·')
  })

  // Guards: a watched PR's title (written by its author) turning words bold.
  test("a PR title's own markup stays text", () => {
    const pages = discordHomePages(boardOf([{ ...row(0), progress: undefined, watches: [{ prUrl: 'https://github.com/o/r/pull/7', prNumber: 7, title: 'Fix a*b and c*d', lastCheckStatus: 'success' }] as Row['watches'] }]))
    expect(textOf(pages)).toContain('• [Fix a\\*b and c\\*d](https://github.com/o/r/pull/7) ✓')
  })

  test("a link's text is escaped, and its URL cannot close the link early", () => {
    const pages = discordHomePages(boardOf([{ ...row(0), progress: undefined, watches: [{ prUrl: 'https://x.test/a_(b)', prNumber: 1, title: '[pr] #1', lastCheckStatus: 'unknown' }] as Row['watches'] }]))
    expect(textOf(pages)).toContain('\n• [\\[pr\\] #1](https://x.test/a_(b%29)\n')
  })

  test('progress: PRs the session owns are linked, its CI marks on one line, its age last', () => {
    const text = textOf(discordHomePages(boardOf([row(0)])))
    expect(text).toContain('• ▶️ **In flight:** Writing the renderer tests for [#1150](https://github.com/o/hydra/pull/1150); the page packer')
    expect(text).toContain('\n⏳ [#1150](https://github.com/o/hydra/pull/1150)\n_updated 10m ago_')
  })
})

describe('discordHomePages: the board inside Discord\'s message limits', () => {
  test('thirty sessions with full progress fit in the pages, every row whole and in board order, the status as a label', () => {
    const thirty = board(30)
    const pages = discordHomePages(thirty)
    expect(pages.length).toBeLessThanOrEqual(MAX_PAGES)
    expectWithinLimits(pages)
    const text = textOf(pages)
    expect(text).not.toContain('more not shown')
    const order = thirty.sessions.map(s => text.indexOf(`**[${s.name}](${s.url})**`))
    expect(order).toHaveLength(30)
    expect(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1]!))).toBe(true)
    expect(text).toContain('`●\u2002Needs you`')
    expect(text).toContain('• ▶️ **In flight:** Writing the renderer tests for [#1150](https://github.com/o/hydra/pull/1150)')
    expect(pages[0]![0]!.title).toBe('Active Sessions (30)')
    expect(pages.flat().map(e => e.title).filter(Boolean)).toEqual(['Active Sessions (30)', 'Recent (5)'])
  })

  // Guards: one total that counted Recent rows and the footer as sessions, the board's update time lost on a full page, and the
  // sessions the board counted without a row left out of the count.
  test('what does not fit is counted by group, with the sessions the board only counted, the footer kept, and the pages stay inside the limits', () => {
    for (const maxPages of [1, MAX_PAGES]) {
      const pages = discordHomePages(board(150, 50), maxPages)
      expect(pages).toHaveLength(maxPages)
      expectWithinLimits(pages)
      const text = textOf(pages)
      expect(pages[0]![0]!.title).toBe('Active Sessions (200)')
      const shownActive = Array.from({ length: 150 }, (_, i) => text.includes(`**[${row(i).name}](${url(i)})**`)).filter(Boolean).length
      const shownRecent = recent.filter(r => text.includes(`[${r.name}](`)).length
      const counted = [`${200 - shownActive} more in Active Sessions`, 5 - shownRecent && `${5 - shownRecent} in Recent`].filter(Boolean)
      const last = pages.at(-1)!.at(-1)!.description!
      expect(last).toMatch(new RegExp(`_Not shown: ${counted.join(', ')}_\\n\\nUpdated <t:\\d+:t>$`))
    }
  })

  // Guards: the group's title put into the line raw, so a scoped board's session name could open italics or a mention in it.
  test('a title with markup in it is escaped in the line that counts what does not fit', () => {
    const scoped = board(150)
    scoped.title = "a_b *c* <@1>'s board"
    const last = discordHomePages(scoped, 1).at(-1)!.at(-1)!.description!
    expect(last).toContain('more in a\\_b \\*c\\* \\<@1\\>\'s board')
    expect(last).not.toContain('a_b')
  })

  test('a row too big for any embed is cut at a line, and the board still answers', () => {
    const huge = boardOf([row(0)])
    huge.sessions[0]!.description += ' ' + 'word '.repeat(900)  // 4,501 characters and more
    const pages = discordHomePages(huge)
    expectWithinLimits(pages)
    const first = pages[0]![0]!.description!
    expect(first.length).toBeLessThanOrEqual(EMBED_LIMITS.description)
    expect(first).toContain('…')
  })

  // Guards: a dozen sessions idle for days filling the board and pushing the live work down.
  test('sessions idle over a day are one group of linked names after the live rows, counted in the total', () => {
    const quiet = Array.from({ length: 12 }, (_, i) => ({ ...row(10 + i), progress: undefined, watches: [], status: 'idle' as const, lastActive: 600_000 - (2 + i) * 86_400_000 }))
    const pages = discordHomePages(boardOf([row(0), ...quiet]))
    const embeds = pages.flat()
    expect(embeds.map(e => e.title)).toEqual(['Active Sessions (13)', 'Idle over a day (12)'])
    expect(embeds[1]!.description).toStartWith(`[${quiet[0]!.name}](${url(10)}) · [${quiet[1]!.name}](${url(11)})`)
    expect(embeds[0]!.description).not.toContain(quiet[0]!.name)
  })

  // Guards: the idle line, dropped from a full page, counted as one session when it names many.
  test('an idle line that does not fit is counted as the sessions it names', () => {
    const quiet = Array.from({ length: 12 }, (_, i) => ({ ...row(200 + i), progress: undefined, watches: [], status: 'idle' as const, lastActive: -86_400_000 * 2 }))
    const pages = discordHomePages(boardOf([...Array.from({ length: 150 }, (_, i) => row(i)), ...quiet]), 1)
    expect(pages.flat().at(-1)!.description).toMatch(/_Not shown: \d+ more in Active Sessions, 12 in Idle over a day_/)
  })

  test('so many idle names that one row cannot hold them: the rest are counted', () => {
    const quiet = Array.from({ length: 200 }, (_, i) => ({ ...row(10 + i), progress: undefined, watches: [], status: 'idle' as const, lastActive: -86_400_000 * 2 }))
    const pages = discordHomePages(boardOf(quiet))
    expectWithinLimits(pages)
    const idle = pages.flat().find(e => e.title === 'Idle over a day (200)')!.description!
    expect(idle).toMatch(/ · \+\d+ more/)
  })

  test('an empty board says so', () => {
    const [embed] = discordHomePages(boardOf([]))[0]!
    expect(embed!.title).toBe('Active Sessions (0)')
    expect(embed!.description).toStartWith('_No sessions running._')
  })
})

test('the command offers scope: all', () => {
  expect(HOME_COMMAND.name).toBe('home')
  expect(JSON.stringify(HOME_COMMAND.options)).toContain('"value":"all"')
})

describe('registerHomeCommand: /home in the guilds an operator is in, created only when missing or changed', () => {
  type Cmd = { name: string; description: string; options: unknown[]; edit: (d: unknown) => Promise<void>; integrationTypes?: number[]; contexts?: number[] }
  const calls: string[] = []
  // What Discord returns: options in discord.js's own shape, and the fields Discord fills in itself.
  const ours = (over: Partial<Cmd> = {}): Cmd => ({
    name: 'home', description: HOME_COMMAND.description,
    options: [{ type: 3, name: 'scope', description: (HOME_COMMAND.options![0] as { description: string }).description, required: false, choices: [{ name: 'all', value: 'all' }] }],
    integrationTypes: [0], contexts: [0, 1, 2],
    edit: async () => { calls.push('edit') }, ...over,
  })
  const guild = (name: string, opts: { member?: boolean; commands?: Cmd[]; fails?: boolean }) => ({
    id: name, name,
    members: { fetch: async (id: string) => { if (opts.member === false || id !== 'op') throw new Error('Unknown Member'); return { id } } },
    commands: {
      fetch: async () => { if (opts.fails) throw new Error('Missing Access'); return opts.commands ?? [] },
      create: async () => { calls.push(`create ${name}`) },
    },
  })
  const client = (...guilds: ReturnType<typeof guild>[]) => ({ guilds: { cache: new Map(guilds.map(g => [g.id, g])) } }) as never

  test('missing: created; the same as ours (whatever Discord adds): left alone; changed: edited', async () => {
    calls.length = 0
    expect(await registerHomeCommand(client(guild('a', {}), guild('b', { commands: [ours()] }), guild('c', { commands: [ours({ description: 'old' })] })), ['op'])).toEqual(['a', 'b', 'c'])
    expect(calls).toEqual(['create a', 'edit'])
  })

  test("a guild Discord refuses is logged and the next still registers; a guild without an operator is skipped; no operator, no guild", async () => {
    calls.length = 0
    expect(await registerHomeCommand(client(guild('a', { fails: true }), guild('b', { member: false }), guild('c', {})), ['op'])).toEqual(['c'])
    expect(calls).toEqual(['create c'])
    expect(await registerHomeCommand(client(guild('d', {})), [])).toEqual([])
  })
})

describe('a session\'s overview on the Discord board', () => {
  const thread = (i: number) => url(50 + i)
  const overview = { headline: '3 open: 1 on you, 1 on me — BANK-1 <first> *now*', groups: [
    { label: 'On you', items: [{ text: 'BANK-1 · approve the refund', url: 'https://linear.app/x/issue/BANK-1' }] },
    { label: 'On me', items: [{ text: 'BANK-2 · reconcile the ledger', url: 'https://linear.app/x/issue/BANK-2', thread: thread(7) }] },
    { label: 'On ops', items: [{ text: 'BANK-3 · wait for the bank [x](https://evil.test)' }] },
  ] }
  const withOverview = (o: typeof overview | Record<string, unknown>): Row => ({ ...row(1), watches: [], progress: { ...row(1).progress!, overview: o as never } })

  // Guards: the overview's look as the operator reads it, and its text becoming markup or a link of its own.
  test('golden: headline, labels, linked items, the worker\'s thread bare beneath; the fields still follow', () => {
    const [first] = discordHomePages(boardOf([withOverview(overview)]))[0]![0]!.description!.split('\n\n')
    expect(first).toBe([
      `🧭 **[builder](${url(1)})** — Discord /home command PR, part 1 of the board work · _2h 5m ago_ · \`◑\u2002Working\``,
      '**3 open: 1 on you, 1 on me — BANK-1 \\<first\\> \\*now\\***',
      '__On you__',
      '• [BANK-1 · approve the refund](https://linear.app/x/issue/BANK-1)',
      '__On me__',
      '• [BANK-2 · reconcile the ledger](https://linear.app/x/issue/BANK-2)',
      thread(7),
      '__On ops__',
      '• BANK-3 · wait for the bank \\[x\\](https://evil.test)',
      '• ▶️ **In flight:** Writing the renderer tests for #1151; the page packer keeps every row whole and under the embed limits',
      '• ⏭️ **Next:** Render a real sample, run every check-\\* gate and the three builds, then open the PR against main',
      '_updated 10m ago_',
    ].join('\n'))
  })

  // Guards: an overview taller than a row overflowing the embed, or being cut mid-link, or cut without saying so.
  test('too tall for a row: items come off the last groups, and the row says how many', () => {
    const big = { headline: 'many cases', groups: ['On you', 'On me', 'On ops', 'Later'].map(label => ({ label, items: Array.from({ length: 8 }, (_, i) => ({ text: `${label} case ${i} ${'word '.repeat(30).trim()}`, url: `https://linear.app/x/issue/C-${i}`, thread: thread(i) })) })) }
    const pages = discordHomePages(boardOf([withOverview(big)]))
    expectWithinLimits(pages)
    const text = textOf(pages)
    expect(text).toMatch(/\n_\+\d+ more_\n/)
    const shown = (text.match(/\n• \[/g) ?? []).length
    expect(shown + Number(/_\+(\d+) more_/.exec(text)![1])).toBe(32)
    expect(text).toContain('__On you__')
    expect(text).not.toContain('__Later__')
    expect(text.split('\n').filter(l => l.startsWith('• [')).every(l => /\]\(https:\/\/linear\.app\/x\/issue\/C-\d\)$/.test(l))).toBe(true)
  })

  // Guards: an overview with no groups (a headline alone) or none at all changing a row that has none.
  test('a headline alone is one line; no overview leaves the row as it was', () => {
    const [first] = discordHomePages(boardOf([withOverview({ headline: 'all quiet', groups: [] })]))[0]![0]!.description!.split('\n\n')
    expect(first!.split('\n')[1]).toBe('**all quiet**')
    const plain = discordHomePages(boardOf([{ ...row(1), watches: [] }]))[0]![0]!.description!
    expect(plain).not.toContain('__')
  })
})
