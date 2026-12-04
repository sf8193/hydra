// A schedule's session_name: checked at load, rendered at the run, and the forms the daemon tries on a collision.
import { describe, expect, test } from 'bun:test'
import { renderedNameProblem, renderSessionName, sessionNameForms, sessionNameProblem, SESSION_NAME_MAX } from '../session-name.js'

describe('{isoweek}: the run\'s ISO-8601 week, w01 … w53, in the schedule\'s zone', () => {
  test('a Friday run in week 49 is review-w49; weeks under 10 are padded', () => {
    expect(renderSessionName('review-{isoweek}', new Date('2026-12-04T19:00:00Z'), 'UTC')).toBe('review-w49')
    expect(renderSessionName('review-{isoweek}-dan', new Date('2026-01-09T12:00:00Z'), 'UTC')).toBe('review-w02-dan')
  })

  test('the week with the year\'s first Thursday is week 1: around new year a date can belong to the other year\'s week', () => {
    const at = (iso: string) => renderSessionName('{isoweek}', new Date(iso), 'UTC')
    expect(at('2026-12-31T12:00:00Z')).toBe('w53')   // Thursday: 2026 has 53 weeks
    expect(at('2027-01-03T12:00:00Z')).toBe('w53')   // Sunday: still 2026's last week
    expect(at('2027-01-04T12:00:00Z')).toBe('w01')   // Monday
    expect(at('2025-12-29T12:00:00Z')).toBe('w01')   // Monday: already 2026's week 1
  })

  test('read in the schedule\'s zone, not UTC: Sunday 23:30 UTC is already Monday in Dubai', () => {
    const at = new Date('2026-12-06T23:30:00Z')
    expect(renderSessionName('r-{isoweek}', at, 'UTC')).toBe('r-w49')
    expect(renderSessionName('r-{isoweek}', at, 'Asia/Dubai')).toBe('r-w50')
  })
})

describe('what a session_name may be', () => {
  test('lowercase letters, digits and single dashes, starting with a letter; {isoweek} the only placeholder', () => {
    expect(sessionNameProblem('review-{isoweek}')).toBeUndefined()
    expect(sessionNameProblem('review-{isoweek}-tania')).toBeUndefined()
    expect(sessionNameProblem('weekly')).toBeUndefined()
    expect(sessionNameProblem('review-{week}')).toBe('unknown placeholder {week} (known: {isoweek})')
    for (const bad of ['Review-{isoweek}', 'review_{isoweek}', '9-review', '-review', 'review-', 'review--{isoweek}', 'review {isoweek}', '{isoweek}x.y', '']) {
      expect(sessionNameProblem(bad)).toContain('must start with a lowercase letter')
    }
    expect(sessionNameProblem('main')).toBe('"main" is a reserved address')
  })

  test('it renders short enough that a collision suffix (-2 … -99) keeps it within 24 characters', () => {
    expect(SESSION_NAME_MAX).toBe(24)
    expect(sessionNameProblem('abcdefghijklmnopq-{isoweek}')).toBeUndefined()   // 21
    expect(sessionNameProblem('abcdefghijklmnopqr-{isoweek}')).toBe('"abcdefghijklmnopqr-{isoweek}" renders up to 22 characters; at most 21, so with a collision\'s "-2" … "-99" it stays within 24')
  })

  test('the forms tried, first free wins: the name, then -2 … -99, each within the limit', () => {
    const forms = sessionNameForms('review-w49')
    expect(forms.slice(0, 3)).toEqual(['review-w49', 'review-w49-2', 'review-w49-3'])
    expect(forms.at(-1)).toBe('review-w49-99')
    expect(forms).toHaveLength(99)
    expect(renderedNameProblem('abcdefghijklmnopq-w49')).toBeUndefined()
    expect(renderedNameProblem('abcdefghijklmnopqr-w49')).toContain('at most 21')   // 22: over the rendered limit
    expect(renderedNameProblem('desk_c0x')).toContain('must start with a lowercase letter')   // never a `<specialist>_<conversation>` name
    expect(renderedNameProblem('main')).toBe('"main" is a reserved address')
    expect(renderedNameProblem('parent')).toBe('"parent" is a reserved address')
  })
})
