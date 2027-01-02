// Failure-bag ratchet: no `{ ok: false; ... }` type arm may accumulate optional flags instead of becoming a tagged union.
// Scoped strictly to `{ ok: false }` union arms so config bags, request objects, React props, and static profile tables stay untouched.
//   bun scripts/check-failure-bags.ts
//   bun scripts/check-failure-bags.ts --list

import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { join } from 'path'
import { fileURLToPath } from 'url'
import { stripCommentsAndStrings } from './check-owners.js'

export const MAX_OPTIONAL_FIELDS = 2
export const MAX_OPTIONAL_BOOLS = 1

/** Existing violations (`path:line`). Empty today; only shrinks. */
export const ALLOWED: readonly string[] = []

const skip = (p: string) =>
  !/\.tsx?$/.test(p)
  || p.endsWith('.d.ts')
  || p.endsWith('.test.ts')
  || /(^|\/)(__tests__|node_modules|docs|scripts|mods\.local|mod)\//.test(p)
  || p === 'test-setup.ts'

const BOOL_TYPE_RE = /^(?:true|false|boolean)(?:\s*\|\s*undefined)?$/
const OK_FALSE_RE = /^(?:readonly\s+)?ok\s*:\s*false$/
const OPTIONAL_PROP_RE = /^(?:readonly\s+)?(\w+)\s*\?:\s*([\s\S]+)$/

/** Split a `{ ... }` body into top-level members (separated by `;`, `,`, or newline at nesting depth 0). */
function topLevelMembers(body: string): string[] {
  const members: string[] = []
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
      if (part) members.push(part)
      start = i + 1
    }
  }
  const tail = body.slice(start).trim()
  if (tail) members.push(tail)
  return members
}

export type FailureBagHit = {
  path: string
  line: number
  optFields: string[]
  optBools: string[]
}

/** Find every `{ ok: false; ... }` type arm exceeding the optional-field or optional-boolean caps. */
export function findFailureBags(
  files: Array<{ path: string; text: string }>,
  maxOptionalFields = MAX_OPTIONAL_FIELDS,
  maxOptionalBools = MAX_OPTIONAL_BOOLS,
): FailureBagHit[] {
  const hits: FailureBagHit[] = []
  for (const { path, text } of files) {
    if (skip(path)) continue
    const clean = path.endsWith('.tsx') ? text : stripCommentsAndStrings(text)
    const stack: number[] = []
    let line = 1
    const lineAt: number[] = new Array(clean.length)
    for (let i = 0; i < clean.length; i++) {
      lineAt[i] = line
      if (clean[i] === '\n') line++
    }
    for (let i = 0; i < clean.length; i++) {
      const c = clean[i]
      if (c === '{') {
        stack.push(i)
      } else if (c === '}' && stack.length > 0) {
        const open = stack.pop()!
        const body = clean.slice(open + 1, i)
        if (!body.includes('ok') || !body.includes('?')) continue
        const members = topLevelMembers(body)
        if (!members.some(m => OK_FALSE_RE.test(m))) continue
        const optFields: string[] = []
        const optBools: string[] = []
        for (const m of members) {
          const prop = m.match(OPTIONAL_PROP_RE)
          if (!prop) continue
          const [, name, type] = prop
          optFields.push(name)
          if (BOOL_TYPE_RE.test(type.trim())) optBools.push(name)
        }
        if (optFields.length > maxOptionalFields || optBools.length > maxOptionalBools) {
          hits.push({ path, line: lineAt[open], optFields, optBools })
        }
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
  const allowSet = new Set(allowed)
  const seen = new Set<string>()
  const out: string[] = []
  for (const h of hits) {
    const key = `${h.path}:${h.line}`
    seen.add(key)
    if (allowSet.has(key)) continue
    out.push(
      `${key}: { ok: false } arm has ${h.optFields.length} optional field(s) (${h.optBools.length} bool) [${h.optFields.join(', ')}]`
      + ` — max ${maxOptionalFields} optional / ${maxOptionalBools} bool; split into a tagged union (see ReviveFailure in app/revive-thread.ts)`,
    )
  }
  for (const key of allowSet) {
    if (!seen.has(key)) out.push(`${key}: no longer violates — delete this entry from ALLOWED in scripts/check-failure-bags.ts`)
  }
  return out
}

if (import.meta.main) {
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k]
  const cwd = fileURLToPath(new URL('../', import.meta.url))
  const paths = execFileSync('git', ['ls-files', '*.ts', '*.tsx'], { cwd, env, encoding: 'utf8' }).split('\n').filter(Boolean)
  const files = paths.map(path => ({ path, text: readFileSync(join(cwd, path), 'utf8') }))
  if (process.argv.includes('--list')) {
    for (const h of findFailureBags(files)) console.log(`  '${h.path}:${h.line}', // [${h.optFields.join(', ')}]`)
    process.exit(0)
  }
  const found = violations(files)
  if (found.length) {
    console.error(`check-failure-bags: ${found.length} violation(s)\n${found.join('\n')}`)
    process.exit(1)
  }
}
