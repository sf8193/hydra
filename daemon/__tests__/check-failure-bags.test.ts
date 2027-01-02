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
    expect(findFailureBags(files)).toEqual([
      { path: 'app/example.ts', line: 3, optFields: ['a', 'b', 'c'], optBools: [] },
      { path: 'app/example.ts', line: 5, optFields: ['busy', 'refused'], optBools: ['busy', 'refused'] },
    ])
    expect(violations(files)).toHaveLength(2)
  })

  // Guards: string/template literal optional fields being dropped or misclassified as booleans, plus multi-line declarations.
  test('preserves string literal tokens and handles multi-line declarations without false positives', () => {
    const files = [{
      path: 'app/multiline.ts',
      text: [
        'export type StrOpts = { ok: false; a?: "foo"; b?: "bar"; c?: `baz` }',
        'export type BoolPlusStr = { ok: false; mode?: true | "auto"; busy?: boolean }',
        'export type StrPlusBool = { ok: false; state?: "unknown" | false; retry?: true }',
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
      { path: 'app/multiline.ts', line: 4, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/multiline.ts', line: 13, optFields: ['a', 'b', 'c'], optBools: [] },
    ])
  })

  // Guards: bidirectional/parenthesized/distributed intersections, same-file `{ ok: false } & NamedType`, and `type *Failure` layouts.
  test('distributes intersections uniformly across { ok: false }, same-file aliases, and *Failure unions', () => {
    const files = [{
      path: 'app/composed.ts',
      text: [
        'export type Right = { ok: false; a?: true } & { b?: true; c?: string }',
        'export type Left = { ok: true } | { a?: true } & { ok: false; b?: true }',
        'export type Paren = { ok: true } | ({ ok: false; a?: true }) & { b?: true }',
        'type SendErr = { a?: true; b?: true }',
        'export type SendOutcome = { ok: true } | ({ ok: false } & SendErr)',
        'export type IntersectFailure = { kind: "bad"; a?: true } & { b?: true }',
        'export type DistFailure = { reason: string; a?: true } & ({ kind: "x"; b?: true } | { kind: "y"; c?: string })',
        'export type NewlineFailure =',
        '  { kind: "bad"; reason: string; a?: true; b?: true }',
        'export type GenericOkFailure<T = { a?: true; b?: true }> = { kind: "ok"; reason: string }',
        'export type AfterSemiFailure = string; type Config = { a?: true; b?: true; c?: true }',
      ].join('\n'),
    }]
    expect(findFailureBags(files)).toEqual([
      { path: 'app/composed.ts', line: 1, optFields: ['a', 'b', 'c'], optBools: ['a', 'b'] },
      { path: 'app/composed.ts', line: 2, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/composed.ts', line: 3, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/composed.ts', line: 4, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/composed.ts', line: 6, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/composed.ts', line: 7, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/composed.ts', line: 9, optFields: ['a', 'b'], optBools: ['a', 'b'] },
    ])
  })

  // Guards: equivalent/nested boolean unions missed and arrow-function return types or string unions misclassified as booleans.
  test('classifies boolean unions accurately', () => {
    for (const t of ['true', 'false', 'boolean', 'undefined | boolean', '(boolean | undefined)', 'true | false', 'boolean | null', 'true | (undefined | null)', '(true | undefined) | false']) {
      expect([t, isOptionalBoolType(t)]).toEqual([t, true])
    }
    for (const t of ['', 'string', '() => boolean', 'string | boolean', 'boolean | number', 'true | __STR__', '__STR__ | true', 'boolean |']) {
      expect([t, isOptionalBoolType(t)]).toEqual([t, false])
    }
  })

  // Guards: false positives on generics with `=>`, tuples/parens, nested optionals, `ok: true`, inline return annotations, comments, and `.tsx`/`.test`.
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

  // Guards: inline `{ ok: false }` return type annotations outside `type` aliases still being caught.
  test('catches inline { ok: false } return-type annotations outside type aliases', () => {
    const files = [{
      path: 'app/inline.ts',
      text: 'export async function run(): Promise<{ ok: false; a?: string; b?: string; c?: string }> { throw new Error("x") }',
    }]
    expect(findFailureBags(files)).toEqual([
      { path: 'app/inline.ts', line: 1, optFields: ['a', 'b', 'c'], optBools: [] },
    ])
  })

  // Guards: line-number churn, same-line duplicate collisions, string->boolean escalation under ALLOWED, and stale ALLOWED entries.
  test('uses line-independent multiset ALLOWED keys with bool tracking and reports stale entries', () => {
    const files = [{
      path: 'app/old.ts',
      text: '\n\ntype A = { ok: false; a?: true; b?: true }; type B = { ok: false; c?: string; d?: string; e?: string }',
    }]
    expect(violations(files, ['app/old.ts: [a, b] bool:[a, b]'])).toHaveLength(1)
    expect(violations(files, ['app/old.ts: [a, b] bool:[a, b]', 'app/old.ts: [c, d, e] bool:[]'])).toEqual([])
    expect(violations(files, ['app/old.ts: [a, b] bool:[a, b]', 'app/old.ts: [c, d, e] bool:[c, d]'])).toHaveLength(2)
    expect(violations(files, ['app/old.ts: [a, b] bool:[a, b]', 'app/old.ts: [c, d, e] bool:[]', 'app/old.ts: [x, y] bool:[x, y]'])).toEqual([
      'app/old.ts: [x, y] bool:[x, y]: 1 ALLOWED entry no longer matches — delete from ALLOWED in scripts/check-failure-bags.ts',
    ])
  })
})
