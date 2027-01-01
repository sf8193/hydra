import { describe, expect, test } from 'bun:test'
import {
  parseCliArgs,
  sleepCalls,
  spawnCalls,
  timingViolations,
  violations,
} from '../../scripts/check-test-speed.js'

describe('scripts/check-test-speed.ts', () => {
  // Regression guarded: sleeps via helpers (including calls to them), timers/promises, Bun.sleepSync, or >50ms timers must be caught, while .unref() safety timers, fake clocks, and <=50ms yields must not false-positive.
  test('sleepCalls counts direct sleeps, helper calls, and timers/promises while skipping .unref(), fake clocks, and <=50ms constants', () => {
    const hit = [
      'await Bun.sleep(51)',
      'Bun.sleepSync(300)',
      'await Bun.sleep(waitMs)',
      'globalThis.setTimeout(() => { fn(1, 2) }, 2 * 1000)',
    ].join('\n')
    expect(sleepCalls(hit)).toBe(4)

    // Helper definition + long call counts 2; short helper call (<= 50ms) does not add to the count.
    expect(sleepCalls('const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))\nawait sleep(5000)\nawait sleep(10)\n')).toBe(2)
    expect(sleepCalls("import { setTimeout as delay } from 'node:timers/promises'\nawait delay(500)\nawait delay(10)\n")).toBe(1)

    const clean = [
      'await Bun.sleep(50)',
      'Bun.sleepSync(25)',
      'setTimeout(r, 0)',
      'setTimeout(() => reject(new Error("timeout")), 5000).unref()',
      'fakeClock.setTimeout(fn, 5000)',
      '// Bun.sleep(500)',
      'const s = "setTimeout(r, 5000)"',
    ].join('\n')
    expect(sleepCalls(clean)).toBe(0)
  })

  // Regression guarded: OS spawns via direct calls and child_process imports are caught, while type-only imports, Hydra spawn(), and string fixtures are ignored.
  test('spawnCalls counts OS subprocesses across import forms without false positives', () => {
    expect(spawnCalls('Bun.spawn(["echo"]); execFileSync("git", ["status"]); spawnSync("ls")')).toBe(3)
    expect(spawnCalls("import { /* c */ spawn as runProc } from 'node:child_process'\nrunProc('bun', ['-v'])\n")).toBe(1)
    expect(spawnCalls("import cp, {\n  spawn // comment\n} from 'child_process'\nspawn('ls'); cp.execFile('git', ['status'])\n")).toBe(2)
    expect(spawnCalls("import * as cp from 'child_process'\ncp.exec('ls')\n")).toBe(1)
    expect(spawnCalls("const { spawn: run } = require('child_process')\nrun('ls')\n")).toBe(1)
    expect(spawnCalls("const cp = await import('node:child_process')\ncp.spawn('ls')\n")).toBe(1)

    const nonSubprocess = [
      "import { type spawn } from 'child_process'",
      "const fixture = `import { spawn } from 'child_process'; spawn('bun', [])`",
      'const s = spawn("topic")',
      'deps.spawn("topic")',
      '// Bun.spawn(["echo"])',
    ].join('\n')
    expect(spawnCalls(nonSubprocess)).toBe(0)
  })

  // Regression guarded: ratchet covers both *.test.ts and __tests__/ helpers, catches growth, forces caps to shrink, and skips production files.
  test('violations enforces shrink-only ratchets across tests and __tests__ helpers', () => {
    const res = violations(
      [
        { path: 'app/prod.ts', text: 'await Bun.sleep(5000); Bun.spawn(["ls"])' },
        { path: 'app/__tests__/helper.ts', text: 'Bun.spawn(["ls"])' },
        { path: 'app/__tests__/new-slow.test.ts', text: 'await Bun.sleep(200); execFileSync("ls")' },
        { path: 'app/__tests__/grew.test.ts', text: 'await Bun.sleep(200); await Bun.sleep(300)' },
        { path: 'app/__tests__/shrank.test.ts', text: 'await Bun.sleep(200)' },
        { path: 'app/__tests__/fixed.test.ts', text: 'expect(1).toBe(1)' },
      ],
      {
        'app/__tests__/grew.test.ts': 1,
        'app/__tests__/shrank.test.ts': 2,
        'app/__tests__/fixed.test.ts': 1,
        'app/__tests__/deleted.test.ts': 1,
      },
      {},
    )

    expect(res).toHaveLength(7)
    expect(res.some(v => v.includes('app/__tests__/helper.ts: 1 spawn'))).toBe(true)
    expect(res.some(v => v.includes('app/__tests__/new-slow.test.ts: 1 sleep'))).toBe(true)
    expect(res.some(v => v.includes('app/__tests__/new-slow.test.ts: 1 spawn'))).toBe(true)
    expect(res.some(v => v.includes('app/__tests__/grew.test.ts: 2 sleep call(s) (cap 1)'))).toBe(true)
    expect(res.some(v => v.includes('app/__tests__/shrank.test.ts: 1 sleep call(s) (cap is 2) — lower the cap'))).toBe(true)
    expect(res.some(v => v.includes('app/__tests__/fixed.test.ts: 0 sleep calls — delete this entry'))).toBe(true)
    expect(res.some(v => v.includes('app/__tests__/deleted.test.ts: file no longer exists'))).toBe(true)
  })

  // Regression guarded: local runs warn only (never fail on host load), while CI enforces full-suite and per-shard caps.
  test('timingViolations warns locally and enforces full-suite and shard caps only in CI', () => {
    expect(timingViolations(55, false)).toEqual({ errors: [], warnings: [] })
    expect(timingViolations(200, false)).toEqual({ errors: [], warnings: ['full test suite took 200s (target <= 60s)'] })

    expect(timingViolations(110, true)).toEqual({ errors: [], warnings: [] })
    expect(timingViolations(140, true)).toEqual({ errors: [], warnings: ['full test suite took 140s (CI target <= 135s)'] })
    expect(timingViolations(185, true)).toEqual({ errors: ['full test suite took 185s (CI max 180s)'], warnings: [] })

    expect(timingViolations(55, true, 4)).toEqual({ errors: [], warnings: [] })
    expect(timingViolations(65, true, 4)).toEqual({ errors: [], warnings: ['test shard (4-way) took 65s (CI target <= 60s)'] })
    expect(timingViolations(95, true, 4)).toEqual({ errors: ['test shard (4-way) took 95s (CI max 90s)'], warnings: [] })
    expect(() => timingViolations(10, true, 0)).toThrow()
  })

  // Regression guarded: malformed CLI flags must fail loudly instead of silently exiting 0.
  test('parseCliArgs rejects malformed flags and accepts --list, --elapsed-sec, and --total', () => {
    expect(parseCliArgs(['--elapsed-sec']).mode).toBe('error')
    expect(parseCliArgs(['--elapsed-sec', 'abc']).mode).toBe('error')
    expect(parseCliArgs(['--elapsed-sec', '-5']).mode).toBe('error')
    expect(parseCliArgs(['--elapsed-sec', '42', '--total', '0']).mode).toBe('error')
    expect(parseCliArgs(['--total', '4']).mode).toBe('error')
    expect(parseCliArgs(['--bogus']).mode).toBe('error')
    expect(parseCliArgs(['--elapsed-sec', '42'])).toEqual({ mode: 'elapsed', elapsedSec: 42, totalShards: 1 })
    expect(parseCliArgs(['--elapsed-sec', '42', '--total', '4'])).toEqual({ mode: 'elapsed', elapsedSec: 42, totalShards: 4 })
    expect(parseCliArgs(['--list'])).toEqual({ mode: 'static', list: true })
    expect(parseCliArgs([])).toEqual({ mode: 'static', list: false })
  })
})
