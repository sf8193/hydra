import { describe, expect, test } from 'bun:test'
import { findFailureBags, isOptionalBoolType, violations } from '../../scripts/check-failure-bags.js'

describe('scripts/check-failure-bags.ts', () => {
  // Guards: flat `{ ok: false }` failure bags regressing with >2 optional fields or >1 optional boolean.
  test('flags { ok: false } arms exceeding optional-field or optional-bool caps', () => {
    const files = [{
      path: 'app/example.ts',
      text: [
        'export type ThreeOpts =',
        '  | { ok: true; id: string }',
        '  | { ok: false; reason: string; a?: string; b?: number; c?: string }',
        '',
        'export type TwoBools = {',
        '  ok: false',
        '  reason: string',
        '  busy?: true',
        '  refused?: boolean | undefined',
        '}',
      ].join('\n'),
    }]
    const hits = findFailureBags(files)
    expect(hits).toEqual([
      { path: 'app/example.ts', line: 3, optFields: ['a', 'b', 'c'], optBools: [] },
      { path: 'app/example.ts', line: 5, optFields: ['busy', 'refused'], optBools: ['busy', 'refused'] },
    ])
    expect(violations(files)).toHaveLength(2)
  })

  // Guards: single string/template literal optional fields blanked by stripCommentsAndStrings, plus multi-line ok:false and optionals.
  test('counts blanked string literal optionals and multi-line declarations', () => {
    const files = [{
      path: 'app/multiline.ts',
      text: [
        'export type StrOpts = { ok: false; a?: "foo"; b?: "bar"; c?: `baz` }',
        'export type SplitOk = {',
        '  ok:',
        '    false',
        '  a?:',
        '    boolean',
        '  b?:',
        '    | false',
        '    | undefined',
        '}',
        'export type SplitUnion = {',
        '  ok: false',
        '  a?:',
        '    | "x"',
        '    | "y"',
        '  b?: string',
        '  c?: string',
        '}',
      ].join('\n'),
    }]
    expect(findFailureBags(files)).toEqual([
      { path: 'app/multiline.ts', line: 1, optFields: ['a', 'b', 'c'], optBools: [] },
      { path: 'app/multiline.ts', line: 2, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/multiline.ts', line: 11, optFields: ['a', 'b', 'c'], optBools: [] },
    ])
  })

  // Guards: `{ ok: false } & { ... }` intersections and `type *Failure` tagged-union arms bypassing the ratchet.
  test('catches inline intersections and type *Failure union arms', () => {
    const files = [{
      path: 'app/composed.ts',
      text: [
        'export type Intersect = { ok: false; a?: true } & { b?: true; c?: string }',
        'export type MyFailure =',
        '  | { kind: "ok-ish"; reason: string; cause?: string }',
        '  | { kind: "bad"; reason: string; x?: true; y?: false }',
        '  | { kind: "wide"; meta?: { a?: true; b?: true; c?: true }; a?: string; b?: string; c?: string }',
      ].join('\n'),
    }]
    expect(findFailureBags(files)).toEqual([
      { path: 'app/composed.ts', line: 1, optFields: ['a', 'b', 'c'], optBools: ['a', 'b'] },
      { path: 'app/composed.ts', line: 4, optFields: ['x', 'y'], optBools: ['x', 'y'] },
      { path: 'app/composed.ts', line: 5, optFields: ['meta', 'a', 'b', 'c'], optBools: [] },
    ])
  })

  // Guards: equivalent boolean unions missed and arrow-function return types miscounted as booleans.
  test('classifies boolean unions accurately', () => {
    for (const t of ['true', 'false', 'boolean', 'undefined | boolean', '(boolean | undefined)', 'true | false', 'boolean | null']) {
      expect([t, isOptionalBoolType(t)]).toEqual([t, true])
    }
    for (const t of ['', 'string', '() => boolean', 'string | boolean', 'boolean | number']) {
      expect([t, isOptionalBoolType(t)]).toEqual([t, false])
    }
  })

  // Guards: false positives on generics with `=>`, tuples/parens, nested optionals, `ok: true`, capability tables, comments, and `<= 2` optionals.
  test('ignores compliant shapes, nested optionals, generics/tuples/arrows, comments, and .tsx/.test files', () => {
    const files = [
      {
        path: 'app/clean.ts',
        text: [
          '// { ok: false; a?: true; b?: true; c?: true }',
          'const doc = "{ ok: false; a?: true; b?: true; c?: true }"',
          'export type Profile = { a?: boolean; b?: boolean; c?: boolean; d?: boolean }',
          'export type OkWithOpts = { ok: true; a?: string; b?: string; c?: string }',
          'export type SmallFailure = { ok: false; reason: string; cause?: string; uncertain?: true }',
          'export type Nested =',
          '  | { ok: false; reason: string; fn?: Map<string, () => boolean>; pair?: [string, boolean] }',
          '  | { ok: false; reason: string; meta?: { a?: true; b?: true; c?: true } }',
          'export type Tagged =',
          '  | { ok: false; kind: "busy"; reason: string }',
          '  | { ok: false; kind: "refused"; reason: string; detail?: string }',
        ].join('\n'),
      },
      {
        path: 'app/runtime.ts',
        text: 'function f(x: boolean) { return { ok: false, reason: x ? "a" : "b", extra: x ? 1 : 2 } }',
      },
      {
        path: 'web/view.tsx',
        text: 'export const V = () => <div>{`{ ok: false; a?: true; b?: true; c?: true }`}</div>',
      },
      {
        path: 'daemon/__tests__/skip.test.ts',
        text: 'type Bad = { ok: false; a?: true; b?: true; c?: true }',
      },
    ]
    expect(findFailureBags(files)).toEqual([])
    expect(violations(files)).toEqual([])
  })

  // Guards: line-number churn, same-line duplicate collisions, and stale ALLOWED entries on fixed files.
  test('uses line-independent multiset ALLOWED keys and reports stale entries', () => {
    const files = [{
      path: 'app/old.ts',
      text: '\n\ntype A = { ok: false; a?: true; b?: true }; type B = { ok: false; c?: true; d?: true }',
    }]
    expect(violations(files, ['app/old.ts: [a, b]'])).toHaveLength(1)
    expect(violations(files, ['app/old.ts: [a, b]', 'app/old.ts: [c, d]'])).toEqual([])
    expect(violations(files, ['app/old.ts: [a, b]', 'app/old.ts: [c, d]', 'app/old.ts: [x, y]'])).toEqual([
      'app/old.ts: [x, y]: 1 ALLOWED entry no longer matches — delete from ALLOWED in scripts/check-failure-bags.ts',
    ])
  })
})
