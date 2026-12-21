// A session is drawn once: in its holder group when it only waits on the operator, as a row (with its items, one layer) when it is in trouble of its own
// or the layout has a tree. A ticket key links when `[tickets]` says where. Each spec is held on both surfaces, from one board model.
import { describe, expect, test } from 'bun:test'
import { discordHomePages, onYouFits as discordFits } from '../discord-home.js'
import { slackHomeBlocks, onYouFits as slackFits } from '../slack-home.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { NEEDS_LAYOUT, SESSIONS_LAYOUT, type HomeLayout } from '../../shared/home-layout.js'
import { DEFAULT_TICKET_KEY, type TicketLinks } from '../../shared/tickets.js'
import { NOW, row } from './fixtures/rollup-board.js'

type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
const HOUR = 3_600_000
const MOVE = 'Merge ipseity PR #2019, then one SSO login'
const TICKETS: TicketLinks = { url: 'https://linear.app/acme/issue/{key}', key: DEFAULT_TICKET_KEY }

/** An oncall investigator waiting on the operator: a turn of "you", and one overview item that says the same ask. */
const investigator = (name: string, key: string, over: Partial<Row> = {}): Row => row(name, '🕵️', {
  status: 'needs_you', desc: `${key} Jwt upgrade ipseity`,
  progress: { inFlight: 'investigating', next: MOVE, holder: 'you', needsYou: [], at: NOW - HOUR, overview: { at: NOW - HOUR, items: [{ key, name: 'Jwt upgrade ipseity', label: 'in review', move: MOVE, holder: 'you', since: NOW - 2 * HOUR, seen: NOW - 2 * HOUR }] } } as never,
  ...over,
})
const four = (): Row[] => ['a', 'b', 'c', 'd'].map((n, i) => investigator(`inv-${n}`, `NOCF-12${i}`))

const build = (rows: Row[], surface: 'discord' | 'slack', layout: HomeLayout, tickets?: TicketLinks) =>
  dashboardTest!.buildBoard(rows, 0, [], { at: NOW, fits: surface === 'slack' ? slackFits : discordFits, layout, nests: surface === 'slack', ...(tickets ? { tickets } : {}) })
const discord = (rows: Row[], layout: HomeLayout, tickets?: TicketLinks): string => discordHomePages(build(rows, 'discord', layout, tickets)).flat().map(e => `${e.title ?? ''}\n${e.description ?? ''}`).join('\n')
const slack = (rows: Row[], layout: HomeLayout, tickets?: TicketLinks): string => slackHomeBlocks(build(rows, 'slack', layout, tickets)).flatMap(x => x.type === 'context' ? x.elements.map(e => e.text) : x.type === 'section' ? [x.text.text] : x.type === 'header' ? [x.text.text] : []).join('\n')
const SURFACES = [['discord', discord], ['slack', slack]] as const
const count = (t: string, s: string): number => t.split(s).length - 1
/** How many times the text names a session as a link (its name, on either surface), not counting its URL. */
const named = (t: string, name: string): number => count(t, `[${name}](`) + count(t, `|${name}>`)

describe.each(SURFACES)('on %s, a session that only waits on the operator is drawn once', (surface, draw) => {
  test('four investigators, all Needs you: each is in On you once, and no "In trouble" section repeats them', () => {
    const t = draw(four(), NEEDS_LAYOUT)
    for (const n of ['a', 'b', 'c', 'd']) expect(named(t, `inv-${n}`), `inv-${n}`).toBe(1)
    expect(t).not.toContain('In trouble')
    expect(count(t, MOVE)).toBe(4)
  })

  test('a session in trouble of its own is one item under On you, beside the ones that only wait, and no "In trouble" section', () => {
    const t = draw([...four(), row('stuck', '🐾', { status: 'login_required' })], NEEDS_LAYOUT)
    expect(t).not.toContain('In trouble')
    expect(named(t, 'stuck')).toBe(1)
    expect(t).toContain('⚠ Login')
    for (const n of ['a', 'b', 'c', 'd']) expect(named(t, `inv-${n}`)).toBe(1)
  })

  test('a Needs you session that holds no need is still a row: nothing is left undrawn', () => {
    const t = draw([row('silent', '🐾', { status: 'needs_you', progress: { inFlight: 'x', next: '', needsYou: [], at: NOW - HOUR } })], NEEDS_LAYOUT)
    expect(count(t, 'silent')).toBeGreaterThanOrEqual(1)
  })

  test('with a tree, every session is a row as before', () => {
    const t = draw(four(), { modules: ['on_you', 'on_me', 'on_others', 'tree'] })
    expect(t).not.toContain('In trouble')
    for (const n of ['a', 'b', 'c', 'd']) expect(named(t, `inv-${n}`)).toBeGreaterThanOrEqual(2)
  })
})

describe.each(SURFACES)('on %s, a session row is one layer', (surface, draw) => {
  test('a session that sent items draws those and no turn line or holder heading of its own', () => {
    const t = draw([investigator('inv-a', 'NOCF-120')], SESSIONS_LAYOUT)
    expect(t).toContain('Jwt upgrade ipseity')
    expect(count(t, MOVE)).toBe(1)
    expect(t).not.toMatch(/On you ·|🫵/)
  })

  test('a session with no overview keeps its turn line', () => {
    const t = draw([investigator('inv-a', 'NOCF-120', { progress: { inFlight: 'investigating', next: MOVE, holder: 'you', needsYou: [], at: NOW - HOUR } as never })], SESSIONS_LAYOUT)
    expect(count(t, MOVE)).toBe(1)
    expect(t).toMatch(/On you · /)
  })

  test('an item held by someone else names its holder on its line, since the row has no group title', () => {
    const r = investigator('inv-a', 'NOCF-120', { progress: { inFlight: 'x', next: 'wait', needsYou: [], at: NOW - HOUR, overview: { at: NOW - HOUR, items: [{ key: 'NOCF-120', name: 'Wire', move: 'wait for the bank', holder: { external: 'Acme Bank' }, builder: 'helper', since: NOW - HOUR, seen: NOW - HOUR }] } } as never })
    const t = draw([r], SESSIONS_LAYOUT)
    expect(t).toMatch(/Acme Bank/)
    expect(t).not.toMatch(/On others ·|🤼/)
  })
})

describe('the Discord board links ticket keys when [tickets] says where', () => {
  const key = (k: string) => `https://linear.app/acme/issue/${k}`
  test('a key in a session\'s line is a link; off by default', () => {
    expect(discord(four().slice(0, 1), SESSIONS_LAYOUT, TICKETS)).toContain(`[NOCF-120](${key('NOCF-120')}) Jwt upgrade ipseity`)
    expect(discord(four().slice(0, 1), SESSIONS_LAYOUT)).toContain('NOCF-120 Jwt upgrade ipseity')
    expect(discord(four().slice(0, 1), SESSIONS_LAYOUT)).not.toContain('linear.app')
  })
  test('an item key with no page of its own opens the ticket, first on its line; one that sends a url keeps it', () => {
    const items = [{ key: 'NOCF-1', name: 'Plain', move: 'do it', holder: 'you', since: NOW - HOUR, seen: NOW - HOUR }, { key: 'NOCF-2', name: 'Own page', move: 'do it', holder: 'you', url: 'https://example.test/own', since: NOW - HOUR, seen: NOW - HOUR }, { key: 'free text', name: 'Not a key', move: 'do it', holder: 'you', since: NOW - HOUR, seen: NOW - HOUR }]
    const r = investigator('inv-a', 'NOCF-0', { progress: { inFlight: 'x', next: 'x', needsYou: [], at: NOW - HOUR, overview: { at: NOW - HOUR, items } } as never })
    const t = discord([r], NEEDS_LAYOUT, TICKETS)
    expect(t).toContain(`- [NOCF-1](<${key('NOCF-1')}>) **Plain** · do it`)
    expect(t).toContain('- [NOCF-2](<https://example.test/own>) **Own page**')
    expect(t).toContain('- free text **Not a key**')
    expect(discord([r], NEEDS_LAYOUT)).toContain('- NOCF-1 **Plain** · do it')
  })
})

describe('the item line', () => {
  test('is the board language\'s order on Discord, as Slack draws it: key, name, phase, act', () => {
    expect(discord(four().slice(0, 1), NEEDS_LAYOUT)).toContain(`- NOCF-120 **Jwt upgrade ipseity** · \`in review\` · ${MOVE}`)
  })
})
