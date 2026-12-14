import { describe, expect, test } from 'bun:test'
import { join } from 'path'
import { loadPersonas, parseReport } from '../persona.js'

const report = (over: Record<string, unknown> = {}) => ({
  goals: [{ goal: 'install it', reached: 'yes', minutes: 4, steps: 6 }, { goal: 'fix a bug', reached: 'partly', minutes: 9, steps: 12 }],
  frictions: [{ what: '`hydra up local` said "socket did not appear"', where: 'onboarding', severity: 'blocked', fix: 'say which log to read' }],
  praise: ['threads per task'],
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

  test('prose with no JSON is not a report', () => expect(parseReport('I ran out of time.', { goals: 2, powerUser: false }).ok).toBe(false))
})

// Regression: a persona edit that breaks the file stops every run at start instead of mid-swarm.
test('the shipped personas load, and exactly one is the power user', () => {
  const all = loadPersonas(join(import.meta.dir, '..', 'personas.toml'))
  expect(all.length).toBe(5)
  expect(all.filter(p => p.power_user).map(p => p.id)).toEqual(['rio'])
})
