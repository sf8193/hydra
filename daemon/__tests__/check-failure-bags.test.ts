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
        'export type ReadonlyArrFailure = readonly { a?: true; b?: true }[]',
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
      { path: 'app/composed.ts', line: 11, optFields: ['a', 'b'], optBools: ['a', 'b'] },
    ])
  })

  // Guards: inline distributed unions inside intersections, nested `{ ok: false }`, optional `ok?: false`, overflow separation, and lexer edge cases.
  test('catches inline intersections/distributed unions, nested failure bags, and ignores non-failure overflows/regexes', () => {
    const files = [{
      path: 'app/inline.ts',
      text: [
        'const q = (1 as number)! / 2',
        'export async function run(): Promise<{ ok: false; a?: true } & { b?: true }> { throw new Error("x") }',
        'type Extra = { b?: true }',
        'export function dist(): ({ ok: true } | { ok: false; a?: true }) & Extra { throw new Error("x") }',
        'export function distOnce(): ({ ok: true } | { ok: false; a?: true; b?: true }) & { c?: string } { throw new Error("x") }',
        'export function wrappedBoth(): Readonly<{ ok: false; a?: true }> & Readonly<{ b?: true }> { throw new Error("x") }',
        'export function wrappedOnce(): Readonly<{ ok: false; a?: true; b?: true }> & { c?: string } { throw new Error("x") }',
        'export type Outer = { ok: true; inner: { ok: false; a?: string; b?: string; c?: string } }',
        'export type OptionalOk = { ok?: false; a?: true; b?: true }',
        'type U = { a: 1 } | { a: 2 } | { a: 3 } | { a: 4 }',
        'export type NonFailureBig = { onError?: (r: { ok: false; reason: string }) => void } & U & U & U & ({ x: 1 } | { x: 2 })',
        'function* g() { const re = yield /foo { ok: false; a?: true; b?: true }/; return re }',
        'export type Clean = { ok: false; reason: string; fn?: Map<string, () => boolean>; meta?: { a?: true; b?: true; c?: true } }',
        'export type OkWithOpts = { ok: true; a?: string; b?: string; c?: string }',
        'export type Profile = { a?: boolean; b?: boolean; c?: boolean; d?: boolean }',
        'export const rt = (x: boolean) => ({ ok: false, reason: x ? "a" : "b", extra: x ? 1 : 2 })',
      ].join('\n'),
    }]
    expect(findFailureBags(files)).toEqual([
      { path: 'app/inline.ts', line: 2, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/inline.ts', line: 4, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/inline.ts', line: 5, optFields: ['a', 'b', 'c'], optBools: ['a', 'b'] },
      { path: 'app/inline.ts', line: 6, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/inline.ts', line: 7, optFields: ['a', 'b', 'c'], optBools: ['a', 'b'] },
      { path: 'app/inline.ts', line: 8, optFields: ['a', 'b', 'c'], optBools: [] },
    ])
    expect(violations(files)).toHaveLength(6)

    const overflowFail = [{
      path: 'app/overflow.ts',
      text: [
        'type U = { a: 1 } | { a: 2 } | { a: 3 } | { a: 4 }',
        'export type BigFailure = U & U & U & ({ x: 1 } | { x: 2 })',
      ].join('\n'),
    }]
    expect(violations(overflowFail, ['app/overflow.ts: [<intersection-overflow>] bool:[]'])).toEqual([
      'app/overflow.ts:2: failure type intersection expands past 64 arms — simplify or split into explicit tagged `kind` arms',
      'app/overflow.ts: [<intersection-overflow>] bool:[]: 1 ALLOWED entry no longer matches — delete from ALLOWED in scripts/check-failure-bags.ts',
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
