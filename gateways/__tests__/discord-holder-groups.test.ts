import { describe, expect, test } from 'bun:test'
import type { APIEmbed } from 'discord.js'
import { discordHomePages, onYouFits } from '../discord-home.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { ON_YOU_LINES, type HomeBoard } from '../../shared/home-board.js'

type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
type Held = { key: string; move: string; holder: 'you' | 'me' | { external: string }; since: number; builder?: string }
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
const groups = (b: HomeBoard) => discordHomePages(b).flat().filter(e => HOLDER_TITLE.test(e.title ?? ''))
const rowsText = (b: HomeBoard) => discordHomePages(b).flat().filter(e => !HOLDER_TITLE.test(e.title ?? '')).map(e => e.description ?? '').join('\n\n')
const lines = (e: APIEmbed) => (e.description ?? '').split('\n')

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

  test('three groups, each across sessions, oldest first, the holder of others\' items named, the session named once above its run', () => {
    const g = groups(board([a, b]))
    expect(g.map(e => e.title)).toEqual(['🫵 1 on you', '🤖 2 on me', '🤼 2 on others'])
    expect(lines(g[1]!)).toEqual([expect.stringContaining('**[alpha]'), '- K-2 · reconcile', expect.stringContaining('**[beta]'), '- K-5 · write the test'])
    expect(lines(g[2]!).filter(l => l.startsWith('- '))).toEqual(['- K-4 · **bank** · wait for the bank', '- K-3 · **legal** · sign off'])
  })

  test('an item listed at the top is not drawn again in its session\'s row', () => {
    const text = rowsText(board([a, b]))
    for (const k of ['K-1', 'K-2', 'K-3', 'K-4', 'K-5']) expect(text).not.toContain(`- ${k}`)
    expect(text).toContain('**1 on you · 1 on me · 1 on others**')   // the row keeps its count: what it holds is listed at the top
  })

  test('an item named in two sessions is listed once, the oldest', () => {
    const twin = session('gamma', [{ key: 'k-2', move: 'again', holder: 'me', since: 900_000 }], {}, 3)
    const g = groups(board([a, b, twin]))
    expect(g[1]!.title).toBe('🤖 2 on me')
    expect(lines(g[1]!).join('\n')).not.toContain('again')
  })

  test('the same key held by two different others is two items, each listed', () => {
    const x = session('xa', [{ key: 'K-3', move: 'sign off', holder: { external: 'legal' }, since: 100 }], {}, 7)
    const y = session('xb', [{ key: 'K-3', move: 'wire it', holder: { external: 'bank' }, since: 200 }], {}, 8)
    const g = groups(board([x, y])).find(e => e.title!.startsWith('🤼'))!
    expect(g.title).toBe('🤼 2 on others')
    expect(lines(g).filter(l => l.startsWith('- '))).toEqual(['- K-3 · **legal** · sign off', '- K-3 · **bank** · wire it'])
  })

  test('a block the gateway has no room to list is still drawn with its count', () => {
    const b2 = dashboardTest!.buildBoard([a, b], 0, [], { at: NOW, fits: needs => needs.length === 0 || !needs.some(n => n.holder === undefined && n.key === 'K-2') })
    expect(b2.onMe).toEqual({ items: [], more: 2 })
    expect(groups(b2).find(e => e.title!.startsWith('🤖'))).toEqual(expect.objectContaining({ title: '🤖 2 on me' }))
  })

  test('a group with nothing in it is not drawn; On you always is', () => {
    const g = groups(board([session('solo', [{ key: 'K-9', move: 'x', holder: 'me', since: 1 }])]))
    expect(g.map(e => e.title)).toEqual(['🫵 nothing on you', '🤖 1 on me'])
  })

  test('past the lines kept, the rest is counted, and the title counts every item', () => {
    const many = Array.from({ length: 30 }, (_, i): Held => ({ key: `M-${i}`, move: 'go', holder: { external: 'ops' }, since: 1000 + i }))
    const g = groups(board([session('busy', many)]))
    const e = g.find(x => x.title!.startsWith('🤼'))!
    expect(e.title).toBe('🤼 30 on others')
    expect(lines(e).filter(l => l.startsWith('- '))).toHaveLength(ON_YOU_LINES)
    expect(lines(e).at(-1)).toBe(`_+${30 - ON_YOU_LINES} more_`)
    expect(lines(e)).toContain('- M-0 · **ops** · go')   // the oldest kept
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
  const counts = { boards: 0, sessions: 0, trouble: 0, needs: 0, held: 0 }

  test('600 boards: every need counted or listed, every session in trouble named, every held item listed or counted, each listed once', () => {
    const r = rng(1220)
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!
    for (let n = 0; n < 600; n++) {
      const rows: Row[] = Array.from({ length: 1 + Math.floor(r() * 14), }, (_, i) => {
        const items: Held[] = Array.from({ length: Math.floor(r() * 6) }, (_, k) => ({
          key: `K-${Math.floor(r() * 20)}`, move: `move ${n}.${i}.${k}`, since: 1 + Math.floor(r() * 500_000),
          holder: pick(['you', 'me', { external: pick(['legal', 'bank', 'ops']) }] as const),
        }))
        return session(`s${i}`, items, { status: pick(STATUSES), lastActive: NOW - Math.floor(r() * 3_000_000) }, i)
      })
      const b = board(rows)
      const pages = discordHomePages(b)
      const text = pages.flat().map(e => `${e.title ?? ''}\n${e.description ?? ''}`).join('\n')
      counts.boards++
      for (const s of rows) {
        counts.sessions++
        const drawn = text.includes(`[${s.name}](`)
        // A row folded into its parent's, or idle over a day, is named there or in the idle line; a session in trouble always has its name.
        if (!['working', 'idle', 'needs_you'].includes(s.status)) { counts.trouble++; expect(drawn).toBe(true) }
      }
      const keys = (kind: 'you' | 'me' | 'others') => new Set(rows.flatMap(s => (s.progress!.overview as unknown as { items: Held[] } | undefined)?.items ?? []).filter(i => kind === 'others' ? typeof i.holder === 'object' : i.holder === kind).map(i => kind === 'others' ? `${i.key.toLowerCase()}\n${(i.holder as { external: string }).external}` : i.key.toLowerCase()))
      const held = (h: HomeBoard['onMe']) => h ? h.items.length + h.more : 0
      counts.held += held(b.onMe) + held(b.onOthers)
      expect(held(b.onMe)).toBe(keys('me').size)
      expect(held(b.onOthers)).toBe(keys('others').size)
      // Within a group a key is listed once per holder (one session may hold it as you, another as me: that is two groups).
      for (const e of pages.flat().filter(e => HOLDER_TITLE.test(e.title ?? ''))) {
        const listedKeys = lines(e).filter(l => l.startsWith('- ')).map(l => l.slice(2).split(' · ').slice(0, l.includes('**') ? 2 : 1)[0]! + (l.match(/\*\*[^*]+\*\*/)?.[0] ?? ''))
        expect(new Set(listedKeys).size).toBe(listedKeys.length)
      }
      const you = b.onYou ? b.onYou.needs.length + b.onYou.more + b.onYou.older : 0
      counts.needs += you
      expect(you).toBe(keys('you').size)
    }
    console.log(`holder groups fuzz: ${counts.boards} boards, ${counts.sessions} sessions (${counts.trouble} in trouble, all named), ${counts.needs} needs counted, ${counts.held} held items counted`)
  })
})
