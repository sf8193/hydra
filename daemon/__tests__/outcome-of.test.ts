import { test, expect } from 'bun:test'
import { deliverFailureExit, deliverFailureFlags, deliverFailureWord, isUncertainDeliverFailure, outcomeOf, type DeliverExit, type DeliverFailure } from '../../app/targets.js'
import { deliverWord, type DeliverWord } from '../../shared/exit-codes.js'

test('a rejection the engine marks retryable lands as deferred (exit 5), so a caller retries it (#782)', () => {
  const l = outcomeOf({ status: 'rejected', retryable: true, reason: 'turn is busy' }, false)
  expect(l).toMatchObject({ ok: false, failure: { kind: 'deferred', cause: 'turn is busy' } })
  expect(!l.ok && deliverFailureExit(l.failure)).toBe(5)
  expect(!l.ok && l.failure.reason).toContain('turn is busy')
  expect(!l.ok && deliverWord(deliverFailureExit(l.failure), l.failure.reason)).toBe('deferred')
})

test('a rejection that cannot clear is exit 3', () => {
  const l = outcomeOf({ status: 'rejected', retryable: false, reason: 'session is retiring' }, false)
  expect(l).toEqual({ ok: false, failure: { kind: 'gone', reason: 'delivery rejected: session is retiring', cause: 'session is retiring' } })
  expect(!l.ok && deliverFailureExit(l.failure)).toBe(3)
})

test('unknown still exits 6', () => {
  const l = outcomeOf({ status: 'unknown', reason: 'timeout' }, false)
  expect(l).toMatchObject({ ok: false, failure: { kind: 'failed', cause: 'timeout', uncertain: true } })
  expect(!l.ok && deliverFailureExit(l.failure)).toBe(6)
})

test('only a send that may have landed is uncertain', () => {
  const uncertain = (r: Parameters<typeof outcomeOf>[0]) => {
    const out = outcomeOf(r, false)
    return !out.ok && isUncertainDeliverFailure(out.failure)
  }
  expect(uncertain({ status: 'unknown', reason: 'x' })).toBe(true)
  expect(uncertain({ status: 'rejected', retryable: false, reason: 'x', mayHaveLanded: true })).toBe(true)
  expect(uncertain({ status: 'rejected', retryable: false, reason: 'x' })).toBe(false)
  expect(uncertain({ status: 'rejected', retryable: true, reason: 'x' })).toBe(false)
})

test('deliverFailureExit, deliverFailureWord, and deliverFailureFlags derive the exact values for every kind', () => {
  const cases: Array<[DeliverFailure, DeliverExit, DeliverWord, Record<string, true> | undefined, boolean]> = [
    [{ kind: 'permanent', reason: 'too large' }, 3, 'failed', { permanent: true }, false],
    [{ kind: 'gone', reason: 'dead' }, 3, 'failed', undefined, false],
    [{ kind: 'gone', reason: 'rejected', uncertain: true }, 3, 'failed', { uncertain: true }, true],
    [{ kind: 'orphaned', reason: 'no bridge' }, 4, 'failed', undefined, false],
    [{ kind: 'wait', reason: 'at max' }, 5, 'deferred', { wait: true }, false],
    [{ kind: 'deferred', reason: 'booting' }, 5, 'deferred', undefined, false],
    [{ kind: 'stuck', reason: 'stuck: unknown_dialog — waiting' }, 5, 'failed', undefined, false],
    [{ kind: 'failed', reason: 'error' }, 6, 'failed', undefined, false],
    [{ kind: 'failed', reason: 'unknown', uncertain: true }, 6, 'failed', { uncertain: true }, true],
    [{ kind: 'in-flight', reason: 'pending' }, 7, 'deferred', undefined, false],
    [{ kind: 'no-specialist', reason: 'missing' }, 8, 'failed', undefined, false],
    [{ kind: 'malformed', reason: 'bad' }, 8, 'failed', { malformed: true }, false],
  ]
  for (const [failure, exit, word, flags, uncertain] of cases) {
    expect(deliverFailureExit(failure)).toBe(exit)
    expect(deliverFailureWord(failure)).toBe(word)
    expect(deliverWord(exit, failure.reason)).toBe(word)
    expect(deliverFailureFlags(failure)).toEqual(flags)
    expect(isUncertainDeliverFailure(failure)).toBe(uncertain)
  }
})
