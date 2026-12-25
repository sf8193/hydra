// `/action_items who:<holder>`: shows everything one holder owes in full, oldest first, without the 10- and 5-line caps.
import { describe, expect, test } from 'bun:test'
import type { APIEmbed } from 'discord.js'
import { answerHomeAutocompleteCommand, answerHomeCommand, discordHomePages, EMBED_LIMITS, HOME_COMMAND, MAX_PAGES, onYouFits, SESSIONS_COMMAND } from '../discord-home.js'
import { DiscordGateway } from '../discord.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { DEFAULT_LAYOUT, NEEDS_LAYOUT, type HomeLayout } from '../../shared/home-layout.js'
import { type HomeBoard } from '../../shared/home-board.js'
import { holdersOf } from '../../shared/home-who.js'
import type { HomeAutocompleteRequest, HomeRequest } from '../gateway.js'

type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
type Item = { key: string; name?: string; move: string; holder?: 'you' | 'me' | { external: string }; since: number; builder?: string; url?: string; moveUrl?: string; notStarted?: true }
const DAY = 86_400_000
const NOW = 5 * DAY
const url = (i: number) => `https://discord.com/channels/1350000000000000000/${1582166272206970952n + BigInt(i)}/${1582166310195036234n + BigInt(i)}`

const session = (id: string, items: Item[], over: Partial<Row> = {}, i = 0): Row => ({
  name: id, sessionId: id, emoji: '🧭', desc: `${id} work`, lastActive: NOW - 60_000, status: 'working', actionable: false, url: url(i), oauthUrl: null,
  watches: [], contextLinks: [], artifacts: [], sessionType: 'thread_owner', openLines: true, now: NOW,
  progress: { inFlight: 'on it', next: 'go on', needsYou: [], at: NOW - 60_000, ...(items.length ? { overview: { at: NOW - 60_000, items: items.map(it => ({ seen: it.since, ...it })) } as never } : {}) },
  ...over,
})

const render = (board: HomeBoard, maxPages = MAX_PAGES) => {
  const pages = discordHomePages(board, maxPages)
  const text = pages.flat().map(e => e.description ?? '').join('\n\n')
  return { pages, text }
}

const expectWithinLimits = (pages: APIEmbed[][]) => {
  for (const page of pages) {
    expect(page.length).toBeLessThanOrEqual(EMBED_LIMITS.embeds)
    expect(page.reduce((n, e) => n + (e.title?.length ?? 0) + (e.description?.length ?? 0), 0)).toBeLessThanOrEqual(EMBED_LIMITS.total)
    for (const e of page) expect(e.description?.length ?? 0).toBeLessThanOrEqual(EMBED_LIMITS.description)
  }
}

const sampleRows = (): Row[] => [
  session('pm', [
    { key: 'INC-1', name: 'Wire hold', move: 'approve the release', holder: 'you', since: NOW - 2 * DAY },
    { key: 'INC-2', name: 'Ledger check', move: 'reconcile balances', holder: 'me', since: NOW - 3 * 3_600_000 },
    { key: 'INC-3', name: 'Wire cancel', move: 'confirm cancellation', holder: { external: 'Ops' }, since: NOW - 3 * DAY },
    { key: 'INC-4', name: 'Ops escalate', move: 'check escalation queue', holder: { external: 'Ops / Legal' }, since: NOW - DAY },
    { key: 'INC-5', name: 'Bank cutoff', move: 'confirm cutoff window', holder: { external: 'Acme Bank' }, since: NOW - 2 * DAY },
    { key: 'INC-6', name: 'Second bank', move: 'sign wire form', holder: { external: 'First Bank' }, since: NOW - 5_000 },
    { key: 'INC-7', name: 'Waiting child', move: 'finish review', holder: { external: 'worker' }, since: NOW - 10_000, builder: 'worker' },
    { key: 'INC-8', name: 'Queued case', move: 'triage incoming', since: NOW - 4_000, notStarted: true },
  ], {}, 0),
  session('worker', [], { parentId: 'pm', emoji: '🔧' }, 1),
]

describe('unchanged without who', () => {
  test('omitted or blank who produces the exact same board and embeds in both normal and small sizes', () => {
    for (const size of [undefined, 'small' as const]) {
      const layout: HomeLayout = { ...NEEDS_LAYOUT, ...(size ? { size } : {}) }
      const base = dashboardTest!.buildBoard(sampleRows(), 0, [], { at: NOW, fits: onYouFits, layout, uncut: true, agent: 'hydra' })
      const withUndefined = dashboardTest!.buildBoard(sampleRows(), 0, [], { at: NOW, fits: onYouFits, layout, uncut: true, agent: 'hydra', who: undefined })
      const withBlank = dashboardTest!.buildBoard(sampleRows(), 0, [], { at: NOW, fits: onYouFits, layout, uncut: true, agent: 'hydra', who: '   ' })
      expect(base.who).toBeUndefined()
      expect(withUndefined).toEqual(base)
      expect(withBlank).toEqual(base)
      expect(discordHomePages(withUndefined)).toEqual(discordHomePages(base))
      expect(discordHomePages(withBlank)).toEqual(discordHomePages(base))
    }
  })

  test('HOME_COMMAND offers scope and who (with autocomplete); SESSIONS_COMMAND keeps only scope', () => {
    expect(HOME_COMMAND.options?.map(o => o.name)).toEqual(['scope', 'who'])
    expect((HOME_COMMAND.options![1] as { autocomplete?: boolean }).autocomplete).toBe(true)
    expect(SESSIONS_COMMAND.options?.map(o => o.name)).toEqual(['scope'])
  })
})

describe('who: you and me', () => {
  test('who: you shows every operator item without the 10-line cap, oldest first, and hides On me and On others', () => {
    const items: Item[] = [
      ...Array.from({ length: 15 }, (_, i) => ({ key: `YOU-${i}`, move: `approve item ${i}`, holder: 'you' as const, since: NOW - (20 - i) * 60_000 })),
      { key: 'ME-1', move: 'reconcile', holder: 'me', since: NOW - 10_000 },
      { key: 'OPS-1', move: 'confirm wire', holder: { external: 'Ops' }, since: NOW - 10_000 },
    ]
    const stuck = session('stuck', [], { status: 'blocked', lastActive: NOW - 30 * 60_000, progress: undefined }, 2)
    // Pass restrictive fits and no uncut to prove `who` itself bypasses the 10-line cap.
    const board = dashboardTest!.buildBoard([session('pm', items, {}, 0), stuck], 0, [], { at: NOW, fits: onYouFits, layout: DEFAULT_LAYOUT, agent: 'hydra', who: 'YOU' })
    const { text } = render(board)
    expect(text).toContain('## 🫵 On you · 16')
    expect(text).not.toContain('On me')
    expect(text).not.toContain('On others')
    expect(text).not.toContain('Active Sessions')
    expect(text).not.toContain('not in this layout')
    for (let i = 0; i < 15; i++) expect(text).toContain(`YOU-${i}`)
    expect(text).toContain('[stuck](')
    expect(text.indexOf('YOU-0')).toBeLessThan(text.indexOf('YOU-14'))
  })

  test('who: me shows every item hydra sessions hold (including live-session holders) without the 5-line cap', () => {
    const items: Item[] = [
      ...Array.from({ length: 8 }, (_, i) => ({ key: `ME-${i}`, move: `build step ${i}`, holder: 'me' as const, since: NOW - (12 - i) * 60_000 })),
      { key: 'CHILD-1', move: 'wait on worker', holder: { external: 'worker' }, since: NOW - 20 * 60_000, builder: 'worker' },
      { key: 'YOU-1', move: 'approve', holder: 'you', since: NOW - 5_000 },
      { key: 'OPS-1', move: 'confirm', holder: { external: 'Ops' }, since: NOW - 5_000 },
    ]
    const board = dashboardTest!.buildBoard([session('pm', items, {}, 0), session('worker', [], { parentId: 'pm' }, 1)], 0, [], { at: NOW, fits: onYouFits, layout: NEEDS_LAYOUT, agent: 'hydra', who: 'me' })
    const { text } = render(board)
    expect(text).toContain('## 🤖 On me (hydra) · 9')
    expect(text).not.toContain('On you')
    expect(text).not.toContain('On others')
    for (let i = 0; i < 8; i++) expect(text).toContain(`ME-${i}`)
    expect(text).toContain('CHILD-1')
    expect(text.indexOf('CHILD-1')).toBeLessThan(text.indexOf('ME-0'))
    expect(text.indexOf('ME-0')).toBeLessThan(text.indexOf('ME-7'))
  })

  test('empty you or me says nothing', () => {
    const onlyOps = [session('pm', [{ key: 'OPS-1', move: 'confirm', holder: { external: 'Ops' }, since: NOW - 5_000 }], {}, 0)]
    expect(render(dashboardTest!.buildBoard(onlyOps, 0, [], { at: NOW, fits: onYouFits, layout: NEEDS_LAYOUT, agent: 'hydra', who: 'you' })).text).toContain('## 🫵 On you · nothing')
    expect(render(dashboardTest!.buildBoard(onlyOps, 0, [], { at: NOW, fits: onYouFits, layout: NEEDS_LAYOUT, agent: 'hydra', who: 'me' })).text).toContain('## 🤖 On me (hydra) · nothing')
  })
})

describe('external holder matching: exact first, then partial matches each under its own name', () => {
  test('exact case-insensitive match wins over partial matches (picking Ops does not pull in Ops / Legal)', () => {
    const board = dashboardTest!.buildBoard(sampleRows(), 0, [], { at: NOW, fits: onYouFits, layout: NEEDS_LAYOUT, who: 'ops' })
    const { text } = render(board)
    expect(text).toContain('## 🤼 Ops · 1')
    expect(text).toContain('INC-3')
    expect(text).not.toContain('Ops / Legal')
    expect(text).not.toContain('INC-4')
    expect(text).not.toContain('On you')
  })

  test('partial name with two matches shows each holder under its own heading, oldest first, in normal and small sizes', () => {
    for (const size of [undefined, 'small' as const]) {
      const board = dashboardTest!.buildBoard(sampleRows(), 0, [], { at: NOW, fits: onYouFits, layout: { ...NEEDS_LAYOUT, ...(size ? { size } : {}) }, who: 'bank' })
      const { text } = render(board)
      expect(text).toContain(size === 'small' ? '## 🤼 Acme Bank · 1 case' : '## 🤼 Acme Bank · 1')
      expect(text).toContain(size === 'small' ? '## 🤼 First Bank · 1 case' : '## 🤼 First Bank · 1')
      expect(text).toContain('INC-5')
      expect(text).toContain('INC-6')
      expect(text.indexOf('Acme Bank')).toBeLessThan(text.indexOf('First Bank'))
      expect(text).not.toContain('INC-1')
      expect(text).not.toContain('INC-3')
    }
  })

  test('same external holder with different casing merges into one group without the 5-line cap', () => {
    const items: Item[] = Array.from({ length: 9 }, (_, i) => ({
      key: `OP-${i}`, move: `handle ticket ${i}`, holder: { external: i % 2 === 0 ? 'Ops' : 'ops' }, since: NOW - (10 - i) * 60_000,
    }))
    const board = dashboardTest!.buildBoard([session('pm', items, {}, 0)], 0, [], { at: NOW, fits: onYouFits, layout: NEEDS_LAYOUT, who: 'OPS' })
    const { text } = render(board)
    expect(text).toContain('## 🤼 Ops · 9')
    for (let i = 0; i < 9; i++) expect(text).toContain(`OP-${i}`)
  })

  // Regression guard: a decision card in On you has `case` without `key`; small mode passes onYou into `elsewhere` for me/others and must not crash on `s.key`.
  test('small mode with who: me or external holder does not crash when On you holds a keyless decision card for the same case', () => {
    const pm = session('pm', [
      { key: 'INC-9·2', move: 'check bank', holder: { external: 'Ops' }, since: NOW - 5_000 },
      { key: 'INC-9·3', move: 'verify fix', holder: 'me', since: NOW - 4_000 },
    ], { decisions: [{ id: 'd1', question: 'Refund?', since: NOW - 6_000, case: 'INC-9', url: url(9) }] }, 0)
    const layout: HomeLayout = { ...NEEDS_LAYOUT, size: 'small' }
    expect(render(dashboardTest!.buildBoard([pm], 0, [], { at: NOW, fits: onYouFits, layout, who: 'Ops' })).text).toContain('INC-9')
    expect(render(dashboardTest!.buildBoard([pm], 0, [], { at: NOW, fits: onYouFits, layout, who: 'me' })).text).toContain('INC-9')
  })
})

describe('no match and live session names', () => {
  test('no match gives one escaped line listing the current holders', () => {
    const board = dashboardTest!.buildBoard(sampleRows(), 0, [], { at: NOW, fits: onYouFits, layout: NEEDS_LAYOUT, who: 'nobody @everyone\n*now*' })
    const { text } = render(board)
    const firstLine = text.split('\n')[0]!
    expect(firstLine).not.toContain('@everyone')
    expect(firstLine).toStartWith('No items held by "nobody @\u200beveryone \\*now\\*". Current holders: ')
    expect(firstLine).toContain('you, me, Ops, Acme Bank, Ops / Legal, First Bank.')
  })

  test('no match on an empty board says nothing is held right now', () => {
    const board = dashboardTest!.buildBoard([session('idle', [], {}, 0)], 0, [], { at: NOW, fits: onYouFits, layout: NEEDS_LAYOUT, who: 'Ops' })
    expect(render(board).text.split('\n')[0]).toBe('No items held by "Ops". Nothing is held right now.')
  })

  test('typing a live session name says those items are under me (no second kind of match)', () => {
    const board = dashboardTest!.buildBoard(sampleRows(), 0, [], { at: NOW, fits: onYouFits, layout: NEEDS_LAYOUT, who: 'worker' })
    expect(board.who).toMatchObject({ kind: 'none', liveSession: 'worker' })
    const line = render(board).text.split('\n')[0]!
    expect(line).toContain('worker is a live session, so items waiting on it are under `me`')
    expect(line).toContain('Current holders: you, me, Ops, Acme Bank, Ops / Legal, First Bank.')
  })
})

describe('scope visibility', () => {
  test('a scoped board names the tree in the heading and in the no-match line, even when layout includes tree', () => {
    const pm = session('oncall-pm', [
      { key: 'INC-1', move: 'approve release', holder: 'you', since: NOW - 5_000 },
      { key: 'INC-2', move: 'confirm wire', holder: { external: 'Ops' }, since: NOW - 5_000 },
    ], {}, 0)
    // Layout includes `tree`: who must still list the scoped session's own items (ownRow = false).
    const you = dashboardTest!.buildBoard([pm], 0, [], { at: NOW, fits: onYouFits, layout: DEFAULT_LAYOUT, scope: { own: 'oncall-pm', rootName: 'oncall-pm' }, title: "oncall-pm's board", who: 'you' })
    expect(render(you).text).toContain('## 🫵 On you (in oncall-pm) · 1')
    expect(render(you).text).toContain('INC-1')

    const ops = dashboardTest!.buildBoard([pm], 0, [], { at: NOW, fits: onYouFits, layout: DEFAULT_LAYOUT, scope: { own: 'oncall-pm', rootName: 'oncall-pm' }, title: "oncall-pm's board", who: 'Ops' })
    expect(render(ops).text).toContain('## 🤼 Ops (in oncall-pm) · 1')
    expect(render(ops).text).toContain('INC-2')

    const miss = dashboardTest!.buildBoard([pm], 0, [], { at: NOW, fits: onYouFits, layout: DEFAULT_LAYOUT, scope: { own: 'oncall-pm', rootName: 'oncall-pm' }, title: "oncall-pm's board", who: 'Legal' })
    expect(render(miss).text.split('\n')[0]).toBe('No items held by "Legal" in oncall-pm\'s tree (use scope: all for every session). Current holders: you, Ops.')
  })
})

describe('more items than fit Discord page limits', () => {
  test('overflow past MAX_PAGES stays inside limits and counts every item left out', () => {
    const n = 160
    const items: Item[] = Array.from({ length: n }, (_, i) => ({
      key: `OPS-${String(i).padStart(3, '0')}`,
      name: `Wire case ${i}`,
      move: `confirm the settlement batch number ${i} and follow up on the outstanding confirmation details for accounting`,
      holder: { external: 'Ops' },
      since: NOW - (n - i) * 60_000,
    }))
    const board = dashboardTest!.buildBoard([session('pm', items, {}, 0)], 0, [], { at: NOW, fits: onYouFits, layout: NEEDS_LAYOUT, who: 'Ops' })
    const { pages, text } = render(board)
    expect(pages).toHaveLength(MAX_PAGES)
    expectWithinLimits(pages)
    const drawn = (text.match(/^- OPS-\d{3} /gm) ?? []).length
    const left = Number(text.match(/_Not shown: (\d+) more in 🤼 Ops/)?.[1])
    expect(left).toBeGreaterThan(0)
    expect(drawn + left).toBe(n)
  })

  test('unread sessions passed into buildBoard with who are reported in the footer', () => {
    const board = dashboardTest!.buildBoard(sampleRows(), 12, [], { at: NOW, fits: onYouFits, layout: NEEDS_LAYOUT, who: 'Ops' })
    expect(render(board).text).toContain('_+12 sessions not read_')
  })
})

describe('Discord command & autocomplete wiring', () => {
  test('answerHomeCommand forwards who on /action_items and omits it on /sessions', async () => {
    const seen: HomeRequest[] = []
    const makeInteraction = (who: string | null, scope: string | null) => ({
      user: { id: 'op' },
      channelId: 'C-1',
      options: { getString: (k: string) => k === 'who' ? who : k === 'scope' ? scope : null },
      deferReply: async () => {},
      editReply: async () => {},
      followUp: async () => {},
    }) as never
    await answerHomeCommand(makeInteraction('Ops', 'all'), async req => { seen.push(req) })
    await answerHomeCommand(makeInteraction('Ops', null), async req => { seen.push(req) }, { modules: ['tree', 'idle'] })
    expect(seen[0]).toMatchObject({ userId: 'op', channelId: 'C-1', all: true, who: 'Ops' })
    expect(seen[1]!.who).toBeUndefined()
  })

  test('DiscordGateway routes autocomplete for /action_items who and caps at 25 choices', async () => {
    const gw = new DiscordGateway({ heartbeatPath: null })
    const got: { req?: HomeAutocompleteRequest; replied?: unknown[] } = {}
    gw.onHomeRequest(() => ['op'], async () => {}, async req => {
      got.req = req
      return Array.from({ length: 30 }, (_, i) => `Holder ${i}`)
    })
    const interaction = {
      isButton: () => false,
      isAutocomplete: () => true,
      isChatInputCommand: () => false,
      commandName: 'action_items',
      user: { id: 'op' },
      channelId: 'C-1',
      options: {
        getFocused: () => ({ name: 'who', value: 'Hold' }),
        getString: (k: string) => k === 'scope' ? 'all' : null,
      },
      respond: async (choices: unknown[]) => { got.replied = choices },
    }
    ;(gw as any).handleInteraction(interaction)
    await Bun.sleep(10)
    expect(got.req).toEqual({ userId: 'op', channelId: 'C-1', all: true, query: 'Hold' })
    expect(got.replied).toHaveLength(25)
    expect(got.replied![0]).toEqual({ name: 'Holder 0', value: 'Holder 0' })

    // Non-who focused option responds with [].
    let empty: unknown[] | undefined
    await answerHomeAutocompleteCommand({
      ...interaction,
      options: { ...interaction.options, getFocused: () => ({ name: 'scope', value: '' }) },
      respond: async (choices: unknown[]) => { empty = choices },
    } as never, async () => ['you'])
    expect(empty).toEqual([])
  })

  test('holdersOf returns active holders oldest-first', () => {
    const board = dashboardTest!.buildBoard(sampleRows(), 0, [], { at: NOW, fits: onYouFits, layout: NEEDS_LAYOUT, uncut: true })
    expect(holdersOf(board)).toEqual(['you', 'me', 'Ops', 'Acme Bank', 'Ops / Legal', 'First Bank'])
  })
})
