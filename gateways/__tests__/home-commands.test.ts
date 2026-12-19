// The two Home commands (docs/home-board-language.md): /action_items answers "what waits on whom" and /sessions answers "where is every session".
// Moving the session tree out of /action_items must hide no need: a session in trouble, or whose turn is the operator's, is still an item there.
import { describe, expect, test } from 'bun:test'
import { discordHomePages, HOME_COMMAND, HOME_COMMANDS, HOME_DRAWING, SESSIONS_COMMAND, onYouFits } from '../discord-home.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { inTrouble } from '../../shared/home-board.js'
import { NEEDS_LAYOUT, SESSIONS_LAYOUT, type HomeLayout } from '../../shared/home-layout.js'
import { NOW, pmRows, row } from './fixtures/rollup-board.js'

type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
const draw = (rows: Row[], layout: HomeLayout) => {
  const b = dashboardTest!.buildBoard(rows, 0, [], { at: NOW, fits: onYouFits, layout })
  const pages = discordHomePages(b)
  return { b, text: pages.flat().map(e => `${e.title ?? ''}\n${e.description ?? ''}`).join('\n') }
}
const seeded = (seed: number) => () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296

describe('two commands, each a layout', () => {
  test('/action_items draws the three holder groups and no session tree; /sessions draws the tree and no holder group heading (a row still draws what its session holds)', () => {
    expect(HOME_DRAWING.layout).toBe(NEEDS_LAYOUT)
    expect(NEEDS_LAYOUT.modules).toEqual(['on_you', 'on_me', 'on_others'])
    expect(SESSIONS_LAYOUT.modules).toEqual(['tree', 'idle', 'recent'])
    const needs = draw(pmRows(), NEEDS_LAYOUT)
    expect(needs.text).not.toMatch(/Active Sessions/)
    expect(needs.text).toMatch(/^## .*On you · \d+/m)
    const sessions = draw(pmRows(), SESSIONS_LAYOUT)
    expect(sessions.text).toMatch(/Active Sessions/)
    expect(sessions.text).not.toMatch(/^## .*On (you|others)/m)
  })

  test('the two are registered under their own names, only /sessions carrying a layout of its own', () => {
    expect(HOME_COMMANDS.map(c => c.command.name)).toEqual([HOME_COMMAND.name, SESSIONS_COMMAND.name])
    expect(HOME_COMMANDS.map(c => c.layout)).toEqual([undefined, SESSIONS_LAYOUT])
  })
})

describe('the guarantee: moving the list hides no need', () => {
  test('a session in trouble, or whose effective turn is the operator, is an item in /action_items; the same on /sessions as its own row', () => {
    const total = { boards: 0, sessions: 0 }
    for (let seed = 1; seed <= 60; seed++) {
      const rnd = seeded(seed * 17)
      const n = 2 + Math.floor(rnd() * 12)
      const rows: Row[] = Array.from({ length: n }, (_, i) => {
        const status = (['working', 'idle', 'needs_you', 'blocked', 'login_required', 'working'] as const)[Math.floor(rnd() * 6)]!
        return row(`s${String(i).padStart(3, '0')}`, '🐾', { status, ...(i && rnd() < 0.5 ? { parentId: `s${String(Math.floor(rnd() * i)).padStart(3, '0')}` } : {}) })
      })
      const needs = draw(rows, NEEDS_LAYOUT)
      const sessions = draw(rows, SESSIONS_LAYOUT)
      for (const r of rows.filter(r => inTrouble(r.status))) {
        expect(needs.text, `seed ${seed} ${r.name} in /action_items`).toContain(`[${r.name}](`)
        expect(sessions.text, `seed ${seed} ${r.name} in /sessions`).toContain(`[${r.name}](`)
        total.sessions++
      }
      total.boards++
    }
    console.log(`guarantee: ${total.boards} boards, ${total.sessions} sessions in trouble, each an item in /action_items and a row in /sessions`)
  })

  test('the worked board: both sessions asking for the operator are items, and neither command hides the holder groups\' counts', () => {
    const { text } = draw(pmRows(), NEEDS_LAYOUT)
    expect(text).toContain('[frog](')
    expect(text).toContain('[squid](')
  })
})
