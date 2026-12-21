import { describe, expect, test } from 'bun:test'
import { clockReads, violations } from '../../scripts/check-clock.js'

describe('scripts/check-clock.ts', () => {
  // Regression guarded: a read that a per-line `//` strip or a plain `Date.now()` match misses lets a new file read the clock unseen.
  test('counts reads that hide behind a URL, an alias or a missing argument, and ignores quoted or commented ones', () => {
    for (const line of ["const u = 'https://a/x?t=' + Date.now()", 'Date()', 'new Date', 'new Date(\n)', 'const D = Date; D.now()', "Date['now']()", 'const { now } = Date', 'const t = `at ${Date.now()}`', "const r = s.replace(/'/g, '') + Date.now()", "return /'/.test(s); const t = Date.now()", "x! / 2; const t = Date.now()", 'Date\n.now()', 'Date . now', "if (!/'/.test(s)) Date.now()"]) {
      expect(clockReads(line)).toBeGreaterThan(0)
    }
    for (const line of ["const s = 'use Date.now() here'", '/* Date.now() */', 'x: Date', 'x instanceof Date', 'Date.parse(s)']) {
      expect(clockReads(line)).toBe(0)
    }
  })

  test('counts a raw read, a Date.now passed as a function, not a comment or a Date built from a value', () => {
    expect(clockReads('const a = Date.now()\nconst b = new Date()\nconst d = { now: Date.now }\n// Date.now() in a comment\nconst c = new Date(5)\n')).toBe(3)
  })

  // Regression guarded: a new file reads the clock itself, and its test can no longer set the time.
  test('refuses a read in a production file, and skips tests, the clock itself and mod/', () => {
    const res = violations([
      { path: 'app/new.ts', text: 'export const t = Date.now()\n' },
      { path: 'app/clean.ts', text: 'export const d = new Date(5)\n' },
      { path: 'shared/clock.ts', text: 'Date.now()\n' },
      { path: 'app/__tests__/t.test.ts', text: 'Date.now()\n' },
      { path: 'mod/hooks/register.ts', text: 'new Date()\n' },
    ])
    expect(res).toEqual(['app/new.ts: 1 raw clock read(s) — use nowMs() / nowDate() from shared/clock.ts'])
  })
})
