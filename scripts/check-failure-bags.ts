// Failure-bag ratchet: no `{ ok: false }`, inline `{ ok: false } & { ... }`, or `type *Failure` arm may grow past 2 optional fields or 1 optional boolean.
// Scoped to failure shapes so config bags, request objects, React props, and static profile tables stay untouched.
// Lexical (not a TS AST): checks `.ts` only (0 `.tsx` files carry `ok: false`, and JSX text/globs break quote stripping).
// Out of scope: non-`ok` `status: 'rejected'` unions (e.g. DeliveryResult), `interface extends`, named `{ ok: false } & NamedType`,
// `Partial<...>`, `ok: (false)`, `"ok": false`, quoted property keys, and optional methods (`foo?(): void`).
//   bun scripts/check-failure-bags.ts
//   bun scripts/check-failure-bags.ts --list

import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { join } from 'path'
import { fileURLToPath } from 'url'
import { stripCommentsAndStrings } from './check-owners.js'

export const MAX_OPTIONAL_FIELDS = 2
export const MAX_OPTIONAL_BOOLS = 1

/** Existing violations (`path: [sorted, optional, fields]`, one entry per hit). Empty today; only shrinks. */
export const ALLOWED: readonly string[] = []

const skip = (p: string) =>
  !p.endsWith('.ts')
  || p.endsWith('.d.ts')
  || p.endsWith('.test.ts')
  || /(^|\/)(__tests__|node_modules|docs|scripts|mods\.local|mod)\//.test(p)
  || p === 'test-setup.ts'

const OK_FALSE_RE = /^(?:readonly\s+)?ok\s*:\s*false$/
const OPTIONAL_PROP_RE = /^(?:readonly\s+)?([\w$]+)\s*\?:\s*([\s\S]*)$/
const FAILURE_ALIAS_RE = /(?:^|\n)\s*(?:export\s+)?type\s+\w*Failure\b[^=\n]*=/g
const BOOL_ATOMS = new Set(['true', 'false', 'boolean'])
const NULLABLE_BOOL_ATOMS = new Set([...BOOL_ATOMS, 'undefined', 'null'])

function stripOuterParens(raw: string): string {
  let s = raw.trim()
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0
    let wrapsAll = true
    for (let i = 0; i < s.length - 1; i++) {
      if (s[i] === '(') depth++
      else if (s[i] === ')') {
        depth--
        if (depth === 0) { wrapsAll = false; break }
      }
    }
    if (!wrapsAll) break
    s = s.slice(1, -1).trim()
  }
  return s
}

/** True for `true | false | boolean`, optionally parenthesized or unioned with `undefined` / `null`. */
export function isOptionalBoolType(raw: string): boolean {
  const s = stripOuterParens(raw)
  if (!s) return false
  const parts = s.split('|').map(p => stripOuterParens(p)).filter(Boolean)
  if (parts.length === 0) return false
  return parts.some(p => BOOL_ATOMS.has(p)) && parts.every(p => NULLABLE_BOOL_ATOMS.has(p))
}

/** Split a `{ ... }` body into top-level members, joining multi-line continuations (`:`, `|`, `&`, `=`). */
function topLevelMembers(body: string): string[] {
  const raw: string[] = []
  let start = 0
  let brace = 0
  let paren = 0
  let bracket = 0
  let angle = 0
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    const prev = body[i - 1]
    if (c === '{') brace++
    else if (c === '}') brace = Math.max(0, brace - 1)
    else if (c === '(') paren++
    else if (c === ')') paren = Math.max(0, paren - 1)
    else if (c === '[') bracket++
    else if (c === ']') bracket = Math.max(0, bracket - 1)
    else if (c === '<') angle++
    // Avoid treating `=>` arrow functions as closing a generic `<T>`.
    else if (c === '>' && prev !== '=') angle = Math.max(0, angle - 1)
    else if (brace === 0 && paren === 0 && bracket === 0 && angle === 0 && (c === ';' || c === ',' || c === '\n')) {
      const part = body.slice(start, i).trim()
      if (part) raw.push(part)
      start = i + 1
    }
  }
  const tail = body.slice(start).trim()
  if (tail) raw.push(tail)

  const members: string[] = []
  for (const part of raw) {
    const prev = members[members.length - 1]
    // Only join after a trailing `:` when the next chunk is a continuation value (not another property after a blanked string literal).
    const joinsPrev = prev !== undefined && (
      (/[:|&=]$/.test(prev) && !/^(?:readonly\s+)?[\w$]+\s*\??:/.test(part))
      || /^[|&]/.test(part)
    )
    if (joinsPrev) {
      members[members.length - 1] = `${prev} ${part}`
    } else {
      members.push(part)
    }
  }
  return members
}

type Block = { open: number; close: number; body: string; members: string[] }

function scanBlocks(clean: string): { blocks: Block[]; lineAt: number[] } {
  const lineAt: number[] = new Array(clean.length)
  let line = 1
  for (let i = 0; i < clean.length; i++) {
    lineAt[i] = line
    if (clean[i] === '\n') line++
  }
  const stack: number[] = []
  const blocks: Block[] = []
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === '{') stack.push(i)
    else if (clean[i] === '}' && stack.length > 0) {
      const open = stack.pop()!
      const body = clean.slice(open + 1, i)
      blocks.push({ open, close: i, body, members: topLevelMembers(body) })
    }
  }
  return { blocks, lineAt }
}

/** Ranges of `type *Failure = ...` top-level union arm `{ ... }` blocks (excluding nested `{ ... }`). */
function failureAliasArmOpens(clean: string, blocks: readonly Block[]): Set<number> {
  const out = new Set<number>()
  const byOpen = new Map<number, Block>()
  for (const b of blocks) byOpen.set(b.open, b)
  FAILURE_ALIAS_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = FAILURE_ALIAS_RE.exec(clean)) !== null) {
    let i = m.index + m[0].length
    let depth = 0
    while (i < clean.length) {
      const c = clean[i]
      if (c === '{') {
        if (depth === 0) {
          out.add(i)
          const blk = byOpen.get(i)
          if (blk) { i = blk.close + 1; continue }
        }
        depth++
      } else if (c === '}') {
        depth = Math.max(0, depth - 1)
      } else if (depth === 0 && c === '\n') {
        const rest = clean.slice(i + 1).trimStart()
        if (rest && !/^[|&]/.test(rest)) break
      }
      i++
    }
  }
  return out
}

function collectOptionals(members: readonly string[]): { optFields: string[]; optBools: string[] } {
  const optFields: string[] = []
  const optBools: string[] = []
  for (const m of members) {
    const prop = m.match(OPTIONAL_PROP_RE)
    if (!prop) continue
    const [, name, type] = prop
    optFields.push(name)
    if (isOptionalBoolType(type)) optBools.push(name)
  }
  return { optFields, optBools }
}

function skipWs(s: string, from: number): number {
  let i = from
  while (i < s.length && /\s/.test(s[i])) i++
  return i
}

export type FailureBagHit = {
  path: string
  line: number
  optFields: string[]
  optBools: string[]
}

const hitKey = (h: Pick<FailureBagHit, 'path' | 'optFields'>): string =>
  `${h.path}: [${[...h.optFields].sort().join(', ')}]`

/** Find every failure arm (`{ ok: false }`, inline `{ ok: false } & { ... }`, or `type *Failure` arm) exceeding caps. */
export function findFailureBags(
  files: Array<{ path: string; text: string }>,
  maxOptionalFields = MAX_OPTIONAL_FIELDS,
  maxOptionalBools = MAX_OPTIONAL_BOOLS,
): FailureBagHit[] {
  const hits: FailureBagHit[] = []
  for (const { path, text } of files) {
    if (skip(path)) continue
    const clean = stripCommentsAndStrings(text)
    const { blocks, lineAt } = scanBlocks(clean)
    const byOpen = new Map<number, Block>()
    for (const b of blocks) byOpen.set(b.open, b)
    const aliasArms = failureAliasArmOpens(clean, blocks)
    const consumed = new Set<number>()

    for (const blk of blocks) {
      if (consumed.has(blk.open)) continue
      const isOkFalse = blk.members.some(m => OK_FALSE_RE.test(m))
      const isAliasArm = aliasArms.has(blk.open)
      if (!isOkFalse && !isAliasArm) continue

      const allMembers = [...blk.members]
      // Fold inline `{ ok: false; ... } & { ... }` intersection blocks into the same failure arm.
      if (isOkFalse) {
        let cursor = skipWs(clean, blk.close + 1)
        while (clean[cursor] === '&') {
          const nextOpen = skipWs(clean, cursor + 1)
          const rhs = byOpen.get(nextOpen)
          if (!rhs) break
          consumed.add(rhs.open)
          allMembers.push(...rhs.members)
          cursor = skipWs(clean, rhs.close + 1)
        }
      }

      const { optFields, optBools } = collectOptionals(allMembers)
      if (optFields.length > maxOptionalFields || optBools.length > maxOptionalBools) {
        hits.push({ path, line: lineAt[blk.open], optFields, optBools })
      }
    }
  }
  return hits
}

export function violations(
  files: Array<{ path: string; text: string }>,
  allowed: readonly string[] = ALLOWED,
  maxOptionalFields = MAX_OPTIONAL_FIELDS,
  maxOptionalBools = MAX_OPTIONAL_BOOLS,
): string[] {
  const hits = findFailureBags(files, maxOptionalFields, maxOptionalBools)
  const remaining = new Map<string, number>()
  for (const key of allowed) remaining.set(key, (remaining.get(key) ?? 0) + 1)

  const out: string[] = []
  for (const h of hits) {
    const key = hitKey(h)
    const n = remaining.get(key) ?? 0
    if (n > 0) {
      remaining.set(key, n - 1)
      continue
    }
    out.push(
      `${h.path}:${h.line}: failure arm has ${h.optFields.length} optional field(s) (${h.optBools.length} bool) [${h.optFields.join(', ')}]`
      + ` — max ${maxOptionalFields} optional / ${maxOptionalBools} bool; split each extra variant into its own tagged \`kind\` arm (see ReviveFailure in app/revive-thread.ts)`,
    )
  }
  for (const [key, n] of remaining) {
    if (n > 0) {
      out.push(`${key}: ${n} ALLOWED entr${n === 1 ? 'y no longer matches' : 'ies no longer match'} — delete from ALLOWED in scripts/check-failure-bags.ts`)
    }
  }
  return out
}

if (import.meta.main) {
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k]
  const cwd = fileURLToPath(new URL('../', import.meta.url))
  const paths = execFileSync('git', ['ls-files', '*.ts'], { cwd, env, encoding: 'utf8' }).split('\n').filter(Boolean)
  const files = paths.map(path => ({ path, text: readFileSync(join(cwd, path), 'utf8') }))
  if (process.argv.includes('--list')) {
    for (const h of findFailureBags(files)) console.log(`  '${hitKey(h)}',`)
    process.exit(0)
  }
  const found = violations(files)
  if (found.length) {
    console.error(`check-failure-bags: ${found.length} violation(s)\n${found.join('\n')}`)
    process.exit(1)
  }
}
