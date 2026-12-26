import { describe, expect, test } from 'bun:test'
import * as discord from 'discord.js'
import type { APIEmbed } from 'discord.js'
import { discordHomePages, EMBED_LIMITS, homeCommands, MAX_PAGES, onYouFits, registerHomeCommand } from '../discord-home.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { DiscordGateway } from '../discord.js'
import { UNIVERSAL_TOOLS } from '../../shared/tool-definitions.js'
import { HOME_STATUSES, inTrouble, type HomeBoard } from '../../shared/home-board.js'
import { NEEDS_LAYOUT } from '../../shared/home-layout.js'
import { homeStatusName } from '../../infra/home-status.js'

type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
type Recent = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[2][number]
const boardOf = (rows: Row[], recent: Recent[] = [], more = 0): HomeBoard => dashboardTest!.buildBoard(rows, more, recent, { at: 600_000, fits: onYouFits })
const NAMES = ['lead', 'builder', 'reviewer', 'tester', 'writer', 'scout', 'fixer', 'porter', 'keeper', 'runner']
const url = (i: number) => `https://discord.com/channels/1350000000000000000/${1582166272206970952n + BigInt(i)}/${1582166310195036234n + BigInt(i)}`
/** A session as the board shows it, its progress fields as long as sessions write them. */
const row = (i: number): Row => ({
  name: `${NAMES[i % NAMES.length]}${i >= NAMES.length ? i : ''}`, sessionId: `s${i}`, emoji: '🧭', desc: `Discord /home command PR, part ${i} of the board work`,
  lastActive: 600_000 - 125 * 60_000, status: i % 3 ? 'working' : 'needs_you', actionable: false, url: url(i), oauthUrl: null,
  watches: [{ prUrl: `https://github.com/o/hydra/pull/${1150 + i}`, prNumber: 1150 + i, lastCheckStatus: 'pending' }] as Row['watches'],
  contextLinks: [], artifacts: [], sessionType: 'thread_owner', openLines: true, now: 600_000,
  progress: {
    inFlight: `Writing the renderer tests for #${1150 + i}; the page packer keeps every row whole and under the embed limits`,
    next: 'Render a real sample, run every check-* gate and the three builds, then open the PR against main',
    needsYou: i % 4 === 0 ? ['Say whether the board should also answer in DMs (needs a global command)'] : [],
    at: 0,
  },
})
const recent = Array.from({ length: 5 }, (_, i) => ({ name: `old${i}`, desc: 'a finished review', duration: '41m', url: url(100 + i) }))
const board = (n: number, more = 0) => boardOf(Array.from({ length: n }, (_, i) => row(i)), recent, more)
/** The board is one card: its modules are `## Title` headings over their rows. A module is its title and the text under it (the last carries the count of what did not fit, then the footer). */
type Module = { title?: string; description: string }
const modulesOf = (pages: APIEmbed[][]): Module[] => pages.flat().map(e => e.description ?? '').join('\n\n').split(/\n\n(?=## )/).map(m => m.startsWith('## ') ? { title: m.slice(3, m.includes('\n') ? m.indexOf('\n') : undefined), description: m.includes('\n') ? m.slice(m.indexOf('\n') + 1) : '' } : { description: m })
/** The text of the first module: the top On you. */
const topOf = (pages: APIEmbed[][]) => modulesOf(pages)[0]!.description
const titlesOf = (pages: APIEmbed[][]) => modulesOf(pages).flatMap(m => m.title ? [m.title] : [])
const HOLDER_TITLE = /^(🫵|🤖|🤼)/
/** The first module that is not a holder group: the sessions. */
const sessionsEmbed = (pages: APIEmbed[][]): Module => modulesOf(pages).find(m => !HOLDER_TITLE.test(m.title ?? ''))!
/** The board's text without its On you, On me and On others modules (whose lines name sessions too). */
const textOf = (pages: APIEmbed[][]) => modulesOf(pages).filter(m => !HOLDER_TITLE.test(m.title ?? '')).map(m => m.description).join('\n\n')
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
    const [first, footer] = sessionsEmbed(pages).description!.split('\n\n')
    expect(first).toBe(`🧭 **[lead](${url(0)})** — Discord /home command PR, part 0 of the board work · _2h 5m ago_ · Needs you`)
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
    expect(textOf(pages)).toContain('[Fix a\\*b and c\\*d](https://github.com/o/r/pull/7) ✓')
  })

  test("a link's text is escaped, and its URL cannot close the link early", () => {
    const pages = discordHomePages(boardOf([{ ...row(0), progress: undefined, watches: [{ prUrl: 'https://x.test/a_(b)', prNumber: 1, title: '[pr] #1', lastCheckStatus: 'unknown' }] as Row['watches'] }]))
    expect(textOf(pages)).toContain('\n[\\[pr\\] #1](https://x.test/a_(b%29)\n')
  })

  test('progress: PRs the session owns are linked, its CI marks on one line, its age last', () => {
    const text = textOf(discordHomePages(boardOf([row(0)])))
    expect(text).toContain('\n- Writing the renderer tests for [#1150](https://github.com/o/hydra/pull/1150); the page packer')
    expect(text).toContain('\nPRs: ⏳ [#1150](https://github.com/o/hydra/pull/1150)')   // labelled, the mark said once at the foot
    expect(text).toContain('_⏳ checks running_')
  })
})

describe('one card: the whole board is one embed, split only where Discord forces it, and then between modules', () => {
  test('a board that fits is one embed, every module a heading in it', () => {
    for (const n of [1, 2, 3]) {
      const pages = discordHomePages(board(n))
      expect(pages.flat()).toHaveLength(1)
      expect(titlesOf(pages)).toEqual(['🫵 On you · 1', `Active Sessions (${n})`, 'Recent (5)'])
      expect(pages[0]![0]!.title).toBeUndefined()   // no embed title: the modules are headings in the description
    }
  })

  // Guards: a module cut across two embeds when it would have fit one of its own.
  test('when it does not fit one embed it is split between modules: each embed after the first starts at a module heading, and no module that fits whole is cut', () => {
    for (const n of [7, 8]) {
      const pages = discordHomePages(board(n))
      expectWithinLimits(pages)
      const embeds = pages.flat()
      expect(embeds.length).toBeGreaterThan(1)
      for (const e of embeds) expect(e.description).toStartWith('## ')
      expect(titlesOf(pages)).toEqual([expect.stringMatching(/^🫵 /), `Active Sessions (${n})`, 'Recent (5)'])
      // Every module is in whole: the last session of the board and the last Recent line are both there.
      expect(textOf(pages)).toContain(`**[${row(n - 1).name}](${url(n - 1)})**`)
      expect(textOf(pages)).toContain(`[old4](${url(104)})`)
    }
  })

  // Guards: a module longer than an embed having nowhere to go.
  test('a module longer than a whole embed goes on into the next, its heading there saying so', () => {
    const pages = discordHomePages(board(12))
    expect(pages.flat().length).toBeGreaterThan(1)
    const titles = titlesOf(pages).filter(t => t.startsWith('Active Sessions'))
    expect(titles[0]).toBe('Active Sessions (12)')
    expect(titles.slice(1).every(t => t === 'Active Sessions (cont.)')).toBe(true)
    expect(titles.length).toBeGreaterThan(1)
  })
})

describe('a status is said only when the session is in trouble', () => {
  const line = (status: Row['status'], over: Partial<Row> = {}) => textOf(discordHomePages(boardOf([{ ...row(0), progress: undefined, watches: [], status, ...over }]))).split('\n')[0]!
  // Guards: "Working" or "Idle" over every row, which the operator reads as noise, and a word the session is not in.
  test('Working and Idle say nothing; Needs you, Blocked, a login and the rest say it', () => {
    for (const quiet of ['working', 'idle'] as const) expect(line(quiet)).toEndWith('_2h 5m ago_')
    for (const [status, word] of [['needs_you', 'Needs you'], ['blocked', 'Blocked'], ['login_required', 'Login needed'], ['disconnected', 'Disconnected']] as const) expect(line(status)).toEndWith(`_2h 5m ago_ · ${word}`)
  })

  test('the words drawn are exactly the ones inTrouble names, for every status', () => {
    for (const status of HOME_STATUSES) expect([status, line(status).includes(' · ' + homeStatusName(status))]).toEqual([status, inTrouble(status)])
  })
})

describe('no count line over a row: the modules already say what is on whom', () => {
  test('a row with an overview says what it is on and has no "N on you · N on me" line, whether or not the top lists its items', () => {
    const overview = { at: 0, lead: 'BANK-1 first', items: [
      { key: 'BANK-1', move: 'approve', holder: 'you' as const, since: 120_000, seen: 1 },
      { key: 'BANK-2', move: 'reconcile', holder: 'me' as const, since: 240_000, seen: 1 },
      { key: 'BANK-3', move: 'wait', holder: { external: 'bank' }, since: 360_000, seen: 1 },
    ] }
    const withOverview = { ...row(1), watches: [], progress: { ...row(1).progress!, needsYou: [], overview } } as Row
    for (const rows of [[withOverview], [withOverview, { ...row(2), progress: undefined, watches: [] }]]) {
      const text = discordHomePages(boardOf(rows)).flat().map(e => e.description).join('\n')
      expect(text).not.toMatch(/\*\*\d+ on you|in the blocks above/)
      expect(text).toContain('- Writing the renderer tests')   // every item is listed in the holder groups, so the row draws none: it keeps its turn line, and is never left with nothing to say
    }
  })
})

describe('the PR strip says what it is, and what a mark means is said once at the foot', () => {
  const watched = (...checks: string[]): Row => ({ ...row(0), watches: checks.map((c, i) => ({ prUrl: `https://github.com/o/hydra/pull/${1190 - i}`, prNumber: 1190 - i, lastCheckStatus: c })) as Row['watches'] })
  const strip = (r: Row) => textOf(discordHomePages(boardOf([r]))).split('\n').find(l => l.includes('#1190'))
  // Guards: the line of marks and numbers under a row with nothing to say what it is.
  test('it starts with "PRs:" and the marks of the checks are explained in the footer, only the ones drawn', () => {
    const text = (...checks: string[]) => discordHomePages(boardOf([watched(...checks)])).flat().map(e => e.description).join('\n')
    expect(strip(watched('success', 'success', 'pending'))).toStartWith('PRs: ✓ [#1190]')
    expect(text('success', 'success', 'pending')).toContain('\n_✓ checks passed · ⏳ checks running_\n')
    expect(text('success')).toContain('_✓ checks passed_')
    expect(text('success')).not.toContain('checks failed')
    expect(text('failure')).toContain('_✗ checks failed_')
  })

  test('a board that draws no mark has no explanation of one', () => {
    const text = discordHomePages(boardOf([{ ...row(0), watches: [] }])).flat().map(e => e.description).join('\n')
    expect(text).not.toMatch(/checks (passed|failed|running)/)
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
    expect(text).toContain(' · Needs you\n')
    expect(text).toContain('\n- Writing the renderer tests for [#1150](https://github.com/o/hydra/pull/1150)')
    expect(sessionsEmbed(pages).title).toBe('Active Sessions (30)')
    expect(titlesOf(pages).filter(t => !t.endsWith('(cont.)'))).toEqual(['🫵 On you · 8', 'Active Sessions (30)', 'Recent (5)'])
  })

  // Guards: one total that counted Recent rows and the footer as sessions, the board's update time lost on a full page, and the
  // sessions the board counted without a row left out of the footer's count. The title counts the rows the board has.
  test('what does not fit is counted by group, with the sessions the board only counted, the footer kept, and the pages stay inside the limits', () => {
    for (const maxPages of [1, MAX_PAGES]) {
      const pages = discordHomePages(board(150, 50), maxPages)
      expect(pages).toHaveLength(maxPages)
      expectWithinLimits(pages)
      const text = textOf(pages)
      const shownActive = Array.from({ length: 150 }, (_, i) => text.includes(`**[${row(i).name}](${url(i)})**`)).filter(Boolean).length
      // The heading counts the rows drawn under it, the line at the end the rest.
      expect(sessionsEmbed(pages).title).toBe(`Active Sessions (${shownActive})`)
      const shownRecent = recent.filter(r => text.includes(`[${r.name}](`)).length
      const counted = [`${200 - shownActive} more in Active Sessions`, 5 - shownRecent && `${5 - shownRecent} in Recent`].filter(Boolean)
      const last = pages.at(-1)!.at(-1)!.description!
      expect(last).toMatch(new RegExp(`_Not shown: ${counted.join(', ')}_\\n\\n(_[^\\n]*_\\n\\n)?Updated <t:\\d+:t>$`))
    }
  })

  // Guards: the group's title put into the line raw, so a scoped board's session name could open italics or a mention in it.
  test('a title with markup in it is escaped in the line that counts what does not fit', () => {
    const scoped = board(150)
    scoped.title = "_ab_ *c* <@1>'s board"
    const last = discordHomePages(scoped, 1).at(-1)!.at(-1)!.description!
    expect(last).toContain('more in \\_ab\\_ \\*c\\* \\<@1\\>\'s board')
    expect(last).not.toContain(' _ab_')
  })

  test('a row too big for any embed is cut at a line, and the board still answers', () => {
    const huge = boardOf([row(0)])
    huge.sessions[0]!.description += ' ' + 'word '.repeat(900)  // 4,501 characters and more
    const pages = discordHomePages(huge)
    expectWithinLimits(pages)
    const first = sessionsEmbed(pages).description!
    expect(first.length).toBeLessThanOrEqual(EMBED_LIMITS.description)
    expect(first).toContain('…')
  })

  // Guards: a dozen sessions idle for days filling the board and pushing the live work down.
  test('sessions idle over a day are one group of linked names after the live rows, counted in the total', () => {
    const quiet = Array.from({ length: 12 }, (_, i) => ({ ...row(10 + i), progress: undefined, watches: [], status: 'idle' as const, lastActive: 600_000 - (2 + i) * 86_400_000 }))
    const pages = discordHomePages(boardOf([row(0), ...quiet]))
    const mods = modulesOf(pages)
    expect(titlesOf(pages)).toEqual(['🫵 On you · 1', 'Active Sessions (1)', 'Idle over a day (12)'])
    expect(mods[2]!.description).toStartWith(`[${quiet[0]!.name}](${url(10)}) · [${quiet[1]!.name}](${url(11)})`)
    expect(mods[1]!.description).not.toContain(quiet[0]!.name)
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
    const idle = modulesOf(pages).find(m => m.title === 'Idle over a day (200)')!.description
    expect(idle).toMatch(/ · \+\d+ more/)
  })

  test('an empty board says so', () => {
    const pages = discordHomePages(boardOf([]))
    expect(modulesOf(pages)[0]!.title).toBe('🫵 On you · nothing')
    const embed = sessionsEmbed(pages)
    expect(embed.title).toBe('Active Sessions')   // the heading is there, with no count: there is nothing to count
    expect(embed.description).toStartWith('_No sessions running._')
  })

  // Guards: "Active Sessions (0)" drawn over an empty block when every live session is idle over a day and the idle line follows.
  test('a board with no row to draw has no sessions heading, only the idle line', () => {
    const idle = { ...row(1), status: 'idle' as const, lastActive: 0, now: 3 * 86_400_000, progress: undefined, openLines: false }
    const pages = discordHomePages(dashboardTest!.buildBoard([idle], 0, [], { at: 3 * 86_400_000, fits: onYouFits }))
    const titles = titlesOf(pages)
    expect(titles).toEqual(['🫵 On you · nothing', 'Idle over a day (1)'])
  })
})

test('the command offers scope: all', () => {
  const [HOME_COMMAND] = homeCommands(discord).map(c => c.command)
  expect(HOME_COMMAND!.name).toBe('action_items')
  expect(JSON.stringify(HOME_COMMAND!.options)).toContain('"value":"all"')
})

// Guards: the gateway answering the old /home, or not the new one; and sessions being told the old command (the set_progress text they read).
test('the gateway answers /action_items and not /home; the tools tell sessions /action_items', async () => {
  const gw = new DiscordGateway({ heartbeatPath: null })
  await (gw as any).open()
  // Test hook: `home` is private, set when the gateway offers the command.
  ;(gw as any).home = { handler: async () => {}, operators: () => [] }
  const answered: string[] = []
  const interaction = (commandName: string) => ({ isButton: () => false, isChatInputCommand: () => true, commandName, deferReply: async () => { answered.push(commandName); throw new Error('stop') } })
  for (const name of ['home', 'action_items']) (gw as any).handleInteraction(interaction(name))
  expect(answered).toEqual(['action_items'])
  const text = JSON.stringify(UNIVERSAL_TOOLS)
  expect(text).toContain('/action_items')
  expect(text).not.toMatch(/(?<![\w/])\/home\b(?!\/)/)
})

describe('one card: a module is never split when it fits, and a split one says so', () => {
  // Guards: `## Recent (32)` going to the second message with no heading, from a module that fits a message whole.
  const finished = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `done${i}`, desc: 'a finished review of a long-running piece of work', duration: '41m', url: url(200 + i) })) as never
  const SESSIONS = [0, 1, 3, 5, 12, 30, 40]
  const RECENT = [0, 1, 5, 20, 32, 40]
  test('over 1-40 sessions and 0-40 finished ones: every message holds a module, every embed opens on a heading or on the legend/footer, a module that fits one embed is not split, and a cut board still ends on its footer', () => {
    let boards = 0
    let cuts = 0
    for (const n of SESSIONS) for (const m of RECENT) {
      const pages = discordHomePages(boardOf(Array.from({ length: n }, (_, i) => row(i)), finished(m)))
      boards++
      for (const page of pages) {
        const embeds = page.map(e => e.description ?? '')
        expect(embeds.some(d => d.startsWith('## ')), `${n} sessions, ${m} recent: a message with no module in it`).toBe(true)
        for (const d of embeds) if (d && !d.startsWith('## ')) expect(d, `${n} sessions, ${m} recent: an embed that opens on rows`).toMatch(/^(_|Updated)/)
        expect(page.reduce((t, e) => t + (e.description ?? '').length, 0)).toBeLessThanOrEqual(EMBED_LIMITS.total)
      }
      // A module is split only when it is longer than one embed: the base and its continuations together are.
      const mods = modulesOf(pages)
      const cut = pages.flat().some(e => (e.description ?? '').includes('_Not shown'))   // past the last message, rows are counted and a module ends where the room does
      if (cut) {
        cuts++
        expect(pages.at(-1)!.at(-1)!.description, `${n} sessions, ${m} recent: a cut board's last embed`).toMatch(/Updated <t:\d+:t>$/)   // the footer path: the count of what was left off, then the footer, on the last embed
      }
      for (const mod of mods) if (!cut && mod.title?.endsWith(' (cont.)')) {
        const base = mod.title.replace(/ \(cont\.\)$/, '')
        const whole = mods.filter(x => x.title?.startsWith(base)).map(x => x.description).join('').length
        expect(whole, `${n} sessions, ${m} recent: "${base}" split though it fits one embed`).toBeGreaterThan(EMBED_LIMITS.description - 700)
      }
      // A module that is short enough to sit in one embed is one piece: its title is drawn once.
      const titles = titlesOf(pages).filter(t => !t.endsWith('(cont.)'))
      expect(new Set(titles).size).toBe(titles.length)
    }
    expect(boards).toBe(SESSIONS.length * RECENT.length)
    expect(cuts, 'the sweep reaches boards that are cut').toBeGreaterThan(0)
  })

  test('Recent (32) is a module of its own: it opens on its heading, and where it runs on each embed says so', () => {
    const pages = discordHomePages(boardOf(Array.from({ length: 5 }, (_, i) => row(i)), finished(32)))
    const titles = titlesOf(pages).filter(t => t.startsWith('Recent'))
    expect(titles[0]).toBe('Recent (32)')
    expect(titles.slice(1).every(t => t === 'Recent (cont.)')).toBe(true)
    for (const e of pages.flat()) expect(e.description ?? '').toMatch(/^(## |_|Updated)/)
  })
})

describe('On me names the agent in a session\'s own board too, so one word holds on every view', () => {
  test('the group inside a row says "(hydra)" as the top group does', () => {
    const own = { ...row(1), watches: [], progress: { ...row(1).progress!, needsYou: [], overview: { at: 0, items: [{ key: 'B-1', move: 'reconcile the ledger', holder: 'me' as const, since: 1, seen: 1 }] } as never } }
    const b = dashboardTest!.buildBoard([own], 0, [], { scope: { own: own.sessionId }, title: "x's board", fits: onYouFits, agent: 'hydra' })
    expect(discordHomePages(b).flat().map(e => e.description).join('\n')).toContain('**🤖 On me (hydra) · 1**')
  })
})

describe('"me" on a session\'s row is that session', () => {
  // Guards: a row's own turn drawing "On me" beside the bot's "On me (hydra)" group, two "me" with different owners on one card.
  test('a row whose own turn is its own says "On <session>"; "On me" stays the bot\'s group, with its name', () => {
    const r = { ...row(1), progress: { ...row(1).progress!, holder: 'me' as const, next: 'reconcile the ledger' } }
    const b = dashboardTest!.buildBoard([r], 0, [], { fits: onYouFits, agent: 'hydra', layout: { modules: ['on_you', 'on_me', 'on_others', 'tree'] } })
    const text = discordHomePages(b).flat().map(e => e.description).join('\n')
    expect(text).toContain(`On ${r.name} · reconcile the ledger`)
    expect(text).not.toMatch(/On me(?! \()/)
  })
})

describe('registerHomeCommand: /action_items in the guilds an operator is in, created only when missing or changed', () => {
  type Cmd = { name: string; description: string; options: unknown[]; edit: (d: unknown) => Promise<void>; delete: () => Promise<void>; integrationTypes?: number[]; contexts?: number[] }
  const calls: string[] = []
  // What Discord returns: options in discord.js's own shape, and the fields Discord fills in itself.
  const [HOME_COMMAND, SESSIONS_COMMAND] = homeCommands(discord).map(c => c.command)
  const scopeOption = { type: 3, name: 'scope', description: (HOME_COMMAND!.options![0] as { description: string }).description, required: false, choices: [{ name: 'all', value: 'all' }] }
  const whoOption = { type: 3, name: 'who', description: (HOME_COMMAND!.options![1] as { description: string }).description, required: false, autocomplete: true }
  const ours = (over: Partial<Cmd> = {}): Cmd => ({
    name: 'action_items', description: HOME_COMMAND!.description,
    options: [scopeOption, whoOption],
    integrationTypes: [0], contexts: [0, 1, 2],
    edit: async () => { calls.push('edit') }, delete: async () => { calls.push(`delete ${over.name ?? 'action_items'}`) }, ...over,
  })
  // `/sessions` as Discord holds it, beside `/action_items` (keeps only `scope`, no `who`).
  const sessions = (): Cmd => ours({ name: 'sessions', description: SESSIONS_COMMAND!.description, options: [scopeOption] })
  const both = (): Cmd[] => [ours(), sessions()]
  const guild = (name: string, opts: { member?: boolean; commands?: Cmd[]; fails?: boolean; createFails?: boolean }) => ({
    id: name, name,
    members: { fetch: async (id: string) => { if (opts.member === false || id !== 'op') throw new Error('Unknown Member'); return { id } } },
    commands: {
      fetch: async () => { if (opts.fails) throw new Error('Missing Access'); return opts.commands ?? [] },
      create: async () => { if (opts.createFails) throw new Error('Daily limit'); calls.push(`create ${name}`) },
    },
  })
  const client = (...guilds: ReturnType<typeof guild>[]) => ({ guilds: { cache: new Map(guilds.map(g => [g.id, g])) } }) as never

  test('missing: created; the same as ours (whatever Discord adds): left alone; changed: edited', async () => {
    calls.length = 0
    expect(await registerHomeCommand(client(guild('a', {}), guild('b', { commands: both() }), guild('c', { commands: [ours({ description: 'old' }), sessions()] })), ['op'], discord)).toEqual(['a', 'b', 'c'])
    expect(calls).toEqual(['create a', 'create a', 'edit'])   // both commands: /action_items and /sessions
  })

  // Guards: the command's old name, /home, staying registered beside /action_items after the rename.
  test('the retired /home is removed where it is registered, and not touched where it is not', async () => {
    calls.length = 0
    await registerHomeCommand(client(guild('a', { commands: [ours({ name: 'home' }), ...both()] }), guild('b', { commands: both() })), ['op'], discord)
    expect(calls).toEqual(['delete home'])
    calls.length = 0
    await registerHomeCommand(client(guild('c', { commands: [ours({ name: 'home' })] })), ['op'], discord)
    expect(calls).toEqual(['create c', 'create c', 'delete home'])
  })

  // Guards: the retired command removed when it must stay: another command of ours, a failed create or edit (the operator keeps /home), a guild we do not offer the new one in.
  test('the retired /home is kept unless the new command is there, and only /home is removed', async () => {
    const failEdit = async () => { throw new Error('Missing Access') }
    const home = () => ours({ name: 'home' })
    calls.length = 0
    await registerHomeCommand(client(
      guild('a', { commands: [...both(), ours({ name: 'other' })] }),
      guild('b', { commands: [home()], createFails: true }),
      guild('c', { commands: [ours({ description: 'old', edit: failEdit }), home()] }),
      guild('d', { commands: [home()], member: false }),
    ), ['op'], discord)
    expect(calls).toEqual([])
  })

  test("a guild Discord refuses is logged and the next still registers; a guild without an operator is skipped; no operator, no guild", async () => {
    calls.length = 0
    expect(await registerHomeCommand(client(guild('a', { fails: true }), guild('b', { member: false }), guild('c', {})), ['op'], discord)).toEqual(['c'])
    expect(calls).toEqual(['create c', 'create c'])
    expect(await registerHomeCommand(client(guild('d', {})), [], discord)).toEqual([])
  })
})

describe('a session\'s overview, and the board-wide On you, on the Discord board', () => {
  const thread = (i: number) => url(50 + i)
  const SENT = 600_000 - 10 * 60_000   // the row's `at`, 0
  const DAY = 24 * 3_600_000
  const overview = { at: SENT, lead: 'BANK-1 first <urgent> *now*', items: [
    { key: 'BANK-1', url: 'https://linear.app/x/issue/BANK-1', move: 'approve the refund', holder: 'you' as const, since: 120_000, seen: 1 },
    { key: 'BANK-2', url: 'https://linear.app/x/issue/BANK-2', move: 'reconcile the ledger', holder: 'me' as const, since: 240_000, seen: 1, links: [thread(7), 'https://github.com/o/hydra/pull/10216'] },
    { key: 'BANK-3', move: 'wait for the bank [x](https://evil.test)', holder: { external: 'Acme *Bank*' }, since: 360_000, seen: 1 },
    { key: 'BANK-4', url: 'https://linear.app/x/issue/BANK-4', move: 'sign off', holder: { external: 'legal' }, seen: 1 },
  ] }
  const own = (o: unknown, over: Partial<Row> = {}): Row => ({ ...row(1), watches: [], progress: { ...row(1).progress!, needsYou: [], overview: o as never }, ...over })
  const scoped = (rows: Row[]) => dashboardTest!.buildBoard(rows, 0, [], { scope: { own: rows[0]!.sessionId }, title: "builder's board", fits: onYouFits })

  // Guards: the look the operator reads, as one real message: derived groups in order, the lead (no headline: the groups' own titles say what is on whom), masked and bare links, the holder of others' items in bold, session text staying text.
  test('golden: a session\'s own board draws the overview in full', () => {
    const waiting = { ...overview, items: overview.items.map(i => i.key === 'BANK-1' ? { ...i, since: 600_000 - 2 * DAY - 60_000 } : i) }
    const pages = discordHomePages(scoped([own(waiting)]))
    expect(titlesOf(pages).some(t => t.startsWith('🫵'))).toBe(false)   // its own row draws every item: no block that repeats them
    expect(sessionsEmbed(pages).description!.split('\n\n')[0]).toBe([
      'BANK-1 first \\<urgent\\> \\*now\\*',
      '**🫵 On you · 1**',
      '- **BANK-1** · [approve the refund](<https://linear.app/x/issue/BANK-1>) · ⚠ 2d',   // a wait under a day draws no age
      '**🤖 On me · 1**',
      '- **BANK-2** · [reconcile the ledger](<https://linear.app/x/issue/BANK-2>) · [thread](<' + thread(7) + '>) · [PR #10216](<https://github.com/o/hydra/pull/10216>)',   // links last, on the item's own line, a thread as a plain link
      '**🤼 On others · 2**',
      '- **BANK-4** · **legal** · [sign off](<https://linear.app/x/issue/BANK-4>)',   // oldest first by since ?? seen: with no `since`, BANK-4 is as old as when it was first seen (1), before BANK-3 (360000)
      '- **BANK-3** · **Acme \\*Bank\\*** · wait for the bank \\[x\\](https://evil.test)',
    ].join('\n'))
  })

  // Guards: a board scoped to one session, drawn with no tree (the default of /action_items), going blank: its groups stepped aside for an own row the layout never draws.
  test('a scoped board with no tree lists its own session\'s items in the groups', () => {
    const pages = discordHomePages(dashboardTest!.buildBoard([own(overview)], 0, [], { at: 600_000, scope: { own: 's1' }, title: "builder's board", fits: onYouFits, layout: NEEDS_LAYOUT }))
    const text = pages.flat().map(e => `${e.title ?? ''}\n${e.description ?? ''}`).join('\n')
    expect(text).toContain('On you · 1')
    expect(text).toContain('On me (builder) · 1')
    expect(text).toContain('On others · 2')
    expect(text).toContain('approve the refund')
  })

  // Guards: the all-sessions list carrying a session's whole overview.
  test('in a list of sessions the row says what it is on and no count line: its On you items are listed at the top and not drawn again', () => {
    const rows = [own(overview), { ...own(undefined), sessionId: 's9', name: 'other' }]
    const text = sessionsEmbed(discordHomePages(dashboardTest!.buildBoard(rows, 0, [], { at: 600_000, fits: onYouFits }))).description!.split('\n\n')[0]!
    expect(text).toContain('Writing the renderer tests')   // the top On you lists every item, so the row draws none and keeps its turn line
    expect(text).not.toMatch(/on you ·|blocks above/)
    expect(text).not.toContain('On you')
    for (const absent of ['BANK-1', 'BANK-2', 'BANK-3', 'On me', 'On others', 'as of', 'urgent']) expect(text).not.toContain(absent)
  })

  // Guards: the empty On you hiding, or an empty me/others group drawn.
  test('nothing on you says so; empty me and others groups are not drawn', () => {
    const pages = discordHomePages(scoped([own({ at: SENT, items: [{ key: 'K', move: 'm', holder: 'me' }] })]))
    const text = sessionsEmbed(pages).description!
    expect(text).toContain('**🫵 On you · nothing**\n**🤖 On me · 1**\n- **K** · m')
    expect(text).not.toContain('On others')
  })

  // Guards: a row leaving out an On you line the embed had no room to draw (the top block cut by the gateway's own measure, the rows told by the board): a row draws its item only when the top does not.
  test('On you at the field limits: fewer than ten lines fit one row, and a row draws the items the top could not list', () => {
    const rows = Array.from({ length: 10 }, (_, i) => own({ at: SENT, items: [{ key: `CASE-${i}-${'k'.repeat(30)}`, name: 'n'.repeat(28), url: `https://linear.app/x/issue/CASE-${i}`, move: 'm'.repeat(i % 3 ? 200 : 60), holder: 'you', since: 1000 * (i + 1), links: ['https://a.b/1', 'https://a.b/2'] }] },
      { name: `session-${i}-${'n'.repeat(90)}`, sessionId: `s${i}` }))
    const board = dashboardTest!.buildBoard(rows, 0, [], { at: 600_000, fits: onYouFits })
    const drawn = board.onYou!.needs.length
    expect(drawn).toBeLessThan(10)
    expect(drawn).toBeGreaterThan(0)
    const pages = discordHomePages(board)
    expectWithinLimits(pages)
    const top = modulesOf(pages)[0]!
    expect(top.title).toBe('🫵 On you · 10')
    expect(top.description!.split('\n').filter(l => l.startsWith('- '))).toHaveLength(drawn)
    expect(top.description!.split('\n').at(-1)).toBe(`_+${10 - drawn} more_`)
    expect(textOf(pages)).not.toMatch(/\+\d+ listed above/)
    expect((textOf(pages).match(/\n- \[CASE-\d+-k{30}\]\(<[^>]+>\) \*\*n{28}\*\*/g) ?? []).length).toBe(10 - drawn)
  })

  // Guards: the label lost from either line (the top On you, the row's own), or a board with no label drawn differently.
  test('an item\'s label is drawn as a tag after its name, in the top On you and in the row; none sent, the line is as before', () => {
    const board = (items: Record<string, unknown>[], scope?: { own: string }) => textOf(discordHomePages(dashboardTest!.buildBoard([own({ at: SENT, items: items as never }, { name: 'alpha', sessionId: 'a' }), { ...own(undefined), sessionId: 'b', name: 'beta' }], 0, [], { at: 600_000, fits: onYouFits, ...(scope ? { scope } : {}) })))
    const withLabel = [{ key: 'K-1', name: 'Stuck wire', label: 'cause fixed · impact restoring', move: 'approve', holder: 'you', since: 300_000 }, { key: 'K-2', name: 'Late fee', label: 'waiting `bank`', move: 'wait', holder: 'me', since: 300_000 }]
    const without = [{ key: 'K-1', name: 'Stuck wire', move: 'approve', holder: 'you', since: 300_000 }, { key: 'K-2', move: 'wait', holder: 'me', since: 300_000 }]
    // The top On you line, then an item line in a row drawn in full (the board's own).
    const top = (items: Record<string, unknown>[]) => topOf(discordHomePages(dashboardTest!.buildBoard([own({ at: SENT, items: items as never }, { name: 'alpha', sessionId: 'a' }), { ...own(undefined), sessionId: 'b', name: 'beta' }], 0, [], { at: 600_000, fits: onYouFits })))
    expect(top(withLabel)).toContain('- K-1 **Stuck wire** · `cause fixed · impact restoring` · approve')
    expect(top(without)).toContain('- K-1 **Stuck wire** · approve')
    expect(board(withLabel, { own: 'a' })).toContain("- K-2 **Late fee** · `waiting 'bank'` · wait")
    expect(board(without, { own: 'a' })).toContain('- **K-2** · wait')
    expect(top(without)).not.toContain('`')
    expect(board(without, { own: 'a' })).not.toContain('`')
  })

  // Guards: the top block missing a need, listing one twice, or not oldest first; a session's needs listed twice (top and row).
  test('the board-wide On you: needs_you lines and items held by you, oldest first, each once, not repeated in the rows', () => {
    const a = own({ at: SENT, items: [{ key: 'K-1', move: 'approve', holder: 'you', since: 300_000 }] }, { name: 'alpha', sessionId: 'a' })
    const b = { ...own(undefined, { name: 'beta', sessionId: 'b' }), progress: { inFlight: 'x', next: 'y', needsYou: ['pick one'], at: 200_000 } }
    const pages = discordHomePages(dashboardTest!.buildBoard([a, b], 0, [], { at: 600_000, fits: onYouFits }))
    expect(modulesOf(pages)[0]!.title).toBe('🫵 On you · 2')
    expect(modulesOf(pages)[0]!.description.split('\n')).toEqual([
      `- pick one · [beta](<${url(1)}>)`,   // one line per ask, the session the chip at its end; a wait under a day draws no age
      `- **K-1** · approve · [alpha](<${url(1)}>)`,
    ])
    expect(textOf(pages)).not.toContain('**Needs you:**')
  })

  const asking = (name: string, id: string, since: number, text = 'pick one'): Row => ({ ...own(undefined, { name, sessionId: id }), progress: { inFlight: 'x', next: 'y', needsYou: [text], at: since } })

  // Guards: a session's own board naming the session on every line of its block (the heading already does), or the count in the heading differing from the lines under it.
  test('a session\'s own board: its lines do not name it, a child\'s does, and the heading counts what is drawn', () => {
    const rows = [asking('builder', 's1', 200_000), asking('helper', 's2', 300_000, 'sign it')]
    const pages = discordHomePages(dashboardTest!.buildBoard(rows, 0, [], { at: 600_000, scope: { own: 's1' }, title: "builder's board", fits: onYouFits }))
    expect(modulesOf(pages)[0]!.title).toBe('🫵 On you · 2')
    expect(modulesOf(pages)[0]!.description.split('\n')).toEqual(['- pick one', `- sign it · [helper](<${url(1)}>)`])
  })

  // Guards: a need waiting for days heading the block of every session; the heading counting only the lines drawn.
  test('an all-sessions board: needs are listed oldest first, a wait past a day before a fresh one, and the heading counts them', () => {
    const day = 24 * 3_600_000
    const rows = [asking('old1', 's1', 1000, 'stale one'), asking('old2', 's2', 2000, 'stale two'), asking('now1', 's3', 5 * day - 60_000, 'fresh')].map(r => ({ ...r, now: 5 * day }))
    const pages = discordHomePages(dashboardTest!.buildBoard(rows, 0, [], { at: 5 * day, fits: onYouFits }))
    expect(modulesOf(pages)[0]!.title).toBe('🫵 On you · 3')
    expect(topOf(pages)).toContain('- stale one · ⚠ 4d')
    expect(topOf(pages)).toContain('- stale two · ⚠ 4d')
    expect(modulesOf(pages)[0]!.description.indexOf('stale one')).toBeLessThan(modulesOf(pages)[0]!.description.indexOf('- fresh'))
  })

  // Guards: a row's need with no age (a two-day-old ask reading like a new one), and a scoped board of a session with an overview and children repeating their asks above their rows.
  test('a session\'s own board with children: no block, and each child\'s row says how long ago it asked', () => {
    const day = 24 * 3_600_000
    const pm = own({ at: 600_000 - 10 * 60_000, items: [{ key: 'K-1', move: 'approve', holder: 'you', since: 500_000 }] }, { name: 'pm', sessionId: 'pm' })
    const kids = [asking('alpha', 'k1', 600_000 - 2 * day, 'Say whether to drop it'), asking('beta', 'k2', 600_000 - 2 * day, 'Pick a name'), asking('gamma', 'k3', 600_000 - 2 * 3_600_000, 'Approve the schema')]
    const pages = discordHomePages(dashboardTest!.buildBoard([pm, ...kids], 0, [], { at: 600_000, scope: { own: 'pm' }, title: "pm's board", fits: onYouFits }))
    expect(titlesOf(pages).some(t => t.startsWith('🫵'))).toBe(false)
    const text = textOf(pages)
    for (const l of ['- Say whether to drop it · ⚠ 2d', '- Pick a name · ⚠ 2d']) expect(text).toContain(l)
    expect(text).toMatch(/^- Approve the schema$/m)   // a two-hour wait draws no age
  })

  // Guards: the operator's 12-17 verdict ("way too much noise, not legible") on the PM's board: an item's links on a line of their own under a list
  // bullet, an age pill on every item, a thread drawn as a wrapping channel chip, the header of the session the title already names, a count that
  // included it. One real board: seven things on the operator, two with a thread beside the PR, four on others.
  describe('an item is one line, the move first and its links last; a wait is drawn only when long', () => {
    const MIN = 60_000
    const pr = (n: number) => `https://github.com/o/hydra/pull/${n}`
    const item = (key: string, move: string, ago: number, links: string[] = [], holder: unknown = 'you') =>
      ({ key, url: `https://linear.app/x/issue/${key}`, move, holder, since: 600_000 - ago, seen: 600_000 - ago, links })
    const pm = own({ at: SENT, lead: '7 fixes are ready to merge; one choice is open on the two Plaid PRs', items: [
      item('NOCF-86', 'merge the fix, then ops cancel and retry the stuck wire', 52 * MIN, [pr(10229)]),
      item('NOCF-87', 'review the state-code cleanup task, then run it: dry run first', 52 * MIN, [pr(1949)]),
      item('NOCF-88', 'merge the fix (one review thread still open)', 52 * MIN, [pr(10144)]),
      item('NOCF-90', 'merge the fix for the read-only runtime', 52 * MIN, [pr(1959)]),
      item('NOCF-91', 'merge the fix; ops add postal codes to 2 wire accounts to free held payments', 13 * MIN, [pr(10228)]),
      item('BANK-3350', 'merge the Plaid fix (see the duplicate card); needs a reviewer', 13 * MIN, [pr(10232), thread(1)]),
      item('BANK-3351', 'decide the 3 retry choices in the PR, then merge; it needs a reviewer', 13 * MIN, [pr(10231), thread(2)]),
      item('NOCF-77', 'infra buys the 4 certificates', 52 * MIN, [], { external: 'Infra' }),
      item('NOCF-78', 'legal signs the vendor terms', 2 * DAY + 5 * MIN, [], { external: 'Legal' }),
      item('NOCF-79', 'bank confirms the cutoff', 30 * MIN, [], { external: 'Bank' }),
      item('NOCF-80', 'security reviews the scope', 30 * MIN, [], { external: 'Security' }),
    ] }, { name: 'pm', sessionId: 'pm' })
    const kids = ['fixer', 'tester'].map(n => ({ ...own(undefined, { name: n, sessionId: n }), progress: { inFlight: 'x', next: 'y', needsYou: [], at: 0 } }))
    const render = () => discordHomePages(dashboardTest!.buildBoard([pm, ...kids], 0, [], { at: 600_000, scope: { own: 'pm' }, title: "pm's board", fits: onYouFits }))

    test('the real board: every item is one bullet line ending in its links, no age under a day, no line outside the bullets', () => {
      const text = sessionsEmbed(render()).description!
      expect(text.split('\n\n')[0]!.split('\n').slice(0, 15)).toEqual([
        '7 fixes are ready to merge; one choice is open on the two Plaid PRs',
        '**🫵 On you · 7**',
        '- **NOCF-86** · [merge the fix, then ops cancel and retry the stuck wire](<https://linear.app/x/issue/NOCF-86>) · [PR #10229](<https://github.com/o/hydra/pull/10229>)',
        '- **NOCF-87** · [review the state-code cleanup task, then run it: dry run first](<https://linear.app/x/issue/NOCF-87>) · [PR #1949](<https://github.com/o/hydra/pull/1949>)',
        '- **NOCF-88** · [merge the fix (one review thread still open)](<https://linear.app/x/issue/NOCF-88>) · [PR #10144](<https://github.com/o/hydra/pull/10144>)',
        '- **NOCF-90** · [merge the fix for the read-only runtime](<https://linear.app/x/issue/NOCF-90>) · [PR #1959](<https://github.com/o/hydra/pull/1959>)',
        '- **NOCF-91** · [merge the fix; ops add postal codes to 2 wire accounts to free held payments](<https://linear.app/x/issue/NOCF-91>) · [PR #10228](<https://github.com/o/hydra/pull/10228>)',
        `- **BANK-3350** · [merge the Plaid fix (see the duplicate card); needs a reviewer](<https://linear.app/x/issue/BANK-3350>) · [PR #10232](<${pr(10232)}>) · [thread](<${thread(1)}>)`,
        `- **BANK-3351** · [decide the 3 retry choices in the PR, then merge; it needs a reviewer](<https://linear.app/x/issue/BANK-3351>) · [PR #10231](<${pr(10231)}>) · [thread](<${thread(2)}>)`,
        '**🤼 On others · 4**',
        '- **NOCF-78** · **Legal** · [legal signs the vendor terms](<https://linear.app/x/issue/NOCF-78>) · ⚠ 2d',   // the longest wait first
        '- **NOCF-77** · **Infra** · [infra buys the 4 certificates](<https://linear.app/x/issue/NOCF-77>)',
        '- **NOCF-79** · **Bank** · [bank confirms the cutoff](<https://linear.app/x/issue/NOCF-79>)',
        '- **NOCF-80** · **Security** · [security reviews the scope](<https://linear.app/x/issue/NOCF-80>)',
      ])
      expect(text).not.toMatch(/^-# /m)   // no links line under a bullet, no "as of" line
      expect(text.split('\n\n')[0]).not.toContain('Now:')   // the overview says what the session is on   // no links line under a bullet
      expect(text).not.toContain(`\n${thread(1)}`)
      expect(text).not.toMatch(/(?<!\(<?)https:\/\/discord\.com\/channels\//)   // no bare channel link, which Discord draws as a chip
    })

    // Guards: a wait drawn from 23 hours, or none drawn at a day; the same age style in a row's Needs you and the top On you.
    test('the wait: nothing at 23h59m, "⚠ 1d" at 24h, whole days after, the same in an item, a Needs you line and the top block', () => {
      const at = (ago: number) => dashboardTest!.buildBoard([own({ at: SENT, items: [item('K-1', 'm', ago)] }, { name: 'a', sessionId: 'a' })], 0, [], { at: 600_000, scope: { own: 'a' }, title: 'a', fits: onYouFits })
      const line = (ago: number) => sessionsEmbed(discordHomePages(at(ago))).description!.split('\n').find(l => l.startsWith('- **K-1**'))!
      expect(line(DAY - MIN)).toBe('- **K-1** · [m](<https://linear.app/x/issue/K-1>)')
      expect(line(DAY)).toBe('- **K-1** · [m](<https://linear.app/x/issue/K-1>) · ⚠ 1d')
      expect(line(3 * DAY + 5 * 3_600_000)).toBe('- **K-1** · [m](<https://linear.app/x/issue/K-1>) · ⚠ 3d')
      const asked = (ago: number) => discordHomePages(dashboardTest!.buildBoard([asking('a', 'a', 600_000 - ago)], 0, [], { at: 600_000, fits: onYouFits }))
      expect(asked(3 * DAY + 1000).flat().map(e => e.description).join('\n')).toContain('pick one · ⚠ 3d')
      expect(asked(DAY - 1000).flat().map(e => e.description).join('\n')).not.toMatch(/pick one · ⚠/)
      expect(asked(3 * DAY + 1000).flat().flatMap(e => e.description!.split('\n')).filter(l => l.includes('pick one')).join('\n')).not.toMatch(/<t:|ago/)   // no relative-time chip, no "ago", for a need
    })

    // Guards: the top block (which an all-sessions board folds past a day, a scoped board does not) drawing a long wait in another style, or none.
    test('the top On you of a scoped board marks a long wait the same way, and a short one not at all', () => {
      const top = (ago: number) => topOf(discordHomePages(dashboardTest!.buildBoard([asking('a', 'a', 600_000 - 1000), asking('b', 'b', 600_000 - ago)], 0, [], { at: 600_000, scope: { own: 'a' }, title: "a's board", fits: onYouFits }))).split('\n')
      expect(top(3 * DAY + 1000)).toEqual([`- pick one · ⚠ 3d · [b](<${url(1)}>)`, '- pick one'])   // oldest first; the board's own line carries no chip, a child's ends in its name
      expect(top(DAY - 1000)).toEqual([`- pick one · [b](<${url(1)}>)`, '- pick one'])
    })

    // Guards: every need drawn as a run of its own (the name over every line), a session named twice because another's need falls between its own, or runs out of the order of their oldest need.
    test('the top On you is one line per ask, oldest first, each ending in its session', () => {
      const two = (name: string, a: number, b: number): Row => ({ ...own(undefined, { name, sessionId: name }), progress: { inFlight: 'x', next: 'y', needsYou: [`${name} first`, `${name} second`], at: 600_000, needsSeen: { [`${name} first`]: 600_000 - a, [`${name} second`]: 600_000 - b } } as never })
      const top = (rows: Row[]) => topOf(discordHomePages(dashboardTest!.buildBoard(rows, 0, [], { at: 600_000, fits: onYouFits }))).split('\n')
      const at = (n: string, t: string) => `- ${t} · [${n}](<${url(1)}>)`
      expect(top([two('x', 5000, 4000)])).toEqual([at('x', 'x first'), at('x', 'x second')])
      const between = { ...asking('y', 'y', 600_000 - 4500, 'y only') }
      expect(top([two('x', 5000, 3000), between])).toEqual([at('x', 'x first'), at('y', 'y only'), at('x', 'x second')])   // oldest first across sessions: y's need falls between x's
      const older = { ...asking('y', 'y', 600_000 - 6000, 'y only') }
      expect(top([two('x', 5000, 3000), older])).toEqual([at('y', 'y only'), at('x', 'x first'), at('x', 'x second')])   // the run with the oldest need first
    })

    // Guards: the title naming a session and the row repeating its name, state and age; other sessions losing their header.
    test('the board\'s own row has no header line, the others keep theirs, and a scoped title carries no count', () => {
      const pages = render()
      const text = textOf(pages)
      expect(text).not.toContain('**[pm]')
      expect(text).toContain(`**[fixer](${url(1)})**`)
      expect(text).toContain(`**[tester](${url(1)})**`)
      expect(sessionsEmbed(pages).title).toBe("pm's board")   // the title names the session; the headline under it already counts
      // A session with no overview keeps its header, and a scoped board still says no count.
      expect(sessionsEmbed(discordHomePages(dashboardTest!.buildBoard([pm], 0, [], { at: 600_000, scope: { own: 'pm' }, title: "pm's board", fits: onYouFits }))).title).toBe("pm's board")
      const bare = discordHomePages(dashboardTest!.buildBoard([{ ...own(undefined, { name: 'pm', sessionId: 'pm' }) }], 0, [], { at: 600_000, scope: { own: 'pm' }, title: "pm's board", fits: onYouFits }))
      expect(sessionsEmbed(bare).description).toContain('**[pm]')
      expect(sessionsEmbed(bare).title).toBe("pm's board")
    })

    // Guards: the dropped header having been the only place the own session's status was drawn: a blocked or disconnected own session reading as fine.
    test('the own row says its status when nothing else on it does, and not when it is Working, Idle or Needs you', () => {
      const first = (status: string) => sessionsEmbed(discordHomePages(dashboardTest!.buildBoard([{ ...pm, status } as never], 0, [], { at: 600_000, scope: { own: 'pm' }, title: "pm's board", fits: onYouFits }))).description!.split('\n')[0]
      for (const quiet of ['working', 'idle', 'needs_you']) expect(first(quiet)).toBe('7 fixes are ready to merge; one choice is open on the two Plaid PRs')   // no status line: its lead is the first line
      expect(first('disconnected')).toBe('**Disconnected**')
      expect(first('blocked')).toBe('**Blocked**')
      expect(first('login_required')).toBe('**Login needed**')
    })

    // Guards: an item's own url drawn again as a link ("CASE-81 · … · CASE-81").
    test('a link equal to the item\'s own url is not drawn twice', () => {
      const dup = own({ at: SENT, items: [item('K-1', 'm', 1000, ['https://linear.app/x/issue/K-1', pr(5)])] }, { name: 'a', sessionId: 'a' })
      const line = sessionsEmbed(discordHomePages(scoped([dup]))).description!.split('\n').find(l => l.startsWith('- **K-1**'))!
      expect(line).toBe('- **K-1** · [m](<https://linear.app/x/issue/K-1>) · [PR #5](<https://github.com/o/hydra/pull/5>)')
    })
  })

  // Guards: an overview taller than a row overflowing the embed, or cut mid-link, or cut without saying so.
  test('too tall for a row: items come off the last groups, and the row says how many', () => {
    const items = Array.from({ length: 24 }, (_, i) => ({ key: `C-${i}`, url: `https://linear.app/x/issue/C-${i}`, move: `case ${i} ${'word '.repeat(30).trim()}`, holder: i % 3 === 0 ? 'you' : i % 3 === 1 ? 'me' : { external: 'ops' }, since: 1000 + i, links: [thread(i)] }))
    const pages = discordHomePages(scoped([own({ at: SENT, items })]))
    expectWithinLimits(pages)
    const text = sessionsEmbed(pages).description!
    const hidden = Number(/_\+(\d+) more_/.exec(text)![1])
    expect(hidden).toBeGreaterThan(0)
    expect((text.match(/\n- \*\*C-/g) ?? []).length + hidden).toBe(24)   // its own row draws every item, so every one is there or counted
    expect(text).toMatch(/\*\*🫵 On you · \d+\*\*\n- \*\*C-0\*\*/)
    expect(text).not.toMatch(/-# as of /)
    expect(text).not.toContain('\nNow: ')   // the overview is what the row says
    expect(text.split('\n').filter(l => l.startsWith('- **C-')).every(l => /\[thread\]\(<[^>]+>\)$/.test(l))).toBe(true)
  })

  // Guards: a headline alone (no items) changing the row, or an overview-less row changing.
  test('no overview leaves the row as it was', () => {
    const text = sessionsEmbed(discordHomePages(scoped([own(undefined)]))).description!
    expect(text).not.toContain('On you')
  })
})
