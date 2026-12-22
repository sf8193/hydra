import { describe, expect, test } from 'bun:test'
import type { APIEmbed } from 'discord.js'
import { discordHomePages, onYouFits } from '../discord-home.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { HELD_LINES, ON_YOU_LINES, type HomeBoard } from '../../shared/home-board.js'

type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
type Held = { key: string; move: string; holder: 'you' | 'me' | { external: string }; since: number; builder?: string }
type Turn = 'me' | { external: string }
const NOW = 600_000
const url = (i: number) => `https://discord.com/channels/1350000000000000000/${1582166272206970952n + BigInt(i)}/${1582166310195036234n + BigInt(i)}`
const session = (id: string, items: Held[], over: Partial<Row> = {}, i = 0): Row => ({
  name: id, sessionId: id, emoji: '🧭', desc: `${id} work`, lastActive: NOW - 60_000, status: 'working', actionable: false, url: url(i), oauthUrl: null,
  watches: [], contextLinks: [], artifacts: [], sessionType: 'thread_owner', openLines: true, now: NOW,
  progress: { inFlight: 'on it', next: 'go on', needsYou: [], at: 0, ...(items.length ? { overview: { at: 0, items: items.map(i => ({ seen: 1, ...i })) } as never } : {}) },
  ...over,
})
const board = (rows: Row[]): HomeBoard => dashboardTest!.buildBoard(rows, 0, [], { at: NOW, fits: onYouFits })
const HOLDER_TITLE = /^(🫵|🤖|🤼)/
// The board is one card: each module is a `## ` heading in the description, so a module is read back from the text.
type Module = { title?: string; description: string }
const modulesOf = (pages: APIEmbed[][]): Module[] => pages.flat().map(e => e.description ?? '').join('\n\n').split(/\n\n(?=## )/).map(m => m.startsWith('## ') ? { title: m.slice(3, m.includes('\n') ? m.indexOf('\n') : undefined), description: m.includes('\n') ? m.slice(m.indexOf('\n') + 1) : '' } : { description: m })
const groups = (b: HomeBoard) => modulesOf(discordHomePages(b)).filter(m => HOLDER_TITLE.test(m.title ?? ''))
const rowsText = (b: HomeBoard) => modulesOf(discordHomePages(b)).filter(m => !HOLDER_TITLE.test(m.title ?? '')).map(m => m.description).join('\n\n')
const lines = (e: Module) => e.description.split('\n')

describe('the board-wide On you, On me and On others on /action_items', () => {
  const a = session('alpha', [
    { key: 'K-1', move: 'approve', holder: 'you', since: 300_000 },
    { key: 'K-2', move: 'reconcile', holder: 'me', since: 200_000 },
    { key: 'K-3', move: 'sign off', holder: { external: 'legal' }, since: 100_000 },
  ], {}, 1)
  const b = session('beta', [
    { key: 'K-4', move: 'wait for the bank', holder: { external: 'bank' }, since: 50_000 },
    { key: 'K-5', move: 'write the test', holder: 'me', since: 400_000 },
  ], {}, 2)

  test('three groups, each across sessions, oldest first, the holder of others\' items named, each line ending in its session', () => {
    const g = groups(board([a, b]))
    expect(g.map(e => e.title)).toEqual(['🫵 On you · 1', '🤖 On me · 2', '🤼 On others · 2'])
    expect(lines(g[1]!)).toEqual([expect.stringMatching(/^- \*\*K-2\*\* · reconcile · \[alpha\]\(</), expect.stringMatching(/^- \*\*K-5\*\* · write the test · \[beta\]\(</)])
    expect(lines(g[2]!).filter(l => l.startsWith('- '))).toEqual([expect.stringMatching(/^- \*\*K-4\*\* · \*\*bank\*\* · wait for the bank · \[beta\]\(</), expect.stringMatching(/^- \*\*K-3\*\* · \*\*legal\*\* · sign off · \[alpha\]\(</)])
  })

  test('an item listed at the top is not drawn again in its session\'s row', () => {
    // A row draws the items that name a builder; here two do, one held by me and one by others, and the top lists both.
    const lead = session('lead', [
      { key: 'L-1', move: 'review', holder: 'me', since: 100, builder: 'kid' },
      { key: 'L-2', move: 'wait', holder: { external: 'bank' }, since: 200, builder: 'kid' },
    ], {}, 5)
    const kid = session('kid', [], { parentId: 'lead' }, 6)
    const b2 = board([lead, kid])
    expect(groups(b2).map(e => e.title)).toEqual(['🫵 On you · nothing', '🤖 On me · 1', '🤼 On others · 1'])
    const text = rowsText(b2)
    expect(text).not.toContain('L-1')
    expect(text).not.toContain('L-2')
    // With no room at the top, the same items stay in the row.
    const none = dashboardTest!.buildBoard([lead, kid], 0, [], { at: NOW, fits: needs => needs.length === 0 && false })
    expect(rowsText(none)).toContain('L-1')
  })

  test('two sessions that hold the same key are two items, each listed', () => {
    const twin = session('gamma', [{ key: 'k-2', move: 'again', holder: 'me', since: 900_000 }], {}, 3)
    const g = groups(board([a, b, twin]))
    expect(g[1]!.title).toBe('🤖 On me · 3')
    expect(lines(g[1]!).join('\n')).toContain('- **k-2** · again')
    expect(lines(g[1]!).join('\n')).toContain('- **K-2** · reconcile')
  })

  test('a parent\'s item that follows a builder carrying the same item is one item', () => {
    const parent = session('pm', [{ key: 'T-1', move: 'ship', holder: 'me', since: 100, builder: 'kid' }], {}, 3)
    const kid = session('kid', [{ key: 'T-1', move: 'ship', holder: 'me', since: 90 }], { parentId: 'pm' }, 4)
    const g = groups(board([parent, kid]))
    expect(g.find(e => e.title!.startsWith('🤖'))!.title).toBe('🤖 On me · 1')
  })

  test('a session\'s own turn held by someone else is in On others; its own "me" turn is not in On me', () => {
    const waiting = session('waiter', [], { progress: { inFlight: 'sent it', next: 'wait for the vendor', needsYou: [], at: 5, holder: { external: 'vendor' } } as never }, 3)
    const working = session('worker', [], {}, 4)
    const b2 = board([waiting, { ...working, progress: { ...working.progress!, holder: 'me' } as never }])
    expect(groups(b2).map(e => e.title)).toEqual(['🫵 On you · nothing', '🤼 On others · 1'])
    expect(lines(groups(b2)[1]!).filter(l => l.startsWith('- '))).toEqual([expect.stringMatching(/^- \*\*vendor\*\* · wait for the vendor · \[waiter\]\(</)])
    expect(rowsText(b2)).not.toContain('wait for the vendor')   // its row does not say it again
  })

  test('On me names the agent the board belongs to, so "me" is never read as the operator; On you and On others do not', () => {
    const withAgent = dashboardTest!.buildBoard([a, b], 0, [], { at: NOW, fits: onYouFits, agent: 'hydra' })
    expect(groups(withAgent).map(e => e.title)).toEqual(['🫵 On you · 1', '🤖 On me (hydra) · 2', '🤼 On others · 2'])
    expect(groups(board([a, b])).map(e => e.title)).toEqual(['🫵 On you · 1', '🤖 On me · 2', '🤼 On others · 2'])   // a gateway that names no bot draws as before
  })

  test('a group with nothing in it is not drawn; On you always is', () => {
    const g = groups(board([session('solo', [{ key: 'K-9', move: 'x', holder: 'me', since: 1 }])]))
    expect(g.map(e => e.title)).toEqual(['🫵 On you · nothing', '🤖 On me · 1'])
  })

  test('past the lines kept (fewer than On you, so the rows keep their room), the rest is counted, and the title counts every item', () => {
    const many = Array.from({ length: 30 }, (_, i): Held => ({ key: `M-${i}`, move: 'go', holder: { external: 'ops' }, since: 1000 + i }))
    const g = groups(board([session('busy', many)]))
    const e = g.find(x => x.title!.startsWith('🤼'))!
    expect(e.title).toBe('🤼 On others · 30')
    expect(lines(e).filter(l => l.startsWith('- '))).toHaveLength(HELD_LINES)
    expect(lines(e).at(-1)).toBe(`_+${30 - HELD_LINES} more_`)
    expect(lines(e).some(l => l.startsWith('- **M-0** · **ops** · go · [busy]('))).toBe(true)   // the oldest kept
  })

  test('the blocks leave the rows their room: 40 sessions each holding an item per holder are all drawn, inside the pages', () => {
    const rows = Array.from({ length: 40 }, (_, i) => session(`session-${i}`, [
      { key: `A-${i}`, move: 'approve the release and tell the vendor', holder: 'you', since: 1000 + i },
      { key: `B-${i}`, move: 'reconcile the ledger against the bank file', holder: 'me', since: 1000 + i },
      { key: `C-${i}`, move: 'wait for the bank to answer the wire query', holder: { external: 'bank' }, since: 1000 + i },
    ], {}, i))
    const pages = discordHomePages(board(rows))
    expect(pages.length).toBeLessThan(4)   // main draws these 40 rows in 3 pages too
    expect((rowsText(board(rows)).match(/🧭 \*\*\[/g) ?? []).length).toBe(40)
    expect(groups(board(rows)).map(e => e.title)).toEqual(['🫵 On you · 40', '🤖 On me · 40', '🤼 On others · 40'])
  })

  test('every need and every session in trouble appears, with held items gathered beside them', () => {
    const rows = [
      session('asker', [{ key: 'N-1', move: 'pick one', holder: 'you', since: 10 }], { status: 'needs_you' }, 4),
      session('stuck', [], { status: 'blocked' }, 5),
      session('lost', [{ key: 'N-2', move: 'wait', holder: { external: 'vendor' }, since: 20 }], { status: 'disconnected' }, 6),
    ]
    const b2 = board(rows)
    const all = discordHomePages(b2).flat().map(e => `${e.title ?? ''}\n${e.description ?? ''}`).join('\n')
    for (const name of ['asker', 'stuck', 'lost']) expect(all).toContain(`[${name}](`)
    expect(all).toContain('N-1')
    expect(all).toContain('N-2')
  })
})

describe('fuzz: random boards lose no need, no session in trouble and no held item', () => {
  // A small seeded generator, so a failure repeats.
  const rng = (seed: number) => () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296
  const STATUSES = ['working', 'idle', 'needs_you', 'blocked', 'disconnected', 'login_required', 'usage_limit'] as const
  const counts = { boards: 0, sessions: 0, trouble: 0, needs: 0, held: 0, builders: 0, children: 0, collapsed: 0, turns: 0 }
  type Gen = { rows: Row[]; items: Map<string, Held[]>; turn: Map<string, Turn> }

  /** A board of sessions with parents (folded into their parent's row), items that name a builder (some carrying the same key) and declared turns. */
  function generate(r: () => number, n: number): Gen {
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!
    const size = 1 + Math.floor(r() * 14)
    const items = new Map<string, Held[]>(), turn = new Map<string, Turn>()
    const rows = Array.from({ length: size }, (_, i): Row => {
      const mine: Held[] = Array.from({ length: Math.floor(r() * 6) }, (_, k) => {
        const builder = r() < 0.3 && size > 1 ? `s${(i + 1 + Math.floor(r() * (size - 1))) % size}` : undefined
        return { key: `K-${Math.floor(r() * 12)}`, move: `move ${n}.${i}.${k}`, since: 1 + Math.floor(r() * 500_000), holder: pick(['you', 'me', { external: pick(['legal', 'bank', 'ops']) }] as const), ...(builder ? { builder } : {}) }
      })
      items.set(`s${i}`, mine)
      const parentId = i > 0 && r() < 0.5 ? `s${Math.floor(r() * i)}` : undefined
      const base = session(`s${i}`, mine, { status: pick(STATUSES), lastActive: NOW - Math.floor(r() * 3_000_000), ...(parentId ? { parentId } : {}) }, i)
      const own: Turn | undefined = r() < 0.5 ? pick(['me', { external: pick(['legal', 'bank']) }] as const) : undefined
      if (own) turn.set(`s${i}`, own)
      return own ? { ...base, progress: { ...base.progress!, holder: own } as never } : base
    })
    return { rows, items, turn }
  }

  test('600 boards: every need counted or listed, every session in trouble named, every held item listed or counted, each listed once', () => {
    const r = rng(1220)
    for (let n = 0; n < 600; n++) {
      const { rows, items, turn } = generate(r, n)
      const b = board(rows)
      const pages = discordHomePages(b)
      const text = pages.flat().map(e => `${e.title ?? ''}\n${e.description ?? ''}`).join('\n')
      counts.boards++
      for (const s of rows) {
        counts.sessions++
        if (s.parentId) counts.children++
        if (!['working', 'idle', 'needs_you'].includes(s.status)) { counts.trouble++; expect(text.includes(`[${s.name}](`)).toBe(true) }
      }
      // What each group should count: one item per session and key, a parent's item and the builder's own item with its key held the same way being one, and a declared turn held by someone else (On others only).
      const holds = (kind: 'you' | 'me' | 'others', i: Held) => kind === 'others' ? typeof i.holder === 'object' : i.holder === kind
      const expected = (kind: 'you' | 'me' | 'others'): number => {
        const all = new Set(rows.flatMap(s => (items.get(s.sessionId) ?? []).filter(i => holds(kind, i)).map(i => `${s.sessionId}\n${i.key.toLowerCase()}`)))
        for (const s of rows) for (const i of (items.get(s.sessionId) ?? []).filter(i => holds(kind, i) && i.builder)) {
          const child = rows.find(c => c.name === i.builder)
          if (child && child !== s && all.has(`${child.sessionId}\n${i.key.toLowerCase()}`)) { all.delete(`${child.sessionId}\n${i.key.toLowerCase()}`); counts.collapsed++ }
        }
        const selfs = kind === 'others' ? rows.filter(s => typeof turn.get(s.sessionId) === 'object').length : 0
        counts.turns += selfs
        return all.size + selfs
      }
      for (const s of rows) counts.builders += (items.get(s.sessionId) ?? []).filter(i => i.builder).length
      const held = (h: HomeBoard['onMe']) => h ? h.items.length + h.more : 0
      counts.held += held(b.onMe) + held(b.onOthers)
      expect(held(b.onMe)).toBe(expected('me'))
      expect(held(b.onOthers)).toBe(expected('others'))
      // A line is listed once under its session's name.
      for (const e of modulesOf(pages).filter(m => HOLDER_TITLE.test(m.title ?? ''))) {
        let session = ''
        const seen = lines(e).flatMap(l => l.startsWith('- ') ? [`${session}|${l}`] : (session = l, []))
        expect(new Set(seen).size).toBe(seen.length)
      }
      const you = b.onYou ? b.onYou.needs.length + b.onYou.more : 0
      counts.needs += you
      // Every keyed need is counted once per session and key (the same key on two sessions is two needs, a parent's item and its builder's own being one); beyond them only a session that needs you with no line of its own adds one.
      const keyed = expected('you')
      const silent = rows.filter(s => s.status === 'needs_you' && s.parentId).length
      expect(you).toBeGreaterThanOrEqual(keyed)
      expect(you).toBeLessThanOrEqual(keyed + silent + rows.filter(s => s.status === 'needs_you').length)
    }
    console.log(`holder groups fuzz: ${counts.boards} boards, ${counts.sessions} sessions (${counts.trouble} in trouble, all named; ${counts.children} with a parent), ${counts.builders} items naming a builder (${counts.collapsed} collapsed with the builder's own), ${counts.turns} declared turns held by others, ${counts.needs} needs and ${counts.held} held items counted`)
  })
})
