import { describe, expect, test } from 'bun:test'
import { scanFailureBags, violations } from '../../scripts/check-failure-bags.js'

const findFailureBags = (files: Array<{ path: string; text: string }>) => scanFailureBags(files).hits

describe('scripts/check-failure-bags.ts', () => {
  // Guards: flat `{ ok: false }` failure bags regressing with >2 optional fields or >1 optional boolean, plus non-`ok` `false` properties.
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
        'export type NotOkFlag = { cached: false; a?: true; b?: true }',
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

  // Guards: wrappers, container-wrapper intersection boundaries, interface refs, bool OR-merging, cycles, and owning-line attribution.
  test('handles wrappers, intersections, cycles, and attributes to owning type', () => {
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
        'interface BaseOpt { a?: true }',
        'export type WithIface = { ok: false; b?: true } & BaseOpt',
        'export type MergedBool = { ok: false; a?: boolean; b?: true } & { a?: string }',
        'type CycA = CycB & { ok: false; a?: true }',
        'type CycB = CycA & { b?: true }',
        'export type PromiseNoMerge = Promise<{ ok: false; a?: true }> & { b?: true }',
        'export type ArrayNoMerge = { ok: false; a?: true }[] & { b?: true }',
        'type PromErr = Promise<{ ok: false; a?: true }>',
        'export type AliasPromNoMerge = PromErr & { b?: true }',
        'export type DistPromNoMerge = (Promise<{ ok: false; a?: true }> | { ok: true }) & { b?: true }',
        'export type DistArrNoMerge = ({ ok: false; a?: true }[] | { ok: true }) & { b?: true }',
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
      { path: 'app/composed.ts', line: 13, optFields: ['b', 'a'], optBools: ['b', 'a'] },
      { path: 'app/composed.ts', line: 14, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/composed.ts', line: 15, optFields: ['b', 'a'], optBools: ['b', 'a'] },
      { path: 'app/composed.ts', line: 16, optFields: ['a', 'b'], optBools: ['a', 'b'] },
    ])
  })

  // Guards: inline intersections, distributed unions, `Bad | { ok: true }` not double-reporting, nested `{ ok: false }`, and lexer edge cases.
  test('catches inline intersections/distributed unions and avoids double-reporting Bad | { ok: true }', () => {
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
        'export function promiseNoOuterMerge(): Promise<{ ok: false; a?: true; b?: true }> & { c?: true } { throw new Error("x") }',
        'export type Outer = { ok: true; inner: { ok: false; a?: string; b?: string; c?: string } }',
        'export type OptionalOk = { ok?: false; a?: true; b?: true }',
        'type Bad = { ok: false; a?: true; b?: true }',
        'export function retUnion(): Bad | { ok: true } { throw new Error("x") }',
        'function* g() { const re = yield /foo { ok: false; a?: true; b?: true }/; return re }',
        'export type Clean = { ok: false; reason: string; fn?: Map<string, () => boolean>; meta?: { a?: true; b?: true; c?: true } }',
        'export type OkWithOpts = { ok: true; a?: string; b?: string; c?: string }',
        'export type Profile = { a?: boolean; b?: boolean; c?: boolean; d?: boolean }',
        'export const rt = (x: boolean) => ({ ok: false, reason: x ? "a" : "b", extra: x ? 1 : 2 })',
      ].join('\n'),
    }]
    expect(findFailureBags(files)).toEqual([
      { path: 'app/inline.ts', line: 11, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/inline.ts', line: 2, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/inline.ts', line: 4, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/inline.ts', line: 5, optFields: ['a', 'b', 'c'], optBools: ['a', 'b'] },
      { path: 'app/inline.ts', line: 6, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/inline.ts', line: 7, optFields: ['a', 'b', 'c'], optBools: ['a', 'b'] },
      { path: 'app/inline.ts', line: 8, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      { path: 'app/inline.ts', line: 9, optFields: ['a', 'b', 'c'], optBools: [] },
    ])
    expect(violations(files)).toHaveLength(8)
  })

  // Guards: overflow separation, deduplication (no 2x overflow), union expansion cap, and `mentionsOkFalse` top-level rules.
  test('reports failure and union overflows once, skips non-failure overflows, and tracks interface/wrapped/cyclic ok:false', () => {
    const nonFail = [{
      path: 'app/nonfail.ts',
      text: [
        'type U = { a: 1 } | { a: 2 } | { a: 3 } | { a: 4 }',
        'type Cyc = Cyc | { z: 1 }',
        'export type BigConfig = { onError?: (r: { ok: false; reason: string }) => void } & U & U & U & ({ x: 1 } | { x: 2 })',
        'export type BigPromFactor = U & U & U & ({ x: 1 } | { x: 2 }) & Promise<{ ok: false }>',
        'export type BigDistProm = U & U & U & ({ x: 1 } | { x: 2 }) & (Promise<{ ok: false }> | { ok: true })',
      ].join('\n'),
    }]
    expect(scanFailureBags(nonFail)).toEqual({ hits: [], overflows: [] })

    const overflowCases = [{
      path: 'app/overflow.ts',
      text: [
        'type U = { a: 1 } | { a: 2 } | { a: 3 } | { a: 4 }',
        'interface ErrIface { ok: false }',
        'type WrapErr = Readonly<ErrIface>',
        'type UnionErr = { ok: true } | WrapErr',
        'type CycErr = CycErr | { x: 1 }',
        'export type BigAlias = U & U & U & ({ x: 1 } | { x: 2 }) & Readonly<{ ok: false; a?: true; b?: true }>',
        'export type BigIface = U & U & U & ({ x: 1 } | { x: 2 }) & UnionErr',
        'export type BigCyc = U & U & U & ({ x: 1 } | { x: 2 }) & CycErr',
        'export function bigInline(): U & U & U & ({ x: 1 } | { x: 2 }) & Readonly<{ ok: false; a?: true; b?: true }> { throw 1 }',
        'type D0 = { x: 1 }',
        'type D1 = D0 | D0; type D2 = D1 | D1; type D3 = D2 | D2; type D4 = D3 | D3; type D5 = D4 | D4; type D6 = D5 | D5',
        'export type Exact64Failure = D6',
        'export type BigUnionFailure = D6 | D6',
        'export type OrderIndependent = D6 | D6 | { ok: false; a?: true; b?: true }',
        'export type OrderWrapped = D6 | D6 | Readonly<{ ok: false; a?: true; b?: true }>',
        'export type OrderContainer = D6 | D6 | Promise<{ ok: false; a?: true; b?: true }>',
        'export type OrderIntersect = D6 | D6 | ({ ok: false; a?: true; b?: true } & { c?: true })',
        'export type OrderDistProm = (U & U & U & ({ x: 1 } | { x: 2 })) & (Promise<{ ok: false; a?: true; b?: true }> | { ok: true })',
        'type W = Promise<{ ok: false }>',
        'export type Unpoisoned = (U & U & U & ({ x: 1 } | { x: 2 }) & W) | W',
      ].join('\n'),
    }]
    expect(scanFailureBags(overflowCases)).toEqual({
      hits: [
        { path: 'app/overflow.ts', line: 18, optFields: ['a', 'b'], optBools: ['a', 'b'] },
      ],
      overflows: [
        { path: 'app/overflow.ts', line: 6 },
        { path: 'app/overflow.ts', line: 7 },
        { path: 'app/overflow.ts', line: 13 },
        { path: 'app/overflow.ts', line: 14 },
        { path: 'app/overflow.ts', line: 15 },
        { path: 'app/overflow.ts', line: 16 },
        { path: 'app/overflow.ts', line: 17 },
        { path: 'app/overflow.ts', line: 20 },
        { path: 'app/overflow.ts', line: 9 },
      ],
    })
    expect(violations(overflowCases, ['app/overflow.ts: [<intersection-overflow>] bool:[]'])).toHaveLength(11)
  })

  // Guards: skip() filters, sorted line-independent multiset ALLOWED keys (decrementing one per hit), bool escalation, and stale entries.
  test('skips non-production paths and enforces sorted multiset ALLOWED decrement and bool tracking', () => {
    const files = [
      { path: 'web/view.tsx', text: 'export type Bad = { ok: false; a?: true; b?: true }' },
      { path: 'skip.test.ts', text: 'export type Bad = { ok: false; a?: true; b?: true }' },
      { path: 'types.d.ts', text: 'export type Bad = { ok: false; a?: true; b?: true }' },
      { path: 'test-setup.ts', text: 'export type Bad = { ok: false; a?: true; b?: true }' },
      { path: 'docs/doc.ts', text: 'export type Bad = { ok: false; a?: true; b?: true }' },
      {
        path: 'app/old.ts',
        text: [
          'type A = { ok: false; b?: true; a?: true }',
          'type B = { ok: false; a?: true; b?: true }',
          'type C = { ok: false; a?: string; b?: string; c?: string }',
        ].join('\n'),
      },
    ]
    expect(findFailureBags(files)).toHaveLength(3)
    expect(violations(files, ['app/old.ts: [a, b] bool:[a, b]', 'app/old.ts: [a, b, c] bool:[]'])).toHaveLength(1)
    expect(violations(files, ['app/old.ts: [a, b] bool:[a, b]', 'app/old.ts: [a, b] bool:[a, b]', 'app/old.ts: [a, b, c] bool:[]'])).toEqual([])
    expect(violations(files, ['app/old.ts: [a, b] bool:[a, b]', 'app/old.ts: [a, b] bool:[a, b]', 'app/old.ts: [a, b, c] bool:[a, b]'])).toHaveLength(2)
    expect(violations(files, ['app/old.ts: [a, b] bool:[a, b]', 'app/old.ts: [a, b] bool:[a, b]', 'app/old.ts: [a, b, c] bool:[]', 'app/old.ts: [x, y] bool:[x, y]'])).toEqual([
      'app/old.ts: [x, y] bool:[x, y]: 1 ALLOWED entry no longer matches — delete from ALLOWED in scripts/check-failure-bags.ts',
    ])
  })
})
