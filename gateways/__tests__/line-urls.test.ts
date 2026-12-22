import { describe, expect, test } from 'bun:test'
import type { APIEmbed } from 'discord.js'
import { discordHomePages, onYouFits } from '../discord-home.js'
import { NEEDS_LAYOUT } from '../../shared/home-layout.js'
import { __test as dashboardTest } from '../../app/dashboard.js'

type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
const NOW = 600_000
const url = (i: number) => `https://discord.com/channels/1350000000000000000/${1582166272206970952n + BigInt(i)}/${1582166310195036234n + BigInt(i)}`
const session = (id: string, items: unknown[], over: Partial<Row> = {}, i = 0): Row => ({
  name: id, sessionId: id, emoji: '🧭', desc: `${id} work`, lastActive: NOW - 60_000, status: 'working', actionable: false, url: url(i), oauthUrl: null,
  watches: [], contextLinks: [], artifacts: [], sessionType: 'thread_owner', openLines: true, now: NOW,
  progress: { inFlight: 'on it', next: 'go on', needsYou: [], at: 0, overview: { at: 0, items: items.map(i => ({ seen: 1, ...(i as object) })) } as never },
  ...over,
})
const text = (pages: APIEmbed[][]) => pages.flat().map(e => e.description ?? '').join('\n')

describe('a line draws each URL once', () => {
  // Guards: "treasury.internal.angellist.co · thread · thread": a thread in `links` that the chip already opens, drawn again.
  test('a link equal to the chip\'s, the move\'s or the key\'s URL (a trailing slash apart) is dropped, and one sent twice is drawn once', () => {
    const th = url(1)
    const lead = session('pm', [{ key: 'K-1', move: 'merge it', holder: 'me', since: 100_000, builder: 'camel', url: 'https://t.test/k1', moveUrl: 'https://t.test/move', links: [`${th}/`, 'https://t.test/move/', 'https://t.test/k1/', 'https://t.test/other', 'https://t.test/other'] }], {}, 0)
    const camel = session('camel', [], { parentId: 'pm' }, 1)
    const t = text(discordHomePages(dashboardTest!.buildBoard([lead, camel], 0, [], { at: NOW, fits: () => false })))
    const line = t.split('\n').find(l => l.includes('K-1') && l.includes('merge it'))!
    expect(line).toBeDefined()
    expect(line.match(/https:\/\/t\.test\/other/g)).toHaveLength(1)
    expect(line).not.toContain('t.test/move/')
    expect(line).not.toContain('t.test/k1/')
    expect(line.split(th).length - 1).toBe(1)   // the chip's own link only
  })
})

describe('cards folded into one item add one act and no repeated link', () => {
  const CARD = (n: number) => `https://discord.com/channels/1350000000000000000/1582166272206970952/15821664000000000${n}`
  // Guards: "host · thread · thread" on a group line: each folded card pushed the item's previous move URL into its links, so card URLs piled up beside the item's page and the thread.
  test('three cards with the item\'s case: the oldest is the act, the item\'s page is drawn once, no URL repeats', () => {
    const child = session('camel', [{ key: 'NOCF-127', move: 'approve the sweep', holder: 'you', since: 200_000, moveUrl: 'https://x.test/task/127', links: [url(1), 'https://x.test/task/127'] }], { parentId: 'pm' }, 1)
    const cards = [3, 1, 2].map(n => ({ id: `d${n}`, question: `Cancel ${n}?`, since: 10_000 * n, url: CARD(n), case: 'NOCF-127' }))
    const pm = { ...session('pm', [], {}, 0), decisions: cards, status: 'needs_you' } as Row
    const pages = discordHomePages(dashboardTest!.buildBoard([pm, child], 0, [], { at: NOW, scope: { own: 'pm' }, fits: onYouFits, layout: NEEDS_LAYOUT }))
    const line = text(pages).split('\n').filter(l => l.includes('NOCF-127'))
    expect(line).toHaveLength(1)
    const urls = [...line[0]!.matchAll(/\(<([^>]+)>\)/g)].map(m => m[1]!)
    expect(urls).toEqual([CARD(1), 'https://x.test/task/127', url(1)])   // the act: the oldest card; the item's page once, as the act's direct link; the chip
    expect(new Set(urls).size).toBe(urls.length)
    expect(text(pages)).not.toContain('Cancel')
  })
})
