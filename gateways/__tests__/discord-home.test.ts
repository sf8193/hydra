import { describe, expect, test } from 'bun:test'
import type { APIEmbed } from 'discord.js'
import { discordFromMrkdwn, discordHomePages, EMBED_LIMITS, HOME_COMMAND, MAX_PAGES, registerHomeCommand } from '../discord-home.js'
import { __test as dashboardTest } from '../../app/dashboard.js'

type Row = Parameters<NonNullable<typeof dashboardTest>['buildHomeBlocks']>[0][number]
const NAMES = ['lead', 'builder', 'reviewer', 'tester', 'writer', 'scout', 'fixer', 'porter', 'keeper', 'runner']
const url = (i: number) => `https://discord.com/channels/1350000000000000000/${1582166272206970952n + BigInt(i)}/${1582166310195036234n + BigInt(i)}`
/** A session as the board shows it, its progress fields as long as sessions write them. */
const row = (i: number): Row => ({
  name: `${NAMES[i % NAMES.length]}${i >= NAMES.length ? i : ''}`, sessionId: `s${i}`, emoji: '🧭', desc: `Discord /home command PR, part ${i} of the board work`,
  age: '2h 5m', status: i % 3 ? 'working' : 'your_turn', actionable: false, url: url(i), oauthUrl: null,
  watches: [{ prUrl: `https://github.com/o/hydra/pull/${1150 + i}`, prNumber: 1150 + i, lastCheckStatus: 'pending' }] as Row['watches'],
  contextLinks: [], artifacts: [], sessionType: 'thread_owner', now: 600_000,
  progress: {
    inFlight: `Writing the renderer tests for #${1150 + i}; the page packer keeps every row whole and under the embed limits`,
    next: 'Render a real sample, run every check-* gate and the three builds, then open the PR against main',
    needsYou: i % 4 === 0 ? ['Say whether the board should also answer in DMs (needs a global command)'] : [],
    at: 0,
  },
})
const recent = Array.from({ length: 5 }, (_, i) => ({ name: `old${i}`, desc: 'a finished review', duration: '41m', model: 'opus-5-5', url: url(100 + i) }))
const board = (n: number) => dashboardTest!.buildHomeBlocks(Array.from({ length: n }, (_, i) => row(i)), recent, { max: Infinity })
const size = (e: APIEmbed) => (e.title?.length ?? 0) + (e.description?.length ?? 0)

function expectWithinLimits(pages: APIEmbed[][]): void {
  for (const page of pages) {
    expect(page.length).toBeLessThanOrEqual(EMBED_LIMITS.embeds)
    expect(page.reduce((n, e) => n + size(e), 0)).toBeLessThanOrEqual(EMBED_LIMITS.total)
    for (const e of page) expect(e.description?.length ?? 0).toBeLessThanOrEqual(EMBED_LIMITS.description)
  }
}

describe('discordFromMrkdwn: the board written for Slack, read in Discord', () => {
  test('links, bold and times become Discord markdown; a custom emoji stays', () => {
    expect(discordFromMrkdwn('🦊 *<https://x.test/a|lead>* — desc · _5m_')).toBe('🦊 **[lead](https://x.test/a)** — desc · _5m_')
    expect(discordFromMrkdwn('<!date^1700000000^Updated {time}|Updated just now>')).toBe('Updated <t:1700000000:t>')
    expect(discordFromMrkdwn('<:hydra:123456> ok')).toBe('<:hydra:123456> ok')
  })

  // Guards: session text quoting a ping. The board's text is model output; Slack escapes its `<`, and nothing in it may become a Discord mention.
  test('escaped session text stays text: no user, role or channel mention, no @everyone or @here, no masked link of its own', () => {
    const out = discordFromMrkdwn('ping &lt;@123&gt; &lt;@&amp;456&gt; &lt;#789&gt; @everyone @here [click](https://evil.test) a||b||')
    expect(out).not.toMatch(/(?<!\\)<[@#]/)
    expect(out).not.toMatch(/@(everyone|here)/)
    expect(out).not.toMatch(/(?<!\\)\[click(?<!\\)\]/)
    expect(out).toContain('\\<@123\\>')
  })

  // Guards: a watched PR's title (written by its author, not escaped like session text) turning words bold.
  test("a PR title's own markup stays text", () => {
    const blocks = dashboardTest!.buildHomeBlocks([{ ...row(0), progress: undefined, watches: [{ prUrl: 'https://github.com/o/r/pull/7', prNumber: 7, title: 'Fix a*b and c*d', lastCheckStatus: 'success' }] as Row['watches'] }])
    expect(JSON.stringify(discordHomePages(blocks))).toContain('[Fix ab and cd](https://github.com/o/r/pull/7)')
  })

  test("a link's text is escaped, and its URL cannot close the link early", () => {
    expect(discordFromMrkdwn('<https://x.test/a_(b)|[pr] #1>')).toBe('[\\[pr\\] #1](https://x.test/a_(b%29)')
  })
})

describe('discordHomePages: the board inside Discord\'s message limits', () => {
  test('thirty sessions with full progress fit in the pages, every row whole and in board order, the status as a label', () => {
    const pages = discordHomePages(board(30))
    expect(pages.length).toBeLessThanOrEqual(MAX_PAGES)
    expectWithinLimits(pages)
    const text = pages.flat().map(e => e.description ?? '').join('\n\n')
    expect(text).not.toContain('more not shown')
    const order = Array.from({ length: 30 }, (_, i) => text.indexOf(`**[${row(i).name}](${url(i)})**`))
    expect(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1]!))).toBe(true)
    expect(text).toContain('`●\u2002Your turn`')
    expect(text).toContain('• ▶️ **In flight:** Writing the renderer tests for [#1150](https://github.com/o/hydra/pull/1150)')
    expect(pages[0]![0]!.title).toBe('Active Sessions (30)')
    expect(pages.flat().map(e => e.title).filter(Boolean)).toEqual(['Active Sessions (30)', 'Recent (5)'])
  })

  // Guards: one total that counted Recent rows and the footer as sessions, and the board's update time lost on a full page.
  test('what does not fit is counted by group, the footer kept, and the pages stay inside the limits', () => {
    for (const maxPages of [1, MAX_PAGES]) {
      const pages = discordHomePages(board(200), maxPages)
      expect(pages).toHaveLength(maxPages)
      expectWithinLimits(pages)
      const text = pages.flat().map(e => e.description ?? '').join('\n\n')
      const shownActive = Array.from({ length: 200 }, (_, i) => text.includes(`**[${row(i).name}](${url(i)})**`)).filter(Boolean).length
      const shownRecent = recent.filter(r => text.includes(`[${r.name}](`)).length
      const counted = [200 - shownActive && `${200 - shownActive} more in Active Sessions`, 5 - shownRecent && `${5 - shownRecent} ${shownActive === 200 ? 'more ' : ''}in Recent`].filter(Boolean)
      const last = pages.at(-1)!.at(-1)!.description!
      expect(last).toMatch(new RegExp(`_Not shown: ${counted.join(', ')}_\\n\\nUpdated <t:\\d+:t>$`))
    }
  })

  test('a row too big for any embed is cut at a line, and the board still answers', () => {
    const huge = dashboardTest!.buildHomeBlocks([row(0)], [])
    const section = huge.find(b => b.type === 'section') as { text: { text: string } }
    section.text.text += ' ' + 'word '.repeat(900)  // 4,501 characters and more
    const pages = discordHomePages(huge)
    expectWithinLimits(pages)
    const first = pages[0]![0]!.description!
    expect(first.length).toBeLessThanOrEqual(EMBED_LIMITS.description)
    expect(first).toContain('…')
  })

  test("Slack's spawn box and blank spacer leave nothing behind; the board's time is the reader's own", () => {
    const pages = discordHomePages(board(1))
    const text = JSON.stringify(pages)
    expect(text).not.toContain('Spawn Session')
    expect(pages.flat().at(-1)!.description).toMatch(/Updated <t:\d+:t>$/)
  })

  test('an empty board says so', () => {
    const [embed] = discordHomePages(dashboardTest!.buildHomeBlocks([], []))[0]!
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
