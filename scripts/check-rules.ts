// One checker, one table of rules. Each rule is a pattern that breaks a named principle, the files or folders whose job it is to
// match it, today's hits (ALLOWED, a list that only shrinks) and the fix. A new hit fails, and so does an ALLOWED entry
// that no longer matches (delete it). Lexical, not proof: the check is the backstop, the structure is the answer.
//   bun scripts/check-rules.ts            check
//   bun scripts/check-rules.ts --list     print today's hits in ALLOWED's format, per rule
//
// An ALLOWED entry is `<file name>: <the code that matched>`, with no folder, so moving a file keeps its entries; renaming
// it, or editing the matched code, means updating them (--list prints the new form). An entry may repeat, once per hit.
// Scope: production .ts/.tsx files. Tests, test-setup.ts, scripts/ and the mods are out; so are each rule's owner files or folders. A
// rule with a scope checks only the files it takes (io-in-core: tier 0, as check-layers places files).
// check-owners (one owner file per dangerous primitive) is the other rule table; its rules can become rows here.

import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { basename, join } from 'path'
import { fileURLToPath } from 'url'
import { tierOf } from './check-layers.js'
import { stripCommentsAndStrings } from './check-owners.js'

export type Rule = {
  id: string
  /** The principle the rule enforces, by its one-line name. */
  principle: string
  pattern: RegExp
  /** Folders (ending in `/`) or exact file paths where matching is the job, so never a hit. */
  owners: string[]
  /** Match comment-, string-, and regex-stripped code (preserving `${...}`) in `.ts`; `.tsx` scans raw text (JSX tags, apostrophes, and globs like `accept="image/*"` break stripping/uncommenting). */
  codeOnly?: boolean
  /** The files the rule checks, when not all of them. */
  scope?: (path: string) => boolean
  allowed: readonly string[]
  fix: string
}

/**
 * A comparison of `<…subject>` (or `(<…subject> ?? 'default')`) with one of `names`, either side, or a `case` label naming one.
 * A case label counts whatever the switch is on: a switch over these names is the branch. Not seen: `.includes(subject)`, a
 * name in a template literal, a variable whose name does not end in the subject.
 */
const nameBranch = (subject: string, names: string[]) => {
  const s = String.raw`(?:\(\s*[\w$.?!]*${subject}\s*\?\?\s*['"]\w+['"]\s*\)|[\w$.?!]*${subject}\b)`
  const n = String.raw`['"](?:${names.join('|')})['"]`
  return new RegExp(String.raw`${s}\s*[!=]==?\s*${n}|${n}\s*[!=]==?\s*${s}|\bcase\s+${n}\s*:`, 'gi')
}

const CAPABILITIES_NOT_NAMES = 'capabilities, not names'
const ONE_OWNER_PER_FACT = 'one owner per fact'

/**
 * Property access `<receiver>.<field>` or `?.<field>` (skipping spreads `...<field>` and declarations/object keys).
 * Optional receiver keeps `foo()?.<field>` and `x!.<field>` matched while naming `RANK.needsYou` distinctly from `p.needsYou`.
 * Not seen: destructuring (`{ field }`), bracket access (`x['field']`).
 */
const ownerField = (field: string) => new RegExp(String.raw`(?:(?<![\w$])[\w$]+\s*)?(?<!\.)(?:\?\.|\.)\s*${field}(?![\w$])`, 'g')

const IO_MODULES = String.raw`['"](?:node:)?(?:fs|fs/promises|child_process|net)['"]`

export const RULES: readonly Rule[] = [
  {
    id: 'platform-name-branch',
    principle: CAPABILITIES_NOT_NAMES,
    pattern: nameBranch('platform', ['discord', 'slack', 'web']),
    // gateways/ is where a platform's behaviour lives. A place's platform is data, and routing/ and connectors/ match on it to
    // decide where a message goes. config/ parses hydra.toml, whose keys are per platform. cli/ is the operator's own
    // process, which names the daemon it talks to.
    owners: ['gateways/', 'connectors/', 'routing/', 'config/', 'cli/'],
    allowed: [],
    fix: 'give the gateway a capability (a field or method on ChatGateway, gateways/gateway.ts, for what the running gateway does; a field on GatewayProfile, shared/gateways/profile.ts, for what a reader needs about a platform without its gateway object) and branch on that',
  },
  {
    id: 'engine-name-branch',
    principle: CAPABILITIES_NOT_NAMES,
    pattern: nameBranch('engine', ['claude', 'codex', 'agy', 'omp']),
    // engines/ is where an engine's behaviour lives; config/ and cli/ as for platform-name-branch.
    owners: ['engines/', 'config/', 'cli/'],
    allowed: [],
    fix: 'give the engine a capability (a field on EngineProfile, shared/engines/profile.ts, or a method on EngineAdapter, engines/engine-adapter.ts) and branch on that',
  },
  {
    id: 'io-in-core',
    principle: 'tier 0 does no I/O',
    // An import of a module that reads, writes, runs or connects, Bun's own ways to, or a fetch. A type-only import is not
    // I/O (the lookbehind stops at the previous module string, so an earlier `import type` line hides nothing after it).
    pattern: new RegExp(String.raw`(?<!\bimport\s+type\b[^'"]*)\bfrom\s*${IO_MODULES}|\b(?:import|require)\s*\(\s*${IO_MODULES}\s*\)|\bBun\.(?:spawn|spawnSync|write|file|serve|connect|listen)\b|\bBun\.\$|(?<![\w.$])fetch\s*\(`, 'g'),
    owners: [],
    // Tier 0 (shared/, config/, routing/): what the tiers above build on, so it stays pure. Every other tier may do I/O.
    scope: path => tierOf(path) === 0,
    allowed: [],
    fix: 'move the I/O to infra/ (tier 1), keeping the pure part (types, parsing, rules) in tier 0, or have the caller pass in what was read',
  },
  {
    id: 'raw-needs-you',
    principle: ONE_OWNER_PER_FACT,
    pattern: ownerField('needsYou'),
    codeOnly: true,
    // shared/home-board.ts defines linesAreNeeds/itemsOf/holderNeed/needsOf; infra/home-status.ts defines
    // openLines/openNeed/needsOperator/markAnswered; app/progress.ts parses progress.needsYou and diffs prior.needsYou.
    owners: ['shared/home-board.ts', 'infra/home-status.ts', 'app/progress.ts'],
    allowed: [
      // Direct completion check: ignores whether an overview superseded needs_you or operator answered.
      'auto-handoff.ts: p.needsYou',
      // Classic Home tab lists raw needs_you lines directly.
      'home-classic.ts: p.needsYou',
      // Local priority rank constant (const RANK = { ..., needsYou: 4 }), not progress.needsYou.
      'web-fleet.ts: RANK.needsYou',
      // Reads p.needsYou when needs_you lines replaced a turn whose act/nextUrl the board did not draw.
      'web-merge.ts: p.needsYou',
      'web-merge.ts: p.needsYou',
      'web-merge.ts: p.needsYou',
      'web-merge.ts: p.needsYou',
    ],
    fix: 'use needsOf / linesAreNeeds (shared/home-board.ts) or openNeed / needsOperator (infra/home-status.ts)',
  },
  {
    id: 'raw-spawner-thread-id',
    principle: ONE_OWNER_PER_FACT,
    pattern: ownerField('spawnerThreadId'),
    codeOnly: true,
    // Only sessions/lineage.ts owns lineage reads; registry.ts (recordSpawn), disown.ts (releaseLineage), and
    // spawn-stages.ts (handoff/resurrect carry) are pinned by exact hit below so new reads there fail CI.
    owners: ['sessions/lineage.ts'],
    allowed: [
      // releaseLineage moves spawnerThreadId to formerSpawnerThreadId and deletes it.
      'disown.ts: e.spawnerThreadId',
      'disown.ts: e.spawnerThreadId',
      'disown.ts: e.spawnerThreadId',
      // recordSpawn writes spawnerThreadId onto the new history entry (guard + value).
      'registry.ts: opts.spawnerThreadId',
      'registry.ts: opts.spawnerThreadId',
      // Continuation inheritance on handoff/resurrect when the spawner record is gone (read + predicate).
      'spawn-stages.ts: ?.spawnerThreadId',
      'spawn-stages.ts: h.spawnerThreadId',
    ],
    fix: 'use isRootSession / ownsLineage / isAboveThread (sessions/lineage.ts), or authorityId (sessions/registry.ts) for live authority',
  },
]

const inScope = (path: string) => /\.tsx?$/.test(path) && !path.endsWith('.d.ts') && !path.endsWith('.test.ts')
  && !/(^|\/)(__tests__|node_modules|scripts|mods\.local|mod)\//.test(path) && path !== 'test-setup.ts'

/** Comments blanked to spaces, so offsets (and line numbers) still match the source. */
const uncomment = (text: string) => text.replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/[^\n]*/g, m => m.replace(/[^\n]/g, ' '))

export type Hit = { rule: Rule; path: string; line: number; entry: string }

const isOwner = (owner: string, path: string) => owner.endsWith('/') ? path.startsWith(owner) : path === owner

export function hits(files: Array<{ path: string; text: string }>, rules: readonly Rule[] = RULES): Hit[] {
  const out: Hit[] = []
  for (const { path, text } of files) {
    if (!inScope(path)) continue
    let code: string | undefined
    let stripped: string | undefined
    for (const rule of rules) {
      if (rule.owners.some(o => isOwner(o, path)) || (rule.scope && !rule.scope(path))) continue
      let src: string
      if (!rule.codeOnly) src = code ??= uncomment(text)
      else if (path.endsWith('.tsx')) src = text
      else src = stripped ??= stripCommentsAndStrings(text)
      for (const m of src.matchAll(rule.pattern)) {
        out.push({ rule, path, line: src.slice(0, m.index).split('\n').length, entry: `${basename(path)}: ${m[0].replace(/\s+/g, ' ')}` })
      }
    }
  }
  return out
}

const counts = (xs: readonly string[]) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>())

export function violations(files: Array<{ path: string; text: string }>, rules: readonly Rule[] = RULES): string[] {
  const out: string[] = []
  const found = hits(files, rules)
  for (const rule of rules) {
    const mine = found.filter(h => h.rule === rule)
    const have = counts(mine.map(h => h.entry)), want = counts(rule.allowed)
    for (const [entry, n] of have) {
      const allowed = want.get(entry) ?? 0
      if (n <= allowed) continue
      const at = mine.filter(h => h.entry === entry).map(h => `${h.path}:${h.line}`).join(', ')
      const code = entry.slice(entry.indexOf(': ') + 2)
      out.push(allowed === 0
        ? `${at}: ${rule.id} (${rule.principle}): ${code}. To fix: ${rule.fix}. If it must stay, add ${JSON.stringify(entry)} to its ALLOWED in scripts/check-rules.ts and say why in the PR`
        : `${at}: ${rule.id} (${rule.principle}): ${code} appears ${n} times, ALLOWED has it ${allowed}; one of these is new. To fix: ${rule.fix}`)
    }
    for (const [entry, n] of want) if (n > (have.get(entry) ?? 0)) {
      out.push(`${rule.id}: ${JSON.stringify(entry)} is in ALLOWED ${n} time(s) but matches ${have.get(entry) ?? 0}. Delete the extra entry from scripts/check-rules.ts, or, if the file was renamed or the line edited, replace it with what bun scripts/check-rules.ts --list prints`)
    }
  }
  return out
}

if (import.meta.main) {
  const cwd = join(fileURLToPath(import.meta.url), '..', '..')
  const paths = execFileSync('git', ['ls-files', '*.ts', '*.tsx'], { cwd, encoding: 'utf8' }).split('\n').filter(Boolean)
  const files = paths.map(path => ({ path, text: readFileSync(join(cwd, path), 'utf8') }))
  if (process.argv.includes('--list')) {
    const found = hits(files)
    for (const rule of RULES) {
      const mine = found.filter(h => h.rule === rule).map(h => h.entry).sort()
      console.log(`${rule.id} (${mine.length}):\n${mine.map(e => `      ${JSON.stringify(e)},`).join('\n')}`)
    }
    process.exit(0)
  }
  const v = violations(files)
  if (v.length) { for (const line of v) console.error(line); process.exit(1) }
}
