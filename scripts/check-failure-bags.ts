// Failure-bag ratchet: no `{ ok: false }` arm (flat, parenthesized, or intersected with same-file types)
// or `type *Failure` arm may grow past 2 optional fields or 1 optional boolean.
// Scoped to failure shapes so config bags, request objects, React props, and static profile tables stay untouched.
// Lexical (not a TS AST): checks `.ts` only (0 `.tsx` files carry `ok: false`, and JSX text/globs break quote stripping).
// Out of scope: non-`ok` `status: 'rejected'` unions (e.g. DeliveryResult), `interface extends`, cross-file `& ImportedType`,
// `Partial<...>`, `ok: (false)`, `"ok": false`, quoted property keys, and optional methods (`foo?(): void`).
//   bun scripts/check-failure-bags.ts
//   bun scripts/check-failure-bags.ts --list

import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { join } from 'path'
import { fileURLToPath } from 'url'

export const MAX_OPTIONAL_FIELDS = 2
export const MAX_OPTIONAL_BOOLS = 1

/** Existing violations (`path: [sorted, optional, fields] bool:[sorted, bool, fields]`, one entry per hit). Empty today; only shrinks. */
export const ALLOWED: readonly string[] = []

const skip = (p: string) =>
  !p.endsWith('.ts')
  || p.endsWith('.d.ts')
  || p.endsWith('.test.ts')
  || /(^|\/)(__tests__|node_modules|docs|scripts|mods\.local|mod)\//.test(p)
  || p === 'test-setup.ts'

const STR_TOKEN = '__STR__'
const RE_TOKEN = '__RE__'
const MAX_PRODUCT_ARMS = 64
const OK_FALSE_RE = /^(?:readonly\s+)?ok\s*:\s*false$/
const OPTIONAL_PROP_RE = /^(?:readonly\s+)?([\w$]+)\s*\?:\s*([\s\S]+)$/
const BOOL_ATOMS = new Set(['true', 'false', 'boolean'])
const NULLABLE_BOOL_ATOMS = new Set([...BOOL_ATOMS, 'undefined', 'null'])
const REGEX_PREV_RE = /(?:^|[\s(=,;:!&|?{[\-+*~%^<>])$|\b(?:return|throw|case|in|of|typeof|void|delete|new)$/

const padNewlines = (slice: string, token: string): string => {
  const nl = slice.match(/\n/g)?.length ?? 0
  return nl === 0 ? token : `${token}${'\n'.repeat(nl)}`
}

/** Blank comments to spaces and replace string/template/regex literals with sentinel tokens, keeping line numbers exact. */
function tokenize(src: string): string {
  let out = ''
  let i = 0
  const n = src.length
  const tplDepths: number[] = []
  let braceDepth = 0

  const scanTemplate = (): void => {
    const start = i
    while (i < n) {
      if (src[i] === '\\') { i += 2; continue }
      if (src[i] === '`') { i++; out += padNewlines(src.slice(start, i), STR_TOKEN); return }
      if (src[i] === '$' && src[i + 1] === '{') {
        out += padNewlines(src.slice(start, i), STR_TOKEN) + '${'
        i += 2
        tplDepths.push(braceDepth)
        braceDepth++
        return
      }
      i++
    }
    out += padNewlines(src.slice(start), STR_TOKEN)
  }

  while (i < n) {
    const c = src[i]
    const next = src[i + 1]
    if (c === '/' && next === '/') {
      while (i < n && src[i] !== '\n') { out += ' '; i++ }
    } else if (c === '/' && next === '*') {
      const start = i
      i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++
      if (i < n) i += 2
      out += src.slice(start, i).replace(/[^\n]/g, ' ')
    } else if (c === '/' && REGEX_PREV_RE.test(out.slice(-24).trimEnd())) {
      const start = i
      i++
      let inClass = false
      while (i < n && src[i] !== '\n') {
        if (src[i] === '\\') { i += 2; continue }
        if (src[i] === '[') { inClass = true; i++; continue }
        if (src[i] === ']') { inClass = false; i++; continue }
        if (src[i] === '/' && !inClass) { i++; break }
        i++
      }
      while (i < n && /[a-z]/i.test(src[i])) i++
      out += padNewlines(src.slice(start, i), RE_TOKEN)
    } else if (c === "'" || c === '"') {
      const quote = c
      const start = i
      i++
      while (i < n && src[i] !== quote && src[i] !== '\n') {
        i += src[i] === '\\' ? 2 : 1
      }
      if (src[i] === quote) i++
      out += padNewlines(src.slice(start, i), STR_TOKEN)
    } else if (c === '`') {
      i++
      scanTemplate()
    } else if (c === '{') {
      braceDepth++
      out += c
      i++
    } else if (c === '}') {
      braceDepth = Math.max(0, braceDepth - 1)
      if (tplDepths.length > 0 && tplDepths[tplDepths.length - 1] === braceDepth) {
        tplDepths.pop()
        out += '}'
        i++
        scanTemplate()
      } else {
        out += c
        i++
      }
    } else {
      out += c
      i++
    }
  }
  return out
}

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

/** Split `s` on single-char `sep` at nesting depth 0. */
function splitTopLevel(s: string, sep: string): string[] {
  const parts: string[] = []
  let start = 0
  let brace = 0
  let paren = 0
  let bracket = 0
  let angle = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '{') brace++
    else if (c === '}') brace = Math.max(0, brace - 1)
    else if (c === '(') paren++
    else if (c === ')') paren = Math.max(0, paren - 1)
    else if (c === '[') bracket++
    else if (c === ']') bracket = Math.max(0, bracket - 1)
    else if (c === '<') angle++
    else if (c === '>' && s[i - 1] !== '=') angle = Math.max(0, angle - 1)
    else if (c === sep && brace === 0 && paren === 0 && bracket === 0 && angle === 0) {
      parts.push(s.slice(start, i))
      start = i + 1
    }
  }
  parts.push(s.slice(start))
  return parts
}

function classifyBoolExpr(raw: string): 'bool' | 'nullish' | 'other' {
  const s = stripOuterParens(raw).replace(/^\|\s*/, '')
  if (!s || s.includes('=>')) return 'other'
  const parts = splitTopLevel(s, '|').map(p => p.trim())
  if (parts.length === 0 || parts.some(p => !p)) return 'other'
  let sawBool = false
  for (const part of parts) {
    if (part.startsWith('(') && part.endsWith(')') && findMatching(part, 0, '(', ')') === part.length - 1) {
      const inner = classifyBoolExpr(part.slice(1, -1))
      if (inner === 'other') return 'other'
      if (inner === 'bool') sawBool = true
      continue
    }
    if (!NULLABLE_BOOL_ATOMS.has(part)) return 'other'
    if (BOOL_ATOMS.has(part)) sawBool = true
  }
  return sawBool ? 'bool' : 'nullish'
}

/** True for `true | false | boolean`, optionally nested in parens or unioned with `undefined` / `null`. */
export const isOptionalBoolType = (raw: string): boolean => classifyBoolExpr(raw) === 'bool'

/** Split a `{ ... }` body into top-level members, joining multi-line `ok:\n false` and `a?:\n | T` continuations. */
function topLevelMembers(body: string): string[] {
  const raw: string[] = []
  let start = 0
  let brace = 0
  let paren = 0
  let bracket = 0
  let angle = 0
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (c === '{') brace++
    else if (c === '}') brace = Math.max(0, brace - 1)
    else if (c === '(') paren++
    else if (c === ')') paren = Math.max(0, paren - 1)
    else if (c === '[') bracket++
    else if (c === ']') bracket = Math.max(0, bracket - 1)
    else if (c === '<') angle++
    else if (c === '>' && body[i - 1] !== '=') angle = Math.max(0, angle - 1)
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
    if (prev !== undefined && (/[:|&=]$/.test(prev) || /^[|&]/.test(part))) {
      members[members.length - 1] = `${prev} ${part}`
    } else {
      members.push(part)
    }
  }
  return members
}

type Block = { line: number; members: string[] }
type Arm = Block[]
type AliasDef = { name: string; rhs: string; start: number; end: number }

function buildLineAt(s: string): number[] {
  const lineAt: number[] = new Array(s.length)
  let line = 1
  for (let i = 0; i < s.length; i++) {
    lineAt[i] = line
    if (s[i] === '\n') line++
  }
  return lineAt
}

function findMatching(s: string, openIdx: number, openCh: string, closeCh: string): number {
  let depth = 0
  for (let i = openIdx; i < s.length; i++) {
    if (s[i] === openCh) depth++
    else if (s[i] === closeCh) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function skipWs(s: string, i: number): number {
  while (i < s.length && /\s/.test(s[i])) i++
  return i
}

/** Extract top-level / exported `type Name(<generics>)? = <rhs>` definitions, ignoring defaults inside `<...>`. */
function extractTypeAliases(clean: string): AliasDef[] {
  const aliases: AliasDef[] = []
  const headRe = /(?:^|\n)[ \t]*(?:export[ \t]+)?type[ \t]+([\w$]+)/g
  let m: RegExpExecArray | null
  while ((m = headRe.exec(clean)) !== null) {
    const name = m[1]
    let i = skipWs(clean, m.index + m[0].length)
    if (clean[i] === '<') {
      const close = findMatching(clean, i, '<', '>')
      if (close < 0) continue
      i = skipWs(clean, close + 1)
    }
    if (clean[i] !== '=') continue
    const rhsStart = i + 1
    let j = rhsStart
    let brace = 0
    let paren = 0
    let bracket = 0
    let angle = 0
    let sawToken = false
    let end = clean.length
    while (j < clean.length) {
      const c = clean[j]
      if (c === '{') { brace++; sawToken = true }
      else if (c === '}') brace = Math.max(0, brace - 1)
      else if (c === '(') { paren++; sawToken = true }
      else if (c === ')') paren = Math.max(0, paren - 1)
      else if (c === '[') { bracket++; sawToken = true }
      else if (c === ']') bracket = Math.max(0, bracket - 1)
      else if (c === '<') { angle++; sawToken = true }
      else if (c === '>' && clean[j - 1] !== '=') angle = Math.max(0, angle - 1)
      else if (brace === 0 && paren === 0 && bracket === 0 && angle === 0) {
        if (c === ';') { end = j; break }
        if (c === '\n') {
          const prevNonWs = clean.slice(rhsStart, j).trimEnd().slice(-1)
          const rest = clean.slice(j + 1).trimStart()
          if (sawToken && prevNonWs !== '|' && prevNonWs !== '&' && rest && !/^[|&]/.test(rest)) {
            end = j
            break
          }
        } else if (!/\s/.test(c)) {
          sawToken = true
        }
      }
      j++
    }
    aliases.push({ name, rhs: clean.slice(rhsStart, end), start: rhsStart, end })
  }
  return aliases
}

function parseTypeExpr(
  expr: string,
  baseOffset: number,
  lineAt: readonly number[],
  byName: ReadonlyMap<string, AliasDef>,
  visiting: Set<string>,
): Arm[] {
  const unionParts = splitTopLevel(expr, '|')
  const arms: Arm[] = []
  let offset = baseOffset
  for (let idx = 0; idx < unionParts.length; idx++) {
    const rawPart = unionParts[idx]
    if (rawPart.trim()) {
      arms.push(...parseIntersection(rawPart, offset, lineAt, byName, visiting))
    }
    offset += rawPart.length + 1
  }
  return arms
}

function parseIntersection(
  expr: string,
  baseOffset: number,
  lineAt: readonly number[],
  byName: ReadonlyMap<string, AliasDef>,
  visiting: Set<string>,
): Arm[] {
  const factors = splitTopLevel(expr, '&')
  let arms: Arm[] = [[]]
  let offset = baseOffset
  for (const rawFactor of factors) {
    const lead = rawFactor.length - rawFactor.trimStart().length
    const trimmed = rawFactor.trim()
    if (trimmed) {
      const factorArms = parseAtom(trimmed, offset + lead, lineAt, byName, visiting)
      if (factorArms.length > 0) {
        const next: Arm[] = []
        for (const a of arms) {
          for (const b of factorArms) {
            if (next.length >= MAX_PRODUCT_ARMS) break
            next.push([...a, ...b])
          }
        }
        arms = next
      }
    }
    offset += rawFactor.length + 1
  }
  return arms
}

function parseAtom(
  atom: string,
  offset: number,
  lineAt: readonly number[],
  byName: ReadonlyMap<string, AliasDef>,
  visiting: Set<string>,
): Arm[] {
  if (atom.startsWith('(') && atom.endsWith(')') && findMatching(atom, 0, '(', ')') === atom.length - 1) {
    return parseTypeExpr(atom.slice(1, -1), offset + 1, lineAt, byName, visiting)
  }
  if (atom.startsWith('{') && atom.endsWith('}') && findMatching(atom, 0, '{', '}') === atom.length - 1) {
    const body = atom.slice(1, -1)
    return [[{ line: lineAt[offset] ?? 1, members: topLevelMembers(body) }]]
  }
  const ident = atom.match(/^([\w$]+)$/)
  if (ident) {
    const alias = byName.get(ident[1])
    if (alias && !visiting.has(alias.name)) {
      visiting.add(alias.name)
      const resolved = parseTypeExpr(alias.rhs, alias.start, lineAt, byName, visiting)
      visiting.delete(alias.name)
      return resolved
    }
  }
  return [[]]
}

function analyzeArm(arm: Arm): { line: number; isOkFalse: boolean; optFields: string[]; optBools: string[] } | null {
  if (arm.length === 0) return null
  const optMap = new Map<string, boolean>()
  let isOkFalse = false
  let line = arm[0].line
  for (const blk of arm) {
    if (blk.line < line) line = blk.line
    for (const m of blk.members) {
      if (OK_FALSE_RE.test(m)) isOkFalse = true
      const prop = m.match(OPTIONAL_PROP_RE)
      if (!prop) continue
      const [, name, type] = prop
      const bool = isOptionalBoolType(type)
      optMap.set(name, (optMap.get(name) ?? false) || bool)
    }
  }
  const optFields = [...optMap.keys()]
  const optBools = [...optMap.entries()].filter(([, isBool]) => isBool).map(([name]) => name)
  return { line, isOkFalse, optFields, optBools }
}

/** Collect `{ ok: false }` arms inside non-alias annotations (e.g. `function f(): Promise<{ ok: false; ... }>`). */
function scanInlineOkFalse(
  clean: string,
  lineAt: readonly number[],
  coveredRanges: ReadonlyArray<{ start: number; end: number }>,
): Array<{ line: number; optFields: string[]; optBools: string[] }> {
  const inCovered = (pos: number) => coveredRanges.some(r => pos >= r.start && pos < r.end)
  const out: Array<{ line: number; optFields: string[]; optBools: string[] }> = []
  const stack: number[] = []
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === '{') stack.push(i)
    else if (clean[i] === '}' && stack.length > 0) {
      const open = stack.pop()!
      if (inCovered(open)) continue
      const body = clean.slice(open + 1, i)
      if (!body.includes('ok') || !body.includes('?')) continue
      const analyzed = analyzeArm([{ line: lineAt[open] ?? 1, members: topLevelMembers(body) }])
      if (analyzed && analyzed.isOkFalse) out.push(analyzed)
    }
  }
  return out
}

export type FailureBagHit = {
  path: string
  line: number
  optFields: string[]
  optBools: string[]
}

const hitKey = (h: Pick<FailureBagHit, 'path' | 'optFields' | 'optBools'>): string =>
  `${h.path}: [${[...h.optFields].sort().join(', ')}] bool:[${[...h.optBools].sort().join(', ')}]`

/** Find every failure arm (`{ ok: false }`, intersected with inline or same-file types, or `type *Failure` arm) exceeding caps. */
export function findFailureBags(
  files: Array<{ path: string; text: string }>,
  maxOptionalFields = MAX_OPTIONAL_FIELDS,
  maxOptionalBools = MAX_OPTIONAL_BOOLS,
): FailureBagHit[] {
  const hits: FailureBagHit[] = []
  for (const { path, text } of files) {
    if (skip(path)) continue
    const clean = tokenize(text)
    const lineAt = buildLineAt(clean)
    const aliases = extractTypeAliases(clean)
    const byName = new Map<string, AliasDef>()
    for (const a of aliases) byName.set(a.name, a)

    const seenArm = new Set<string>()
    const record = (line: number, optFields: string[], optBools: string[]) => {
      if (optFields.length <= maxOptionalFields && optBools.length <= maxOptionalBools) return
      const dedupe = `${line}:${[...optFields].sort().join(',')}`
      if (seenArm.has(dedupe)) return
      seenArm.add(dedupe)
      hits.push({ path, line, optFields, optBools })
    }

    for (const alias of aliases) {
      const isFailureAlias = /Failure$/.test(alias.name)
      const arms = parseTypeExpr(alias.rhs, alias.start, lineAt, byName, new Set([alias.name]))
      for (const arm of arms) {
        const analyzed = analyzeArm(arm)
        if (!analyzed) continue
        if (isFailureAlias || analyzed.isOkFalse) {
          record(analyzed.line, analyzed.optFields, analyzed.optBools)
        }
      }
    }

    for (const inline of scanInlineOkFalse(clean, lineAt, aliases)) {
      record(inline.line, inline.optFields, inline.optBools)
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
