import { describe, expect, test } from 'bun:test'
import type { APIEmbed } from 'discord.js'
import { discordHomePages } from '../discord-home.js'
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
