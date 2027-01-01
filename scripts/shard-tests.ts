// Selects one balanced shard of test files via LPT greedy bin-packing weighted by scripts/test-timings.json.
//   bun scripts/shard-tests.ts --shard 1 --total 4
import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { join } from 'path'
import { fileURLToPath } from 'url'

export const DEFAULT_WEIGHT_MS = 1000
const cmpPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** Assign files to `total` shards via LPT greedy bin-packing; each shard stays heaviest-first. */
export function assignShards(files: readonly string[], timings: Readonly<Record<string, number>>, total: number): string[][] {
  if (!Number.isSafeInteger(total) || total < 1) throw new Error(`total must be a positive safe integer, got ${total}`)
  const weighted = files.map(path => {
    const w = timings[path]
    return { path, weight: typeof w === 'number' && Number.isFinite(w) && w >= 0 ? w : DEFAULT_WEIGHT_MS }
  }).sort((a, b) => b.weight - a.weight || cmpPath(a.path, b.path))
  const bins = Array.from({ length: total }, () => ({ load: 0, files: [] as string[] }))
  for (const { path, weight } of weighted) {
    let best = bins[0]!
    for (let i = 1; i < bins.length; i++) if (bins[i]!.load < best.load) best = bins[i]!
    best.files.push(path)
    best.load += weight
  }
  return bins.map(b => b.files)
}

const TEST_FILE_RE = /[._](?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/

/** Discover tracked test files matching Bun's filename rules and bunfig.toml's pathIgnorePatterns. */
export function discoverTestFiles(cwd: string): string[] {
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k]
  const raw = execFileSync('git', ['ls-files', '-z'], { cwd, env, encoding: 'utf8' })
  const cfg = Bun.TOML.parse(readFileSync(join(cwd, 'bunfig.toml'), 'utf8')) as { test?: { pathIgnorePatterns?: string[] } }
  const ignores = (cfg.test?.pathIgnorePatterns ?? []).map(p => new Bun.Glob(p))
  return raw.split('\0').filter(f => f && TEST_FILE_RE.test(f) && !ignores.some(g => g.match(f)))
}

export function parseArgs(argv: readonly string[]): { shard: number; total: number } | { error: string } {
  let shard: number | undefined, total: number | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg !== '--shard' && arg !== '--total') return { error: `unknown argument: ${arg}` }
    const val = argv[++i]
    if (!val || !/^[1-9]\d*$/.test(val) || !Number.isSafeInteger(Number(val))) return { error: `${arg} must be a positive integer, got "${val ?? ''}"` }
    if (arg === '--shard') shard = Number(val); else total = Number(val)
  }
  if (shard === undefined || total === undefined) return { error: 'usage: --shard <1..N> --total <N>' }
  return shard > total ? { error: `--shard (${shard}) must be <= --total (${total})` } : { shard, total }
}

/** Format repo-relative paths with ./ so Bun matches exact files instead of substring filters. */
export const formatShard = (files: readonly string[]): string => files.map(f => `./${f}`).join('\n')

if (import.meta.main) {
  const parsed = parseArgs(process.argv.slice(2))
  if ('error' in parsed) { console.error(`shard-tests: ${parsed.error}`); process.exit(1) }
  const cwd = fileURLToPath(new URL('../', import.meta.url))
  const timings = (JSON.parse(readFileSync(join(cwd, 'scripts/test-timings.json'), 'utf8')) as { files: Record<string, number> }).files
  const shard = assignShards(discoverTestFiles(cwd), timings, parsed.total)[parsed.shard - 1]!
  if (shard.length) console.log(formatShard(shard))
}
