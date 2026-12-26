// Split from home-tree.test.ts so the 600-forest Slack fuzz runs in parallel with the rest of home-tree's fuzzing.
import { describe, expect, test } from 'bun:test'
import { LONG_IDLE_MS } from '../../shared/home-board.js'
import { NOW, row } from './fixtures/rollup-board.js'
import { aside, checked, command, embedsChecked, nameAt, rowsOf, slackText, tab, type Row } from './fixtures/home-tree-helpers.js'

describe('fuzz: random forests on the Slack tab', () => {
  const STATUSES = ['working', 'idle', 'needs_you', 'login_required', 'working', 'idle'] as const
  const seeded = (seed: number) => () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296
  test('600 forests of up to 160 sessions: under the cap, every session once (row, idle line or count), every one in trouble named, every need listed or counted', () => {
    const t = { boards: 0, sessions: 0, trouble: 0, folded: 0, needs: 0, over: 0 }
    for (let seed = 1; seed <= 600; seed++) {
      const rnd = seeded(seed)
      const n = 1 + Math.floor(rnd() * 160)
      const rows: Row[] = []
      for (let i = 0; i < n; i++) {
        const name = nameAt('s', i)
        const parent = i && rnd() < 0.8 ? nameAt('s', Math.floor(rnd() * i)) : undefined
        const status = STATUSES[Math.floor(rnd() * STATUSES.length)]!
        const asks = status === 'needs_you' && rnd() < 0.7
        rows.push(row(name, '🐾', { ...(parent ? { parentId: parent } : {}), status, lastActive: NOW - Math.floor(rnd() * 3 * LONG_IDLE_MS), progress: { inFlight: 'building', next: 'testing', needsYou: asks ? [`q ${name}`] : [], at: NOW - 3_600_000 } }))
      }
      const b = tab(rows)
      embedsChecked(command(rows))   // the same forest on Discord stays inside its embed limits
      const blocks = checked(b)
      const text = slackText(b)
      expect(blocks.length, `seed ${seed}`).toBeLessThan(100)
      const { folded, named: left } = aside(blocks)
      const names = rowsOf(b.sessions).map(s => s.name)
      expect(new Set(names).size, `seed ${seed}`).toBe(names.length)
      expect(names.length + b.longIdle.length + b.more, `seed ${seed}`).toBe(n)
      // The rows left on the page, plus what was counted, are the rows built.
      const onPage = (text.match(/ — /g) ?? []).length
      expect(onPage + folded + left + b.longIdle.length + b.more, `seed ${seed}`).toBe(n)
      const troubled = rows.filter(r => r.status !== 'working' && r.status !== 'idle')
      for (const r of troubled) expect(text, `seed ${seed} ${r.name}`).toContain(`|${r.name}>`)
      const you = b.onYou!
      expect(you.needs.length + you.more, `seed ${seed}`).toBeGreaterThanOrEqual(rows.filter(r => (r.progress as { needsYou: string[] }).needsYou.length).length)
      t.boards++; t.sessions += n; t.trouble += troubled.length; t.folded += folded; t.needs += you.needs.length + you.more; t.over += left ? 1 : 0
    }
    console.log(`slack tab fuzz: ${t.boards} boards, ${t.sessions} sessions, ${t.trouble} in trouble, ${t.folded} folded into counts, ${t.over} boards past the last-resort cut, ${t.needs} needs listed or counted`)
  }, 60_000)
})
