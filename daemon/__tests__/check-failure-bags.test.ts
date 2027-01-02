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

  // Guards: false positives on tagged unions, nested optional objects, `ok: true`, capability tables, comments, and `<= 2` optionals.
  test('ignores compliant shapes, nested optionals, strings/comments, and non-failure types', () => {
    const files = [{
      path: 'app/clean.ts',
      text: [
        '// { ok: false; a?: true; b?: true; c?: true }',
        'const doc = "{ ok: false; a?: true; b?: true; c?: true }"',
        'export type Profile = { a?: boolean; b?: boolean; c?: boolean; d?: boolean }',
        'export type OkWithOpts = { ok: true; a?: string; b?: string; c?: string }',
        'export type SmallFailure = { ok: false; reason: string; cause?: string; uncertain?: true }',
        'export type Nested =',
        '  | { ok: false; reason: string; meta?: { a?: true; b?: true; c?: true } }',
        'export type Tagged =',
        '  | { ok: false; kind: "busy"; reason: string }',
        '  | { ok: false; kind: "refused"; reason: string; detail?: string }',
      ].join('\n'),
    }]
    expect(findFailureBags(files)).toEqual([])
    expect(violations(files)).toEqual([])
  })

  // Guards: runtime object literals with ternaries not being mistaken for optional type fields.
  test('ignores runtime { ok: false, ... } objects and non-production files', () => {
    const files = [
      {
        path: 'app/runtime.ts',
        text: 'function f(x: boolean) { return { ok: false, reason: x ? "a" : "b", extra: x ? 1 : 2 } }',
      },
      {
        path: 'daemon/__tests__/skip.test.ts',
        text: 'type Bad = { ok: false; a?: true; b?: true; c?: true }',
      },
    ]
    expect(findFailureBags(files)).toEqual([])
  })

  // Guards: ALLOWED ratchet suppressing known hits and failing on stale entries.
  test('supports shrink-only ALLOWED entries and reports stale ones', () => {
    const files = [{
      path: 'app/old.ts',
      text: 'type Old = { ok: false; a?: true; b?: true }',
    }]
    expect(violations(files, ['app/old.ts:1'])).toEqual([])
    expect(violations(files, ['app/old.ts:1', 'app/gone.ts:9'])).toEqual([
      'app/gone.ts:9: no longer violates — delete this entry from ALLOWED in scripts/check-failure-bags.ts',
    ])
  })
})
