// Failure-bag ratchet: no `{ ok: false }` arm (flat, parenthesized, wrapped, or intersected with same-file types)
// or `*Failure` type/interface arm may grow past 2 optional fields or 1 optional boolean.
// Uses TypeScript's own parser (`ts.createSourceFile`, devDependency pinned to 6.x — TS 7 dropped the JS compiler API).
// Scoped to failure shapes so config bags, request objects, React props, and static profile tables stay untouched.
// Out of scope: `.tsx` (0 files contain `ok: false` or `Failure`), non-`ok` `status: 'rejected'` unions (e.g. DeliveryResult),
// cross-file `& ImportedType`, `interface extends`, `Partial<...>`, `NonNullable<...>`, generic alias `typeArguments`,
// namespace/merged interfaces, boolean type aliases, `true | never`, computed property names, and optional methods (`foo?(): void`).
//   bun scripts/check-failure-bags.ts
//   bun scripts/check-failure-bags.ts --list

import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { join } from 'path'
import { fileURLToPath } from 'url'
import ts from 'typescript'

export const MAX_OPTIONAL_FIELDS = 2
export const MAX_OPTIONAL_BOOLS = 1

/** Existing violations (`path: [sorted, optional, fields] bool:[sorted, bool, fields]`, one entry per hit). Empty today; only shrinks. */
export const ALLOWED: readonly string[] = []

const MAX_PRODUCT_ARMS = 64
const CONTAINER_WRAPPERS = new Set(['Promise', 'Array', 'ReadonlyArray'])
const skip = (p: string) =>
  !p.endsWith('.ts')
  || p.endsWith('.d.ts')
  || p.endsWith('.test.ts')
  || /(^|\/)(__tests__|node_modules|docs|scripts|mods\.local|mod)\//.test(p)
  || p === 'test-setup.ts'

type MemberSet = ReadonlyArray<ts.TypeElement>
type Arm = MemberSet[]
type TypeDef = { name: string; line: number; node: ts.TypeNode | ts.InterfaceDeclaration }

function unwrapParens(node: ts.TypeNode): ts.TypeNode {
  let cur = node
  while (ts.isParenthesizedTypeNode(cur)) cur = cur.type
  return cur
}

function propName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text
  return null
}

function classifyBoolNode(node: ts.TypeNode | undefined): 'bool' | 'nullish' | 'other' {
  if (!node) return 'other'
  const cur = unwrapParens(node)
  if (cur.kind === ts.SyntaxKind.BooleanKeyword) return 'bool'
  if (cur.kind === ts.SyntaxKind.UndefinedKeyword || cur.kind === ts.SyntaxKind.NullKeyword) return 'nullish'
  if (ts.isLiteralTypeNode(cur)) {
    if (cur.literal.kind === ts.SyntaxKind.TrueKeyword || cur.literal.kind === ts.SyntaxKind.FalseKeyword) return 'bool'
    if (cur.literal.kind === ts.SyntaxKind.NullKeyword) return 'nullish'
  }
  if (ts.isUnionTypeNode(cur)) {
    let sawBool = false
    for (const part of cur.types) {
      const cls = classifyBoolNode(part)
      if (cls === 'other') return 'other'
      if (cls === 'bool') sawBool = true
    }
    return sawBool ? 'bool' : 'nullish'
  }
  return 'other'
}

/** Wrappers that keep object shape intact inside `&` intersections (`(...)`, `Readonly<T>`, `readonly T`). */
function unwrapShapeWrapper(node: ts.TypeNode): ts.TypeNode | null {
  if (ts.isParenthesizedTypeNode(node)) return node.type
  if (ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword) return node.type
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && node.typeName.text === 'Readonly' && node.typeArguments?.length === 1) {
    return node.typeArguments[0]
  }
  return null
}

/** Container wrappers unwrapped only outside `&` factors so `{ ok: false }[] & { b?: true }` does not merge `{ b?: true }` inward. */
function unwrapContainerWrapper(node: ts.TypeNode): ts.TypeNode | null {
  if (ts.isArrayTypeNode(node)) return node.elementType
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && CONTAINER_WRAPPERS.has(node.typeName.text) && node.typeArguments?.length === 1) {
    return node.typeArguments[0]
  }
  return null
}

function isOkFalseProperty(m: ts.TypeElement): boolean {
  if (!ts.isPropertySignature(m) || !m.name || m.questionToken || !m.type) return false
  if (propName(m.name) !== 'ok') return false
  const t = unwrapParens(m.type)
  return ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.FalseKeyword
}

/** Expand a TypeNode into union arms of intersected member sets (resolving same-file aliases and wrappers). */
function expandType(
  node: ts.TypeNode,
  byName: ReadonlyMap<string, TypeDef>,
  visiting: Set<string>,
  consumedLiterals: Set<ts.TypeLiteralNode>,
  recordConsumed: boolean,
  inIntersection = false,
): { arms: Arm[]; overflow: boolean } {
  const shapeInner = unwrapShapeWrapper(node)
  if (shapeInner) return expandType(shapeInner, byName, visiting, consumedLiterals, recordConsumed, inIntersection)
  if (!inIntersection) {
    const containerInner = unwrapContainerWrapper(node)
    if (containerInner) return expandType(containerInner, byName, visiting, consumedLiterals, recordConsumed, false)
  }
  if (ts.isTypeLiteralNode(node)) {
    if (recordConsumed) consumedLiterals.add(node)
    return { arms: [[node.members]], overflow: false }
  }
  if (ts.isUnionTypeNode(node)) {
    const arms: Arm[] = []
    for (const part of node.types) {
      const res = expandType(part, byName, visiting, consumedLiterals, recordConsumed, inIntersection)
      if (res.overflow) return res
      arms.push(...res.arms)
      if (arms.length > MAX_PRODUCT_ARMS) return { arms: [], overflow: true }
    }
    return { arms, overflow: false }
  }
  if (ts.isIntersectionTypeNode(node)) {
    let arms: Arm[] = [[]]
    for (const factor of node.types) {
      const res = expandType(factor, byName, visiting, consumedLiterals, recordConsumed, true)
      if (res.overflow) return res
      const next: Arm[] = []
      for (const a of arms) {
        for (const b of res.arms) {
          if (next.length >= MAX_PRODUCT_ARMS) return { arms: [], overflow: true }
          next.push([...a, ...b])
        }
      }
      arms = next
    }
    return { arms, overflow: false }
  }
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
    const name = node.typeName.text
    const def = byName.get(name)
    if (def && !visiting.has(name)) {
      visiting.add(name)
      const res = ts.isInterfaceDeclaration(def.node)
        ? { arms: [[def.node.members]], overflow: false }
        : expandType(def.node, byName, visiting, consumedLiterals, false, inIntersection)
      visiting.delete(name)
      return res
    }
  }
  return { arms: [[]], overflow: false }
}

function analyzeArm(arm: Arm): { isOkFalse: boolean; optFields: string[]; optBools: string[] } {
  const optMap = new Map<string, boolean>()
  let isOkFalse = false
  for (const members of arm) {
    for (const m of members) {
      if (isOkFalseProperty(m)) isOkFalse = true
      if (!ts.isPropertySignature(m) || !m.name || !m.questionToken) continue
      const name = propName(m.name)
      if (!name) continue
      const isBool = classifyBoolNode(m.type) === 'bool'
      optMap.set(name, (optMap.get(name) ?? false) || isBool)
    }
  }
  return {
    isOkFalse,
    optFields: [...optMap.keys()],
    optBools: [...optMap.entries()].filter(([, b]) => b).map(([k]) => k),
  }
}

/** True when a top-level composition (same rules as expandType, without descending into property values) has a direct required `ok: false`. */
function mentionsOkFalse(
  node: ts.TypeNode | ts.InterfaceDeclaration,
  byName: ReadonlyMap<string, TypeDef>,
  visited: Set<string>,
  inIntersection = false,
): boolean {
  if (ts.isInterfaceDeclaration(node)) return node.members.some(isOkFalseProperty)
  const shapeInner = unwrapShapeWrapper(node)
  if (shapeInner) return mentionsOkFalse(shapeInner, byName, visited, inIntersection)
  if (!inIntersection) {
    const containerInner = unwrapContainerWrapper(node)
    if (containerInner) return mentionsOkFalse(containerInner, byName, visited, false)
  }
  if (ts.isTypeLiteralNode(node)) return node.members.some(isOkFalseProperty)
  if (ts.isUnionTypeNode(node)) return node.types.some(t => mentionsOkFalse(t, byName, visited, inIntersection))
  if (ts.isIntersectionTypeNode(node)) return node.types.some(t => mentionsOkFalse(t, byName, visited, true))
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
    const def = byName.get(node.typeName.text)
    if (def) {
      const visitKey = `${def.name}:${inIntersection ? 1 : 0}`
      if (!visited.has(visitKey)) {
        visited.add(visitKey)
        return mentionsOkFalse(def.node, byName, visited, inIntersection)
      }
    }
  }
  return false
}

/** Record direct top-level TypeLiteralNodes of a composition so overflowing unions skip re-scanning trailing arms regardless of order. */
function markTopLevelLiterals(node: ts.TypeNode, out: Set<ts.TypeLiteralNode>, inIntersection = false): void {
  const shapeInner = unwrapShapeWrapper(node)
  if (shapeInner) { markTopLevelLiterals(shapeInner, out, inIntersection); return }
  if (!inIntersection) {
    const containerInner = unwrapContainerWrapper(node)
    if (containerInner) { markTopLevelLiterals(containerInner, out, false); return }
  }
  if (ts.isTypeLiteralNode(node)) { out.add(node); return }
  if (ts.isUnionTypeNode(node)) { for (const t of node.types) markTopLevelLiterals(t, out, inIntersection); return }
  if (ts.isIntersectionTypeNode(node)) { for (const t of node.types) markTopLevelLiterals(t, out, true) }
}

export type FailureBagHit = {
  path: string
  line: number
  optFields: string[]
  optBools: string[]
}

export type OverflowHit = { path: string; line: number }

const hitKey = (h: Pick<FailureBagHit, 'path' | 'optFields' | 'optBools'>): string =>
  `${h.path}: [${[...h.optFields].sort().join(', ')}] bool:[${[...h.optBools].sort().join(', ')}]`

/** Find failure-bag hits and failure-related intersection overflows separately so overflows cannot be allowlisted as fake fields. */
export function scanFailureBags(
  files: Array<{ path: string; text: string }>,
  maxOptionalFields = MAX_OPTIONAL_FIELDS,
  maxOptionalBools = MAX_OPTIONAL_BOOLS,
): { hits: FailureBagHit[]; overflows: OverflowHit[] } {
  const hits: FailureBagHit[] = []
  const overflows: OverflowHit[] = []
  for (const { path, text } of files) {
    if (skip(path)) continue
    const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1

    const defs: TypeDef[] = []
    const byName = new Map<string, TypeDef>()
    const register = (def: TypeDef) => { defs.push(def); byName.set(def.name, def) }
    for (const stmt of sf.statements) {
      if (ts.isTypeAliasDeclaration(stmt)) {
        register({ name: stmt.name.text, line: lineOf(stmt.getStart(sf)), node: stmt.type })
      } else if (ts.isInterfaceDeclaration(stmt)) {
        register({ name: stmt.name.text, line: lineOf(stmt.getStart(sf)), node: stmt })
      }
    }

    const consumedLiterals = new Set<ts.TypeLiteralNode>()
    const seenInline = new Set<ts.Node>()
    const checkArm = (line: number, arm: Arm, forceFailure: boolean) => {
      const { isOkFalse, optFields, optBools } = analyzeArm(arm)
      if (!forceFailure && !isOkFalse) return
      if (optFields.length <= maxOptionalFields && optBools.length <= maxOptionalBools) return
      hits.push({ path, line, optFields, optBools })
    }

    const expandTopLevel = (
      line: number,
      node: ts.TypeNode,
      visiting: Set<string>,
      isFailureName: boolean,
    ): Arm[] => {
      const res = expandType(node, byName, visiting, consumedLiterals, true)
      if (res.overflow) {
        markTopLevelLiterals(node, consumedLiterals)
        if (isFailureName || mentionsOkFalse(node, byName, new Set(visiting))) {
          overflows.push({ path, line })
        }
        return []
      }
      return res.arms
    }

    for (const def of defs) {
      const isFailureName = /Failure$/.test(def.name)
      if (!ts.isInterfaceDeclaration(def.node)) seenInline.add(def.node)
      const arms = ts.isInterfaceDeclaration(def.node)
        ? [[def.node.members]]
        : expandTopLevel(def.line, def.node, new Set([def.name]), isFailureName)
      for (const arm of arms) checkArm(def.line, arm, isFailureName)
    }

    // Also inspect `{ ok: false }` nodes outside top-level type aliases (e.g. inline return types, nested properties).
    // Only climb a union when an enclosing intersection sits above it so `Bad | { ok: true }` never re-expands `Bad`.
    const hasEnclosingIntersection = (start: ts.TypeNode): boolean => {
      let cur = start
      while (cur.parent && ts.isTypeNode(cur.parent)) {
        const p = cur.parent
        if (ts.isIntersectionTypeNode(p)) return true
        if (unwrapShapeWrapper(p) === cur || ts.isUnionTypeNode(p)) { cur = p; continue }
        return false
      }
      return false
    }
    const enclosingTypeRoot = (start: ts.TypeNode): ts.TypeNode => {
      let cur = start
      while (cur.parent && ts.isTypeNode(cur.parent)) {
        const p = cur.parent
        if (ts.isIntersectionTypeNode(p) || unwrapShapeWrapper(p) === cur) {
          cur = p
          continue
        }
        if (ts.isUnionTypeNode(p) && hasEnclosingIntersection(p)) {
          cur = p
          continue
        }
        if (unwrapContainerWrapper(p) === cur && !hasEnclosingIntersection(p)) {
          cur = p
          continue
        }
        break
      }
      return cur
    }
    const walk = (node: ts.Node) => {
      if (ts.isTypeLiteralNode(node) && !consumedLiterals.has(node)) {
        const root = enclosingTypeRoot(node)
        if (!seenInline.has(root)) {
          seenInline.add(root)
          const arms = expandTopLevel(lineOf(root.getStart(sf)), root, new Set(), false)
          for (const arm of arms) checkArm(lineOf(root.getStart(sf)), arm, false)
        }
      }
      ts.forEachChild(node, walk)
    }
    ts.forEachChild(sf, walk)
  }
  return { hits, overflows }
}

/** Find every failure arm (`{ ok: false }`, intersected/wrapped types, or `*Failure` types/interfaces) exceeding caps. */
export function findFailureBags(
  files: Array<{ path: string; text: string }>,
  maxOptionalFields = MAX_OPTIONAL_FIELDS,
  maxOptionalBools = MAX_OPTIONAL_BOOLS,
): FailureBagHit[] {
  return scanFailureBags(files, maxOptionalFields, maxOptionalBools).hits
}

export function violations(
  files: Array<{ path: string; text: string }>,
  allowed: readonly string[] = ALLOWED,
  maxOptionalFields = MAX_OPTIONAL_FIELDS,
  maxOptionalBools = MAX_OPTIONAL_BOOLS,
): string[] {
  const { hits, overflows } = scanFailureBags(files, maxOptionalFields, maxOptionalBools)
  const remaining = new Map<string, number>()
  for (const key of allowed) remaining.set(key, (remaining.get(key) ?? 0) + 1)

  const out: string[] = []
  for (const o of overflows) {
    out.push(`${o.path}:${o.line}: failure type intersection expands past ${MAX_PRODUCT_ARMS} arms — simplify or split into explicit tagged \`kind\` arms`)
  }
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
    const { hits, overflows } = scanFailureBags(files)
    for (const h of hits) console.log(`  '${hitKey(h)}',`)
    if (overflows.length) {
      console.error(`check-failure-bags: ${overflows.length} overflow(s)\n${overflows.map(o => `${o.path}:${o.line}`).join('\n')}`)
      process.exit(1)
    }
    process.exit(0)
  }
  const found = violations(files)
  if (found.length) {
    console.error(`check-failure-bags: ${found.length} violation(s)\n${found.join('\n')}`)
    process.exit(1)
  }
}
