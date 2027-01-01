import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { assignShards, DEFAULT_WEIGHT_MS, discoverTestFiles, formatShard, parseArgs } from '../shard-tests.ts'

describe('scripts/shard-tests.ts', () => {
  // Guards: a test file dropped or run twice across CI shards.
  test('partitions every file into exactly one shard with zero duplicates or omissions', () => {
    const files = Array.from({ length: 13 }, (_, i) => `dir/f${String(i).padStart(2, '0')}.test.ts`)
    const timings = Object.fromEntries(files.map((f, i) => [f, (i + 1) * 100]))
    for (const total of [1, 4, 20]) {
      const shards = assignShards(files, timings, total)
      expect(shards).toHaveLength(total)
      const flat = shards.flat()
      expect(new Set(flat).size).toBe(files.length)
      expect([...flat].sort()).toEqual([...files].sort())
    }
  })

  // Guards: uneven timing weights producing a lopsided tail shard or unsorted intra-shard order.
  test('balances uneven weights with LPT and keeps each shard heaviest-first', () => {
    const files = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts', 'e.test.ts', 'f.test.ts']
    const timings = { 'a.test.ts': 10000, 'b.test.ts': 9000, 'c.test.ts': 5000, 'd.test.ts': 4000, 'e.test.ts': 3000, 'f.test.ts': 1000 }
    const shards = assignShards(files, timings, 2)
    expect(shards).toEqual([['a.test.ts', 'd.test.ts', 'e.test.ts'], ['b.test.ts', 'c.test.ts', 'f.test.ts']])
    const totals = shards.map(s => s.reduce((acc, f) => acc + timings[f as keyof typeof timings], 0))
    expect(totals).toEqual([17000, 15000])
    for (const s of shards) {
      const weights = s.map(f => timings[f as keyof typeof timings])
      expect(weights).toEqual([...weights].sort((a, b) => b - a))
    }
  })

  // Guards: non-deterministic shard assignment across input orders or missing timing entries.
  test('is deterministic across input orders and weights unlisted files with DEFAULT_WEIGHT_MS', () => {
    const timings = { 'heavy.test.ts': 5000, 'light.test.ts': 100 }
    const a = assignShards(['u2.test.ts', 'light.test.ts', 'u1.test.ts', 'heavy.test.ts'], timings, 2)
    const b = assignShards(['heavy.test.ts', 'u1.test.ts', 'light.test.ts', 'u2.test.ts'], timings, 2)
    expect(a).toEqual(b)
    // u1/u2 tie at DEFAULT_WEIGHT_MS (1000), so path order puts u1 before u2 and both go to shard 2 (< 5000).
    expect(a).toEqual([['heavy.test.ts'], ['u1.test.ts', 'u2.test.ts', 'light.test.ts']])
    expect(DEFAULT_WEIGHT_MS).toBeGreaterThan(0)
  })

  // Guards: malformed CLI args silently picking the wrong shard or exiting 0.
  test('validates --shard and --total arguments strictly', () => {
    expect(parseArgs(['--shard', '1', '--total', '4'])).toEqual({ shard: 1, total: 4 })
    for (const bad of [
      [],
      ['--shard', '1'],
      ['--shard', '0', '--total', '4'],
      ['--shard', '5', '--total', '4'],
      ['--shard', '1', '--total', '0'],
      ['--shard', '1.5', '--total', '4'],
      ['--shard', '1', '--total', '4', '--bogus'],
    ]) {
      expect('error' in parseArgs(bad)).toBe(true)
    }
  })

  // Guards: shard discovery picking up mod/ tests ignored by bunfig.toml.
  test('discoverTestFiles respects bunfig.toml pathIgnorePatterns', () => {
    const files = discoverTestFiles(join(import.meta.dir, '../..'))
    expect(files.length).toBeGreaterThan(500)
    expect(files.some(f => f.startsWith('mod/') || f.startsWith('mods.local/'))).toBe(false)
  })

  // Guards: bare paths printed to Bun being matched as substrings across shards.
  test('formatShard emits ./-prefixed paths covering every file once', () => {
    const out = formatShard(['a/foo.test.ts', 'b/bar-foo.test.ts']).split('\n')
    expect(out).toEqual(['./a/foo.test.ts', './b/bar-foo.test.ts'])
  })
})
