// A session's own turn (progress.holder, progress.next_url): its row says "On you · <next>", the next step linked, and a folded
// builder's chip says whose turn it is when that is not the session's own.
import { describe, expect, test } from 'bun:test'
import type { APIEmbed } from 'discord.js'
import { discordHomePages, onYouFits as discordFits } from '../discord-home.js'
import { slackHomeBlocks, onYouFits as slackFits } from '../slack-home.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { NOW, pmRows, pr, row, thread } from './fixtures/rollup-board.js'

type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
const board = (rows: Row[], fits = discordFits) => dashboardTest!.buildBoard(rows, 0, [], { at: NOW, fits })
const discord = (rows: Row[]) => discordHomePages(board(rows)).flat().map((e: APIEmbed) => e.description ?? '').join('\n')
const slack = (rows: Row[]) => JSON.stringify(slackHomeBlocks(board(rows, slackFits)))
const withProgress = (over: Record<string, unknown>): Row[] => [row('ash', '🌳', { progress: { inFlight: 'porting the parser', next: 'open the PR', needsYou: [], at: NOW, ...over } })]
const mine = thread('ash-thread')

describe('the session row names whose turn it is', () => {
  // Guards: the turn living only in prompt text: a declared holder must be on the row, the next step after it.
  test('"you" with no next_url: the next step links the session\'s thread, where the operator answers', () => {
    const rows = withProgress({ holder: 'you' })
    expect(discord(rows)).toContain(`- On you · [open the PR](<${mine}>)`)
    expect(slack(rows)).toContain(`• On you · <${mine}|open the PR>`)
  })

  test('next_url links the next step, whoever holds it', () => {
    const rows = withProgress({ holder: 'you', nextUrl: pr(7) })
    expect(discord(rows)).toContain(`- On you · [open the PR](<${pr(7)}>)`)
    expect(slack(rows)).toContain(`• On you · <${pr(7)}|open the PR>`)
  })

  test('"me" says On me and links nothing unless next_url is given; an outside holder is named', () => {
    expect(discord(withProgress({ holder: 'me' }))).toContain('- On me · open the PR')
    expect(discord(withProgress({ holder: 'me' }))).not.toContain('[open the PR]')
    expect(discord(withProgress({ holder: { external: 'legal' } }))).toContain('- On legal · open the PR')
    expect(slack(withProgress({ holder: { external: 'legal' } }))).toContain('• On legal · open the PR')
  })

  // Guards: an old-schema session (no holder) changing how it draws.
  test('no holder: the row draws as before, in flight then next, with no turn', () => {
    expect(discord(withProgress({}))).toContain('- porting the parser · next: open the PR')
    expect(slack(withProgress({}))).toContain('• porting the parser · next: open the PR')
  })

  test('the holder\'s name is escaped, and the line is cut to fit like any self line', () => {
    expect(discord(withProgress({ holder: { external: '*legal*' } }))).toContain('- On \\*legal\\* · open the PR')
    const long = discordHomePages(board(withProgress({ holder: 'you', next: 'word '.repeat(400) }))).flat()
    for (const e of long) expect((e.description ?? '').length).toBeLessThanOrEqual(4096)
  })

})

describe('a folded builder\'s chip names its turn when it is not "me"', () => {
  const edit = (name: string, holder: unknown) => pmRows().map(r => r.name === name ? { ...r, progress: { ...r.progress!, holder } } as Row : r)
  test('frog is a chip on an item, squid in the line of other builders', () => {
    const d = discord(edit('frog', { external: 'legal' }))
    expect(d).toContain(`🐸 [frog](<${thread('frog-thread')}>) · On legal ❗`)
    expect(discord(edit('squid', 'you'))).toContain(`🦑 [squid](<${thread('squid-thread')}>) · On you ❗`)
    expect(slack(edit('squid', 'you'))).toContain(`🦑 <${thread('squid-thread')}|squid> · On you ❗`)
  })
  test('"me" and no holder add nothing to the chip', () => {
    for (const h of ['me', undefined]) expect(discord(edit('frog', h))).toContain(`🐸 [frog](<${thread('frog-thread')}>) ❗`)
  })
})

describe('a declared "you" is one need of the operator', () => {
  const asking = withProgress({ holder: 'you', needsYou: [] })
  const other = row('other', '🐾')
  test('it is in 🫵 On you and the headline, linked to the thread, or to next_url when given', () => {
    const b = board([...asking, other])
    expect(b.onYou?.needs.map(n => ({ text: n.text, moveUrl: n.moveUrl, session: n.session?.name }))).toEqual([{ text: 'open the PR', moveUrl: mine, session: 'ash' }])
    expect(discord([...asking, other])).toContain(`[open the PR](<${mine}>)`)
    expect(board([...withProgress({ holder: 'you', nextUrl: pr(7) }), other]).onYou?.needs[0]!.moveUrl).toBe(pr(7))
  })
  test('needs_you lines already listed are the needs: the next step adds none', () => {
    expect(board([...withProgress({ holder: 'you', needsYou: ['pick one'] }), other]).onYou?.needs.map(n => n.text)).toEqual(['pick one'])
  })
  test('a folded child that declares "you" is marked ❗ on its parent', () => {
    const rows = pmRows().map(r => r.name === 'crab' ? { ...r, progress: { ...r.progress!, holder: 'you', next: 'sign the vendor form' } } as Row : r)
    expect(discord(rows)).toContain(`🦀 [crab](<${thread('crab-thread')}>) · On you ❗`)
  })
})
