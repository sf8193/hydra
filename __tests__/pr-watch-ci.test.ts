import { describe, test, expect } from 'bun:test'
import { conflictChange, formatWakeSummary, parseWakeOn, shouldNotifyCiChange, shouldNotifyGreen, shouldWakeGreen, summarizeCheckStatus, type CheckStatusType, type WakeEvent } from '../connectors/github/pr-watch.js'

const SHA_A = 'aaaa'
const SHA_B = 'bbbb'

describe('shouldNotifyCiChange — same SHA transitions', () => {
  const cases: Array<[CheckStatusType, CheckStatusType, boolean, string]> = [
    ['unknown', 'pending',  false, 'unknown→pending: no notification (still settling)'],
    ['unknown', 'success',  false, 'unknown→success: no notification (not a failure)'],
    ['unknown', 'failure',  true,  'unknown→failure: MUST notify'],
    ['unknown', 'unknown',  false, 'unknown→unknown: no change'],
    ['pending', 'pending',  false, 'pending→pending: no change'],
    ['pending', 'success',  false, 'pending→success: no notification (not a failure)'],
    ['pending', 'failure',  true,  'pending→failure: notify (CI failed)'],
    ['pending', 'unknown',  false, 'pending→unknown: no notification'],
    ['success', 'success',  false, 'success→success: no change'],
    ['success', 'failure',  true,  'success→failure: notify (regression)'],
    ['success', 'pending',  false, 'success→pending: no notification (new push settling)'],
    ['success', 'unknown',  false, 'success→unknown: no notification'],
    ['failure', 'failure',  false, 'failure→failure: no change'],
    ['failure', 'success',  false, 'failure→success: no notification (not a failure)'],
    ['failure', 'pending',  false, 'failure→pending: no notification (retrying)'],
    ['failure', 'unknown',  false, 'failure→unknown: no notification'],
  ]

  for (const [last, next, expected, label] of cases) {
    test(label, () => {
      expect(shouldNotifyCiChange(last, SHA_A, next, SHA_A)).toBe(expected)
    })
  }
})

describe('shouldNotifyCiChange — new SHA (force push / new commit)', () => {
  test('new SHA + failure: always notify (even from unknown)', () => {
    for (const last of ['unknown', 'pending', 'success', 'failure'] as CheckStatusType[]) {
      expect(shouldNotifyCiChange(last, SHA_A, 'failure', SHA_B)).toBe(true)
    }
  })

  test('new SHA + success: never notify (not a failure)', () => {
    for (const last of ['unknown', 'pending', 'success', 'failure'] as CheckStatusType[]) {
      expect(shouldNotifyCiChange(last, SHA_A, 'success', SHA_B)).toBe(false)
    }
  })

  test('new SHA + pending: no notification', () => {
    for (const last of ['unknown', 'pending', 'success', 'failure'] as CheckStatusType[]) {
      expect(shouldNotifyCiChange(last, SHA_A, 'pending', SHA_B)).toBe(false)
    }
  })
})

describe('shouldNotifyGreen — opt-in edge trigger, once per head commit', () => {
  const ok = (headSha: string) => ({ status: 'success' as CheckStatusType, headSha })
  const cases: Array<[string, { notifyGreen?: boolean; greenAnnouncedSha?: string }, { status: CheckStatusType; headSha: string } | null, boolean]> = [
    ['not opted in: never', {}, ok(SHA_A), false],
    ['opted out explicitly: never', { notifyGreen: false }, ok(SHA_A), false],
    ['first success on a head: announce', { notifyGreen: true }, ok(SHA_A), true],
    ['already green at opt-in (nothing announced yet): announce once', { notifyGreen: true, greenAnnouncedSha: undefined }, ok(SHA_A), true],
    ['same sha already announced: repeat poll is silent', { notifyGreen: true, greenAnnouncedSha: SHA_A }, ok(SHA_A), false],
    ['restart with persisted greenAnnouncedSha: silent', JSON.parse(JSON.stringify({ notifyGreen: true, greenAnnouncedSha: SHA_A })), ok(SHA_A), false],
    ['new push goes green: announce again', { notifyGreen: true, greenAnnouncedSha: SHA_A }, ok(SHA_B), true],
    ['pending: never', { notifyGreen: true }, { status: 'pending', headSha: SHA_A }, false],
    ['failure: never', { notifyGreen: true }, { status: 'failure', headSha: SHA_A }, false],
    ['unknown (no checks): never', { notifyGreen: true }, { status: 'unknown', headSha: SHA_A }, false],
    ['null fetch (API failure/partial): hold', { notifyGreen: true }, null, false],
    ['success with empty sha: never', { notifyGreen: true }, ok(''), false],
  ]
  for (const [label, entry, check, expected] of cases) {
    test(label, () => { expect(shouldNotifyGreen(entry, check)).toBe(expected) })
  }

  test('failure→success on the same head announces (failure never set greenAnnouncedSha)', () => {
    const entry = { notifyGreen: true } as { notifyGreen: boolean; greenAnnouncedSha?: string }
    expect(shouldNotifyGreen(entry, { status: 'failure', headSha: SHA_A })).toBe(false)
    expect(shouldNotifyGreen(entry, ok(SHA_A))).toBe(true)
  })
})

describe('shouldWakeGreen — opt-in via wake_on including "green", independent of notifyGreen', () => {
  const ok = (headSha: string) => ({ status: 'success' as CheckStatusType, headSha })
  const cases: Array<[string, { wakeOn?: WakeEvent[]; greenWokenSha?: string; notifyGreen?: boolean; greenAnnouncedSha?: string }, { status: CheckStatusType; headSha: string } | null, boolean]> = [
    ['default (wakeOn omitted): never wakes on green', {}, ok(SHA_A), false],
    ['notifyGreen true without wake_on green: never wakes', { notifyGreen: true }, ok(SHA_A), false],
    ['wake_on [feedback, close]: never wakes on green', { wakeOn: ['feedback', 'close'] }, ok(SHA_A), false],
    ['wake_on includes green: first success wakes', { wakeOn: ['feedback', 'green', 'close'] }, ok(SHA_A), true],
    ['independent of greenAnnouncedSha: already posted still wakes once', { wakeOn: ['feedback', 'green', 'close'], notifyGreen: true, greenAnnouncedSha: SHA_A }, ok(SHA_A), true],
    ['same sha already woken: repeat poll is silent', { wakeOn: ['green'], greenWokenSha: SHA_A }, ok(SHA_A), false],
    ['restart with persisted greenWokenSha: silent', JSON.parse(JSON.stringify({ wakeOn: ['green'], greenWokenSha: SHA_A })), ok(SHA_A), false],
    ['new push goes green: wakes again', { wakeOn: ['green'], greenWokenSha: SHA_A }, ok(SHA_B), true],
    ['unknown (no checks): never wakes', { wakeOn: ['green'] }, { status: 'unknown', headSha: SHA_A }, false],
    ['pending / failure / null / empty sha: never wakes', { wakeOn: ['green'] }, { status: 'pending', headSha: SHA_A }, false],
    ['null fetch holds', { wakeOn: ['green'] }, null, false],
    ['empty sha never wakes', { wakeOn: ['green'] }, ok(''), false],
  ]
  for (const [label, entry, check, expected] of cases) {
    test(label, () => { expect(shouldWakeGreen(entry, check)).toBe(expected) })
  }
})

describe('parseWakeOn and formatWakeSummary', () => {
  test('omitted returns undefined; empty or unknown throws; duplicates canonicalize', () => {
    expect(parseWakeOn(undefined)).toBeUndefined()
    expect(() => parseWakeOn([])).toThrow('non-empty list')
    expect(() => parseWakeOn(['merge'])).toThrow('invalid wake_on value')
    expect(() => parseWakeOn(['green', 'bogus'])).toThrow('invalid wake_on value')
    expect(parseWakeOn(['close', 'feedback', 'close'])).toEqual(['feedback', 'close'])
    expect(parseWakeOn(['close', 'green', 'feedback'])).toEqual(['feedback', 'green', 'close'])
  })

  test('formatWakeSummary names what will and will not wake the session', () => {
    expect(formatWakeSummary(['green'])).toBe('wakes you on: green. Not on: review feedback, merge or close.')
    expect(formatWakeSummary(['close'])).toBe('wakes you on: merge or close. Not on: review feedback, green.')
    expect(formatWakeSummary(['feedback', 'close'])).toBe('wakes you on: review feedback, merge or close. Not on: green.')
    expect(formatWakeSummary(['feedback', 'green', 'close'])).toBe('wakes you on: review feedback, green, merge or close.')
  })
})

describe('summarizeCheckStatus — definition of green', () => {
  const URL = 'https://github.com/o/r/pull/1'
  const run = (name: string, conclusion: string | null, status = 'completed') => ({ name, status, conclusion, html_url: '' })

  test('PR with no checks is unknown, never green', () => {
    expect(summarizeCheckStatus(SHA_A, { check_runs: [] }, { statuses: [] }, URL)).toEqual({ headSha: SHA_A, status: 'unknown', failed: [], total: 0 })
  })

  test('passing checks, skipped checks, and neutral checks count as green', () => {
    expect(summarizeCheckStatus(SHA_A, { check_runs: [run('ci', 'success'), run('deploy', 'skipped'), run('lint', 'neutral')] }, { statuses: [] }, URL))
      .toEqual({ headSha: SHA_A, status: 'success', failed: [], total: 3 })
    expect(summarizeCheckStatus(SHA_A, { check_runs: [run('only-skipped', 'skipped')] }, { statuses: [] }, URL))
      .toEqual({ headSha: SHA_A, status: 'success', failed: [], total: 1 })
  })

  test('any pending check or commit status is pending, not green', () => {
    expect(summarizeCheckStatus(SHA_A, { check_runs: [run('ci', 'success'), run('e2e', null, 'in_progress')] }, { statuses: [] }, URL)?.status).toBe('pending')
    expect(summarizeCheckStatus(SHA_A, { check_runs: [run('ci', 'success')] }, { statuses: [{ context: 'vercel', state: 'pending' }] }, URL)?.status).toBe('pending')
  })

  test('any failing check conclusion or commit status is failure, not green', () => {
    for (const c of ['failure', 'cancelled', 'timed_out', 'startup_failure', 'action_required']) {
      expect(summarizeCheckStatus(SHA_A, { check_runs: [run('ci', c)] }, { statuses: [] }, URL)?.status).toBe('failure')
    }
    for (const s of ['failure', 'error']) {
      expect(summarizeCheckStatus(SHA_A, { check_runs: [] }, { statuses: [{ context: 'ctx', state: s }] }, URL)?.status).toBe('failure')
    }
  })

  test('partial API failure holds state (returns null)', () => {
    expect(summarizeCheckStatus(SHA_A, null, { statuses: [] }, URL)).toBeNull()
    expect(summarizeCheckStatus(SHA_A, { check_runs: [run('ci', 'success')] }, null, URL)).toBeNull()
  })
})

describe('conflictChange', () => {
  const cases: Array<[boolean | undefined, boolean | null | undefined, boolean, boolean, string]> = [
    [undefined, false, true,  true,  'first poll, conflicting: alert'],
    [false,     false, true,  true,  'clean→conflict: alert'],
    [true,      false, true,  false, 'still conflicting: quiet'],
    [true,      true,  false, false, 'conflict→clean: quiet, state resets'],
    [false,     true,  false, false, 'clean stays clean'],
    [false,     null,  false, false, 'null (GitHub computing) keeps clean'],
    [true,      null,  true,  false, 'null keeps conflict, no re-alert'],
    [undefined, null,  false, false, 'null on first poll: nothing'],
    [true,      undefined, true, false, 'fetch failed (no PR data) keeps conflict'],
  ]
  for (const [last, mergeable, conflict, newConflict, label] of cases) {
    test(label, () => {
      expect(conflictChange(last, mergeable)).toEqual({ conflict, newConflict })
    })
  }
})
