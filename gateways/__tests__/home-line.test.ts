// Trouble is a mark on an item, not a section; `line` orders an item's fields per module, on both surfaces, from one board model.
import { describe, expect, test } from 'bun:test'
import { discordHomePages, onYouFits as discordFits } from '../discord-home.js'
import { slackHomeBlocks, onYouFits as slackFits } from '../slack-home.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { NEEDS_LAYOUT, type HomeLayout } from '../../shared/home-layout.js'
import { NOW, row } from './fixtures/rollup-board.js'

type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
const MOVE = 'Merge the PR'
const asker = (name: string): Row => row(name, '🐾', { status: 'needs_you', progress: { inFlight: 'x', next: MOVE, holder: 'you', needsYou: [], at: NOW - 3_600_000, overview: { at: NOW - 3_600_000, items: [{ key: 'K-1', name: 'The case', label: 'in review', move: MOVE, holder: 'you', since: NOW - 7_200_000, seen: NOW - 7_200_000 }] } } as never })
const build = (rows: Row[], surface: 'discord' | 'slack', layout: HomeLayout) => dashboardTest!.buildBoard(rows, 0, [], { at: NOW, fits: surface === 'slack' ? slackFits : discordFits, layout, nests: surface === 'slack' })
const discord = (rows: Row[], layout: HomeLayout) => discordHomePages(build(rows, 'discord', layout)).flat().map(e => e.description ?? '').join('\n')
const slack = (rows: Row[], layout: HomeLayout) => slackHomeBlocks(build(rows, 'slack', layout)).flatMap(x => x.type === 'section' ? [x.text.text] : x.type === 'context' ? x.elements.map(e => e.text) : []).join('\n')
const SURFACES = [['discord', discord], ['slack', slack]] as const

describe.each(SURFACES)('on %s, a session in trouble is an item under the holder that must act', (_surface, draw) => {
  const trouble = [['blocked', '⚠ Blocked', 'Unblock the session'], ['disconnected', '⚠ Disconnected', 'Recover the session'], ['login_required', '⚠ Login', '/login']] as const
  for (const [status, label, move] of trouble) {
    test(`${status}: one ⚠ line under On you, no "In trouble" section`, () => {
      const t = draw([row('stuck', '🐾', { status })], NEEDS_LAYOUT)
      expect(t).not.toContain('In trouble')
      expect(t).toContain(label)
      expect(t.toLowerCase()).toContain(move.toLowerCase())
      expect(t).toMatch(/On you · 1|1 on you/)
    })
  }
  test('a crashed session is one ⚠ line under On you', () => {
    const b = dashboardTest!.buildBoard([], 0, [], { at: NOW, fits: discordFits, layout: NEEDS_LAYOUT, ended: [{ sessionId: 'c1', name: 'crashy', url: 'https://x.test/c1', openLines: false, statusNeed: { move: 'resume it (it crashed)', moveUrl: 'https://x.test/c1', since: NOW - 60_000, label: '⚠ Crashed' } }] } as never)
    const t = discordHomePages(b).flat().map(e => e.description ?? '').join('\n')
    expect(t).toContain('⚠ Crashed')
    expect(t).toContain('crashy')
    expect(t).not.toContain('In trouble')
  })
})

describe.each(SURFACES)('on %s, line orders an item\'s fields', (_surface, draw) => {
  const MOVE_FIRST = ['move', 'since', 'key', 'name', 'label', 'holder', 'builder', 'links'] as const
  test('the default is key first; a surface line moves the move to the front of every item', () => {
    const rows = [asker('inv-a')]
    const dflt = draw(rows, NEEDS_LAYOUT)
    const moved = draw(rows, { ...NEEDS_LAYOUT, line: MOVE_FIRST })
    expect(dflt.indexOf('K-1')).toBeLessThan(dflt.indexOf(MOVE))
    expect(moved.indexOf(MOVE)).toBeLessThan(moved.indexOf('K-1'))
  })
  test('a module\'s own line wins over the surface\'s, and the other modules keep the surface\'s', () => {
    const rows = [asker('inv-a')]
    const t = draw(rows, { ...NEEDS_LAYOUT, line: MOVE_FIRST, lines: { on_you: ['key', 'name', 'label', 'holder', 'move', 'since', 'builder', 'links'] } })
    expect(t.indexOf('K-1')).toBeLessThan(t.indexOf(MOVE))
  })
  test('a line adds no text and hides none: the same fields are drawn, in another order', () => {
    const rows = [asker('inv-a'), asker('inv-b')]
    const words = (t: string) => t.replace(/[^\p{L}\p{N}#⚠]+/gu, ' ').split(' ').filter(Boolean).sort().join(' ')
    expect(words(draw(rows, { ...NEEDS_LAYOUT, line: MOVE_FIRST }))).toBe(words(draw(rows, NEEDS_LAYOUT)))
  })
})

describe.each(SURFACES)('on %s, a row whose items its compact row does not draw keeps its turn line', (_surface, draw) => {
  test('items all held by the session itself, with no builder: the row has no item to draw, so it still says its turn', () => {
    const r = row('worker', '🐾', { status: 'working', progress: { inFlight: 'building the thing', next: 'testing', needsYou: [], at: NOW - 3_600_000, overview: { at: NOW - 3_600_000, items: [{ key: 'K-9', name: 'Mine', move: 'finish it', holder: 'me', seen: NOW - 3_600_000 }] } } as never })
    const t = draw([r], { modules: ['on_you', 'on_me', 'on_others', 'tree'] })
    expect(t).toContain('building the thing')
  })
})

describe.each(SURFACES)('on %s, every trouble state is one ⚠ item', (_surface, draw) => {
  test('an item that carries the turn of its builder takes the builder\'s trouble tag, in front of its own label', () => {
    const parent = row('lead', '🧭', { status: 'working', progress: { inFlight: 'x', next: 'y', needsYou: [], at: NOW - 3_600_000, overview: { at: NOW - 3_600_000, items: [{ key: 'K-5', name: 'The case', label: 'in review', builder: 'kid', move: 'ship', seen: NOW - 3_600_000 }] } } as never })
    const kid = row('kid', '🐾', { status: 'login_required', parentId: parent.sessionId, progress: { inFlight: 'z', next: 'log in', holder: 'you', needsYou: [], at: NOW - 3_600_000 } as never })
    const t = draw([parent, kid], NEEDS_LAYOUT)
    expect((t.match(/⚠ Login needed/g) ?? []).length).toBe(1)
    expect(t).toContain('in review')
  })
  test('a Needs you with nothing to say is tagged ⚠ Needs you', () => {
    const t = draw([row('silent', '🐾', { status: 'needs_you', progress: { inFlight: 'x', next: '', needsYou: [], at: NOW - 3_600_000 } as never })], NEEDS_LAYOUT)
    expect(t).toContain('⚠ Needs you')
  })
})
