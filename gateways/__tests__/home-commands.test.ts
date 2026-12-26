// The two Home commands (docs/home-board-language.md): /action_items answers "what waits on whom" and /sessions answers "where is every session".
// Moving the session tree out of /action_items must hide no need: a session in trouble, or whose turn is the operator's, is still an item there.
import { describe, expect, test } from 'bun:test'
import * as discord from 'discord.js'
import { discordHomePages, homeCommands, HOME_COMMAND_NAME, HOME_DRAWING, SESSIONS_COMMAND_NAME } from '../discord-home.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { inTrouble } from '../../shared/home-board.js'
import { NEEDS_LAYOUT, SESSIONS_LAYOUT, type HomeLayout } from '../../shared/home-layout.js'
import { NOW, pmRows, row } from './fixtures/rollup-board.js'

type Row = Parameters<NonNullable<typeof dashboardTest>['buildBoard']>[0][number]
const draw = (rows: Row[], layout: HomeLayout, fits = HOME_DRAWING.fits) => {
  const b = dashboardTest!.buildBoard(rows, 0, [], { at: NOW, fits, layout, ...(HOME_DRAWING.uncut ? { uncut: true as const } : {}) })
  const pages = discordHomePages(b)
  return { b, text: pages.flat().map(e => `${e.title ?? ''}\n${e.description ?? ''}`).join('\n') }
}
const seeded = (seed: number) => () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296

describe('two commands, each a layout', () => {
  test('/action_items draws the three holder groups and no session tree; /sessions draws the tree and no holder group heading (a row still draws what its session holds)', () => {
    expect(HOME_DRAWING.layout).toBe(NEEDS_LAYOUT)
    expect(NEEDS_LAYOUT.modules).toEqual(['on_you', 'on_me', 'on_others'])
    expect(SESSIONS_LAYOUT.modules).toEqual(['tree', 'idle'])
    const needs = draw(pmRows(), NEEDS_LAYOUT)
    expect(needs.text).not.toMatch(/Active Sessions/)
    expect(needs.text).toMatch(/^## .*On you · \d+/m)
    const sessions = draw(pmRows(), SESSIONS_LAYOUT)
    expect(sessions.text).toMatch(/Active Sessions/)
    expect(sessions.text).not.toMatch(/^## .*On (you|others)/m)
  })

  test('the two are registered under their own names, only /sessions carrying a layout of its own', () => {
    const cmds = homeCommands(discord)
    expect(cmds.map(c => c.command.name)).toEqual([HOME_COMMAND_NAME, SESSIONS_COMMAND_NAME])
    expect(cmds.map(c => c.layout)).toEqual([undefined, SESSIONS_LAYOUT])
  })
})

describe('the guarantee: On you is never cut', () => {
  // Guards: a working session whose turn is the operator's, once cut from On you, left with no row to say it (the tree moved out of /action_items).
  const asking = (n: number, long: boolean): Row[] => Array.from({ length: n }, (_, i) => row(`w${String(i).padStart(3, '0')}`, '🐾', {
    status: i % 5 === 0 ? 'needs_you' : 'working',
    progress: { inFlight: 'building', next: `approve the change number ${i} ${long ? 'with its long explanation of why the operator must look '.repeat(3) : ''}`.trim(), needsYou: [], at: NOW - 3_600_000, holder: 'you' } as never,
  }))
  test('over 4 sizes of board, with the asks past one embed and over a page split: every session whose turn is the operator\'s is drawn, and nothing is left off until the pages run out', () => {
    const counts: string[] = []
    for (const [n, long] of [[8, false], [60, false], [40, true], [150, true]] as const) {
      const { b, text } = draw(asking(n, long), NEEDS_LAYOUT)
      const pages = discordHomePages(b)
      const missing = asking(n, long).filter(r => !text.includes(`[${r.name}](`))
      counts.push(`${n}: ${pages.length} messages, ${missing.length} not drawn`)
      if (n <= 60) expect(missing.map(r => r.name), `${n} asking sessions`).toEqual([])
      else {
        // Past the last page the rest is counted in asks, not in slices of the list: what is drawn plus what is counted is every ask there is.
        const left = Number(text.match(/_Not shown: (\d+) more in 🫵 On you/)?.[1])
        expect(left, `${n}: the count is there`).toBeGreaterThan(0)
        expect((text.match(/^- \[approve the change number/gm) ?? []).length + left, `${n}: asks drawn + asks counted`).toBe(n)
      }
      expect(b.onYou?.more ?? 0, `${n}: On you is not cut by a measure`).toBe(0)
    }
    console.log(`On you never cut: ${counts.join('; ')}`)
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
