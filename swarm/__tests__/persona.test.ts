import { describe, expect, test } from 'bun:test'
import { join } from 'path'
import { loadPersonas, parseReport } from '../persona.js'

const report = (over: Record<string, unknown> = {}) => ({
  goals: [{ goal: 'install it', reached: 'yes', minutes: 4, steps: 6 }, { goal: 'fix a bug', reached: 'partly', minutes: 9, steps: 12 }],
  frictions: [{ what: '`hydra up local` said "socket did not appear"', where: 'onboarding', severity: 'blocked', fix: 'say which log to read' }],
  praise: ['threads per task'],
  attention: [{ what: 'checked whether spark had started', minutes: 2, kind: 'check', hydra_could_have: 'post when a session starts work' }],
  ...over,
})
const fenced = (r: object) => `Here is my report.\n\n\`\`\`json\n${JSON.stringify(r, null, 2)}\n\`\`\`\n`

// Regression: step 3 aggregates reports by these fields; a report with a missing or misspelled field would be counted wrong or dropped.
describe('parseReport', () => {
  test('takes the last json block of the final message', () => {
    const text = '```json\n{"draft": true}\n```\n' + fenced(report())
    const r = parseReport(text, { goals: 2, powerUser: false })
    expect(r.ok && r.report.frictions[0].severity).toBe('blocked')
  })

  test('names each field that is wrong', () => {
    const r = parseReport(fenced(report({ frictions: [{ what: 'x', where: 'setup', severity: 'slow', fix: 'y' }, { what: 'x', where: 'chat', severity: 'meh', fix: 'y' }], goals: [{ goal: 'a', reached: 'maybe', minutes: 1, steps: 1 }] })), { goals: 2, powerUser: false })
    expect(r.ok ? [] : r.errors).toEqual([
      'goals has 1 entries, want 2',
      'goals[0] needs goal, reached (yes|partly|no), minutes and steps',
      'frictions[0] needs what, where (onboarding|chat|feature), severity (blocked|slow|confusing|annoying) and fix',
      'frictions[1] needs what, where (onboarding|chat|feature), severity (blocked|slow|confusing|annoying) and fix',
    ])
  })

  test('the power user must list org gaps', () => {
    expect(parseReport(fenced(report()), { goals: 2, powerUser: true }).ok).toBe(false)
    expect(parseReport(fenced(report({ org_gaps: [] })), { goals: 2, powerUser: true }).ok).toBe(false)
    const ok = parseReport(fenced(report({ org_gaps: [{ gap: 'reviews wait for me', proposal: 'a standing reviewer role' }] })), { goals: 2, powerUser: true })
    expect(ok.ok && ok.report.org_gaps?.length).toBe(1)
  })

  // Regression: the attention ledger is the operator's main measure; a report without it, or with an unexplained empty one, is not usable.
  test('requires the attention list, and a reason when it is empty', () => {
    const want = { goals: 2, powerUser: false }
    expect(parseReport(fenced(report({ attention: undefined })), want).ok).toBe(false)
    expect(parseReport(fenced(report({ attention: [] })), want).ok).toBe(false)
    expect(parseReport(fenced(report({ attention: [], attention_empty_reason: 'hydra never needed me' })), want).ok).toBe(true)
    expect(parseReport(fenced(report({ attention: [{ what: 'x', minutes: 1, kind: 'nap', hydra_could_have: 'y' }] })), want).ok).toBe(false)
  })

  test('prose with no JSON is not a report', () => expect(parseReport('I ran out of time.', { goals: 2, powerUser: false }).ok).toBe(false))
})

// Regression: a persona edit that breaks the file stops every run at start instead of mid-swarm.
test('the shipped personas load, and exactly one is the power user', () => {
  const all = loadPersonas(join(import.meta.dir, '..', 'personas.toml'))
  expect(all.length).toBe(5)
  expect(all.filter(p => p.power_user).map(p => p.id)).toEqual(['rio'])
})
