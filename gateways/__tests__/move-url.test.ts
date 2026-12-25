// An overview item's `move_url`: the move text is the link, on the Discord board, in the top On you and in a row, through the fitting ladder.
import { describe, expect, test } from 'bun:test'
import type { APIEmbed } from 'discord.js'
import { discordHomePages, onYouFits as discordFits } from '../discord-home.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { fitOverview, type BoardOverview } from '../../shared/home-board.js'
import { NOW, pr, row } from './fixtures/rollup-board.js'

const watch = (n: number, lastCheckStatus: string) => ({ prUrl: pr(n), prNumber: n, lastCheckStatus }) as Row['watches'][number]

type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
const TASK = 'https://admin.example.com/tasks/9'
const item = (key: string, over: Record<string, unknown> = {}) => ({ key, url: `https://linear.app/x/issue/${key}`, move: 'approve the refund', holder: 'you' as const, since: NOW - 1000, seen: NOW - 1000, ...over })
const pm = (items: unknown[]): Row[] => [row('pm', '🧭', { progress: { inFlight: '', next: '', needsYou: [], at: NOW, overview: { at: NOW, items } as never } })]
const discordText = (rows: Row[], scoped: boolean) => discordHomePages(dashboardTest!.buildBoard(rows, 0, [], { at: NOW, ...(scoped ? { scope: { own: 'pm' }, title: "pm's board" } : {}), fits: discordFits })).flat().map((e: APIEmbed) => e.description ?? '').join('\n\n')
const line = (t: string, start: string) => t.split('\n').find(l => l.startsWith(start))!

describe('the move is the link', () => {
  // Guards: the act one tap away: the move text, not a chip labelled by its host, links to it; the key keeps linking to `url`, and a `links` entry equal to it (spelled another way) is not drawn too.
  const rows = pm([item('K-1', { moveUrl: TASK, links: ['HTTPS://ADMIN.EXAMPLE.COM/tasks/9', pr(5)] })])
  test('Discord: the move text links to move_url, and a link equal to it is dropped', () => {
    expect(line(discordText(rows, true), '- **K-1**')).toBe(`- **K-1** · [approve the refund](<${TASK}>) · [PR #5](<${pr(5)}>)`)
  })
  // Guards: the move's markup becoming the session's: only the URL is wrapped, the text stays escaped.
  test('the move text is still escaped inside the link', () => {
    const evil = pm([item('K-1', { moveUrl: TASK, move: 'approve *now* [x](https://evil.test) <b>' })])
    expect(line(discordText(evil, true), '- **K-1**')).toBe(`- **K-1** · [approve \\*now\\* \\[x\\](https://evil.test) \\<b\\>](<${TASK}>)`)
  })

  test('an unnamed item without move_url links its move to the item\'s url: the key stands in the name\'s place, so the act is the one tap', () => {
    const plain = pm([item('K-1')])
    expect(line(discordText(plain, true), '- **K-1**')).toBe('- **K-1** · [approve the refund](<https://linear.app/x/issue/K-1>)')
  })
  test('a named item without move_url draws its move as plain text and its key, first on the line, as the link', () => {
    const named = pm([item('K-1', { name: 'Refund' })])
    expect(line(discordText(named, true), '- [K-1]')).toBe('- [K-1](<https://linear.app/x/issue/K-1>) **Refund** · approve the refund')
  })
  test('an unnamed item with no move_url and no url draws its move as plain text', () => {
    const bare = pm([item('K-1', { url: undefined })])
    expect(line(discordText(bare, true), '- **K-1**')).toBe('- **K-1** · approve the refund')
  })

  // Guards: an item held by "you" listed at the top of the all-sessions board drawing its move bare there.
  test('the top On you links the move too', () => {
    const [pmRow, other] = [pm([item('K-1', { moveUrl: TASK })])[0]!, row('other', '🐾')]
    const d = discordText([pmRow, other], false)
    expect(line(d, '- **K-1**')).toMatch(new RegExp(`^- \\*\\*K-1\\*\\* · \\[approve the refund\\]\\(<${TASK.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}>\\) · \\[pm\\]\\(<[^>]+>\\)$`))
  })

  // Guards: the link markup not counting toward a row's length: the same items, with a long move_url each, must lose more of them to "+N more".
  test('the link markup counts toward the row: with long move_urls fewer items fit', () => {
    const many = (moveUrl?: string) => pm(Array.from({ length: 24 }, (_, i) => item(`C-${i}`, { holder: 'me', move: `case ${i} ${'word '.repeat(20).trim()}`, ...(moveUrl ? { moveUrl: `${moveUrl}/${i}` } : {}) })))
    const hidden = (t: string) => Number(/_\+(\d+) more_/.exec(t)?.[1] ?? 0)
    const long = `https://admin.example.com/${'a'.repeat(300)}`
    const [dPlain, dLinked] = [discordText(many(), true), discordText(many(long), true)]
    expect(hidden(dLinked)).toBeGreaterThan(hidden(dPlain))
    for (const e of discordHomePages(dashboardTest!.buildBoard(many(long), 0, [], { at: NOW, scope: { own: 'pm' }, fits: discordFits })).flat()) expect((e.description ?? '').length).toBeLessThanOrEqual(4096)
  })

  // Guards: a URL's own `|`, `&` or `)` ending the link early or becoming markup of the line.
  test('a URL with | & ) in it stays one link', () => {
    const odd = pm([item('K-1', { moveUrl: 'https://admin.example.com/t?a=1&b=(2)|3' })])
    expect(line(discordText(odd, true), '- **K-1**')).toBe('- **K-1** · [approve the refund](<https://admin.example.com/t?a=1&b=(2)|3>)')
  })

  // Guards: the CI mark of a watched PR that is the move's URL vanishing with the link it rode on (the PR drawn nowhere, or twice).
  test('a watched PR as move_url: its CI mark follows the move, and the loose CI line does not repeat it', () => {
    const rows = [row('pm', '🧭', { watches: [watch(5, 'failure')], progress: { inFlight: '', next: '', needsYou: [], at: NOW, overview: { at: NOW, items: [item('K-1', { move: 'merge it', moveUrl: pr(5), links: [pr(5)] })] } as never } })]
    const d = discordText(rows, true)
    expect(line(d, '- **K-1**')).toBe(`- **K-1** · [merge it](<${pr(5)}>) ✗`)
    expect(d).not.toContain('Other PRs')
    expect(d.match(/pull\/5/g)).toHaveLength(1)
  })

  // Guards: a move cut at a word losing its link (the cut text drawn bare, or the link dropped with the words).
  describe('a move cut at a word stays linked', () => {
    const need = (i: number, n: number) => `question ${i}-${n} ${'because of the long reason '.repeat(8)}`.slice(0, 200)
    const crowded = (): Row[] => {
      const kids = ['ant', 'bee', 'cat', 'dog'].map((n, i) => row(n, '🐾', { parentId: 'pm', status: 'needs_you', progress: { inFlight: '', next: '', needsYou: [1, 2, 3, 4, 5].map(k => need(i, k)), at: NOW } }))
      const items = kids.map((k, i) => ({ key: `K-${i}`, move: `move ${'word '.repeat(30).trim()}`, holder: 'me' as const, seen: NOW, builder: k.name, moveUrl: `https://admin.example.com/t/${i}` }))
      return [row('pm', '🧭', { progress: { inFlight: '', next: '', needsYou: [], at: NOW, overview: { at: NOW, items } as never } }), ...kids]
    }
    test('Discord', () => {
      const lines = discordText(crowded(), true).split('\n').filter(l => l.startsWith('- **K-'))
      expect(lines).toHaveLength(4)
      for (const [i, l] of lines.entries()) expect(l).toMatch(new RegExp(`^- \\*\\*K-${i}\\*\\* · \\[move word[^\\]]*\\]\\(<https://admin\\.example\\.com/t/${i}>\\)`))
      expect(lines.some(l => /…\]\(<https/.test(l))).toBe(true)
    })
  })

  // Guards: the last rung cutting a folded session's lines to nothing before it tries dropping the move links. A fit that takes the link or the lines, not both:
  // lines-first keeps the words and drops the link; links-first (the old loop order) would keep the link and no words.
  test('fitOverview: before a folded session\'s lines are cut, the asks\' move links go', () => {
    const ov: BoardOverview = { stated: true, compact: false, groups: [{ kind: 'you', title: 'On you', items: [{ key: 'K', move: 'approve it', moveUrl: TASK, holder: 'you', seen: 0 }] }], others: [{ name: 'kid', url: 'https://x.test/kid', needs: true, lines: ['which tier?'] }] }
    const linked = (o: BoardOverview) => o.groups.some(g => g.items.some(i => i.moveUrl))
    const lines = (o: BoardOverview) => (o.others ?? []).some(c => c.lines?.length)
    const { overview } = fitOverview(ov, (o, hidden) => hidden === 0 && !(linked(o) && lines(o)))
    expect(lines(overview)).toBe(true)
    expect(linked(overview)).toBe(false)
  })

  // Guards: the key and the move linking to one page twice.
  test('a move_url equal to the item\'s url is not kept: the key keeps the link', async () => {
    const { parseProgress } = await import('../../app/progress.js')
    const r = parseProgress({ in_flight: 'i', next: 'n', needs_you: [], holder: 'me', overview: { items: [{ key: 'K', url: 'https://linear.app/x/issue/K', move: 'm', holder: 'you', move_url: 'HTTPS://LINEAR.APP/x/issue/K' }] } } as never, 1)
    expect(r.kind === 'set' && r.progress.overview!.items[0]!.moveUrl).toBeFalsy()
  })
})
