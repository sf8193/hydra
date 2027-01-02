import { describe, expect, test } from 'bun:test'
import { findFailureBags, violations } from '../../scripts/check-failure-bags.js'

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
        '  ok: (false)',
        '  reason: string',
        '  busy?: true',
        '  refused?: boolean | undefined',
        '}',
      ].join('\n'),
    }]
    expect(findFailureBags(files)).toEqual([
      { path: 'app/example.ts', line: 1, optFields: ['a', 'b', 'c'], optBools: [] },
      { path: 'app/example.ts', line: 5, optFields: ['busy', 'refused'], optBools: ['busy', 'refused'] },
    ])
    expect(violations(files)).toHaveLength(2)
  })

  // Guards: string/template literals, boolean unions, multi-line declarations, and generic defaults with `=>`.
  test('handles string literals, boolean unions, multi-line types, and generic defaults accurately', () => {
    const files = [{
      path: 'app/types.ts',
      text: [
        'export type StrOpts = { ok: false; a?: "foo"; b?: "bar"; c?: `baz` }',
        'export type BoolPlusStr = { ok: false; mode?: true | "auto"; busy?: boolean }',
        'export type StrPlusBool = { ok: false; state?: "unknown" | false; retry?: true }',
        'export type NestedBool = {',
        '  ok:',
        '    false',
        '  a?:',
        '    true | (undefined | null)',
        '  b?:',
        '    (false | undefined) | true',
        '}',
        'export type GenericOkFailure<T = () => void> = { kind: "bad"; a?: true; b?: true }',
        'export type GenericDefaultIgnored<T = { a?: true; b?: true }> = { kind: "ok"; reason: string }',
        'export type AfterSemiFailure = string; export interface IfaceFailure { kind: "x"; a?: true; b?: true }',
      ].join('\n'),
    }]
    expect(findFailureBags(files)).toEqual([
      { path: 'app/types.ts', line: 1, optFields: ['a', 'b', 'c'], optBools: [] },
      { path: 'app/types.ts', line: 4, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/types.ts', line: 12, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/types.ts', line: 14, optFields: ['a', 'b'], optBools: ['a', 'b'] },
    ])
  })

  // Guards: wrappers (`Readonly`/`Promise`/`Array`/`[]`), intersections, distribution, same-file aliases, and owning-line attribution.
  test('handles wrappers, intersections, distribution, same-file aliases, and attributes to owning type', () => {
    const files = [{
      path: 'app/composed.ts',
      text: [
        'export type Right = { ok: false; a?: true } & { b?: true; c?: string }',
        'export type Left = { ok: true } | { a?: true } & { ok: false; b?: true }',
        'export type Paren = { ok: true } | ({ ok: false; a?: true }) & { b?: true }',
        'type SendErr = { a?: true; b?: true }',
        'export type A = { ok: false } & SendErr',
        'export type B = { ok: false } & SendErr',
        'export type DistFailure = { reason: string; a?: true } & ({ kind: "x"; b?: true } | { kind: "y"; c?: string })',
        'export type Wrapped = Readonly<{ ok: false; a?: true; b?: true }>',
        'export type ArrWrapped = { ok: false; a?: true; b?: true }[]',
        'export type WrappedFailure = Promise<{ kind: "bad"; a?: true; b?: true }>',
      ].join('\n'),
    }]
    expect(findFailureBags(files)).toEqual([
      { path: 'app/composed.ts', line: 1, optFields: ['a', 'b', 'c'], optBools: ['a', 'b'] },
      { path: 'app/composed.ts', line: 2, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/composed.ts', line: 3, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/composed.ts', line: 5, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/composed.ts', line: 6, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/composed.ts', line: 7, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/composed.ts', line: 8, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/composed.ts', line: 9, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/composed.ts', line: 10, optFields: ['a', 'b'], optBools: ['a', 'b'] },
    ])
  })

  // Guards: inline intersections, nested `{ ok: false }` inside outer aliases, and lexer edge cases (`x! / 2`, `yield /re/`).
  test('catches inline intersections, nested failure bags, and ignores regexes/division/comments', () => {
    const files = [{
      path: 'app/inline.ts',
      text: [
        'const q = (1 as number)! / 2',
        'export async function run(): Promise<{ ok: false; a?: true } & { b?: true }> { throw new Error("x") }',
        'export type Outer = { ok: true; inner: { ok: false; a?: string; b?: string; c?: string } }',
        'function* g() { const re = yield /foo { ok: false; a?: true; b?: true }/; return re }',
        'export type Clean = { ok: false; reason: string; fn?: Map<string, () => boolean>; meta?: { a?: true; b?: true; c?: true } }',
        'export type OkWithOpts = { ok: true; a?: string; b?: string; c?: string }',
        'export type Profile = { a?: boolean; b?: boolean; c?: boolean; d?: boolean }',
        'export const rt = (x: boolean) => ({ ok: false, reason: x ? "a" : "b", extra: x ? 1 : 2 })',
      ].join('\n'),
    }]
    expect(findFailureBags(files)).toEqual([
      { path: 'app/inline.ts', line: 2, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/inline.ts', line: 3, optFields: ['a', 'b', 'c'], optBools: [] },
    ])
  })

  // Guards: `.tsx` and `.test.ts` exclusion, line-independent multiset ALLOWED keys, bool escalation, and stale ALLOWED entries.
  test('skips .tsx/.test files and enforces line-independent multiset ALLOWED keys with bool tracking', () => {
    const files = [
      { path: 'web/view.tsx', text: 'export const V = () => <div>{`{ ok: false; a?: true; b?: true; c?: true }`}</div>' },
      { path: 'daemon/__tests__/skip.test.ts', text: 'type Bad = { ok: false; a?: true; b?: true; c?: true }' },
      {
        path: 'app/old.ts',
        text: [
          'type A = { ok: false; a?: string; b?: string; c?: string }',
          'type B = { ok: false; a?: boolean; b?: boolean; c?: string }',
        ].join('\n'),
      },
    ]
    expect(findFailureBags(files)).toHaveLength(2)
    expect(violations(files, ['app/old.ts: [a, b, c] bool:[]'])).toHaveLength(1)
    expect(violations(files, ['app/old.ts: [a, b, c] bool:[]', 'app/old.ts: [a, b, c] bool:[a, b]'])).toEqual([])
    expect(violations(files, ['app/old.ts: [a, b, c] bool:[]', 'app/old.ts: [a, b, c] bool:[a, b]', 'app/old.ts: [x, y] bool:[x, y]'])).toEqual([
      'app/old.ts: [x, y] bool:[x, y]: 1 ALLOWED entry no longer matches — delete from ALLOWED in scripts/check-failure-bags.ts',
    ])
  })
})
