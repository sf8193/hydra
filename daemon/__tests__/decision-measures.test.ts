// The measures the operator reads together (design brief: fewer asks while overrides stay low; the hit rate alone misleads), all
// derived from the log: posted per kind in the last 7 days and the 7 before, guesses held per kind, by how answered and per rule, the
// override rate over acts whose Override stood, acts outside their rule, and expired and voided closes. Volume counts every decision
// posted, however it closed; only the rates leave out what a guess cannot be judged by (guessHeld).
import { expect, test } from 'bun:test'
import { decisionMeasures, guessHeld, type Entry } from '../../infra/decision-log.js'
import { RULE_QUOTED_MAX, footerText, measuresFooter } from '../../app/commands/decisions.js'

const NOW = Date.parse('2026-12-13T00:30:00Z')
const ago = (days: number) => new Date(NOW - days * 86_400_000).toISOString()
const ask = (id: string, days: number, extra = {}) => ({ event: 'asked', kind: 'ask', id, session: 's', thread: 't', messageId: 'm', question: 'Q?', options: ['x', 'y'], pick: 'a', at: ago(days), ...extra })
const act = (id: string, days: number, extra = {}) => ({ event: 'acted', id, session: 's', thread: 't', messageId: 'm', did: 'did', at: ago(days), ...extra })
const close = (id: string, how: string, extra = {}) => ({ event: 'closed', id, how, by: '100', evidence: { clickerId: '100', text: 't', at: ago(0) }, at: ago(0), ...extra })
const REFUNDS = '- **Refunds**: refund under $50.'
const log = [
  ask('q1', 1, { rule: 'refund under $50', ruleLine: REFUNDS }), close('q1', 'tap', { choice: 'a' }),
  // Other words of the same rule: one rule, by its line.
  ask('q2', 2, { kind: 'confirm', rule: 'Refunds**: refund under', ruleLine: REFUNDS }), close('q2', 'typed', { choice: 'b' }),
  ask('q3', 8), close('q3', 'expired'),
  ask('q4', 9), close('q4', 'voided'),
  // Written before ruleLine: counted by its words.
  act('a1', 1, { rule: 'keep it simple x' }),
  act('a2', 3, { rule: 'keep it simple x' }), close('a2', 'override'),
  act('a3', 3, { rule: 'keep it simple x' }), close('a3', 'withdrawn'),
  act('a4', 10, { breach: 'it cites none of the operator\'s rules' }),
  act('a5', 1, { rule: 'keep it simple x' }),
  ask('q5', 20),
] as Entry[]

test('every measure is derived from the log', () => {
  const m = decisionMeasures(log, NOW)
  expect(m.weeks).toEqual([{ ask: 1, confirm: 1, acted: 4 }, { ask: 2, confirm: 0, acted: 1 }])
  expect(m.held).toEqual({ ask: { held: 1, of: 1 }, confirm: { held: 0, of: 1 }, acted: { held: 2, of: 4 } })
  expect(m.byHow).toEqual({ tap: { held: 1, of: 1 }, typed: { held: 0, of: 1 } })
  // A withdrawn act had its Override taken off by a kill: it is not in the override rate.
  expect(m.overridden).toEqual({ held: 1, of: 4 })
  expect([...m.byRule]).toEqual([[REFUNDS, { held: 1, of: 2 }], ['keep it simple x', { held: 2, of: 3 }]])
  expect({ expired: m.expired, voided: m.voided, outside: m.outside }).toEqual({ expired: 1, voided: 1, outside: 1 })
})

test('the footer gives each measure a line, and leaves out a line with nothing to say', () => {
  expect(measuresFooter(log, NOW)).toEqual([
    'Last 7 days: 1 ask, 1 confirm-first, 4 acts; the 7 before: 2 asks, 0 confirm-firsts, 1 act.',
    'All time, guesses held: 1 of 1 ask, 0 of 1 confirm-first, 2 of 4 acts; 3 of 6 in all (50%).',
    'All time, sessions guessed your pick by tap in 1 of 1 (100%), by typed reply, as the session read it, in 0 of 1 (0%).',
    'All time, you overrode 1 of 4 acts (25%).',
    'All time, 1 act was outside your rules, so it should have been asked first.',
    // Most-cited first; a rule's line is quoted as code, so its markup shows as written.
    'All time, guesses held by rule: `keep it simple x` 2 of 3; `- **Refunds**: refund under $50.` 1 of 2.',
    'All time, expired unanswered: 1; voided by their session: 1.',
  ])
  expect(measuresFooter([], NOW)).toEqual([])
  // Older than two weeks and never answered: nothing to say.
  expect(measuresFooter([ask('q5', 20)] as Entry[], NOW)).toEqual([])
})

test('a week is the 7 days up to now: a decision exactly 7 days old is in the week before, and one from the future in neither', () => {
  const m = decisionMeasures([ask('w0', 0), ask('w1', 7), ask('w2', 14), ask('w3', -1)] as Entry[], NOW)
  expect(m.weeks).toEqual([{ ask: 1, confirm: 0, acted: 0 }, { ask: 1, confirm: 0, acted: 0 }])
})

test('a decision of a kind this build does not know is in no measure, and the footer still renders', () => {
  const newer = [ask('n1', 1, { kind: 'poll', rule: 'refund under $50' }), close('n1', 'tap', { choice: 'a' }), ask('n2', 1, { kind: 'poll' }), close('n2', 'expired'), ask('q1', 1), close('q1', 'tap', { choice: 'a' })] as Entry[]
  const m = decisionMeasures(newer, NOW)
  expect(m.weeks[0]).toEqual({ ask: 1, confirm: 0, acted: 0 })
  expect(m.held).toEqual({ ask: { held: 1, of: 1 }, confirm: { held: 0, of: 0 }, acted: { held: 0, of: 0 } })
  expect({ byRule: m.byRule.size, expired: m.expired }).toEqual({ byRule: 0, expired: 0 })
  expect(measuresFooter(newer, NOW)[1]).toBe('All time, guesses held: 1 of 1 ask; 1 of 1 in all (100%).')
})

test('the footer names the 5 most-cited rules and counts the rest; a backtick in a rule cannot end its quote', () => {
  // Rule i is cited 7 - i times, each guess held.
  const rules = (n: number) => [...Array(n).keys()].flatMap(i => [...Array(7 - i).keys()].flatMap(j => [ask(`r${i}${j}`, 1, { rule: `rule \`${i}\` words` }), close(`r${i}${j}`, 'tap', { choice: 'a' })])) as Entry[]
  const byRule = (n: number) => measuresFooter(rules(n), NOW).find(l => l.includes('by rule'))
  expect(byRule(7)).toBe("All time, guesses held by rule: `rule '0' words` 7 of 7; `rule '1' words` 6 of 6; `rule '2' words` 5 of 5; `rule '3' words` 4 of 4; `rule '4' words` 3 of 3; and 2 more rules.")
  expect(byRule(6)).toEndWith('; and 1 more rule.')
  expect(byRule(5)).toEndWith('`rule \'4\' words` 3 of 3.')
})

test('five long rules are each cut at a word, outside their code span, and the footer stays one message on any gateway', () => {
  // Discord's 2000 is the smallest message any gateway takes (gateways/*.ts maxMessageLength).
  const long = (n: number) => `- **Rule ${n}**: ${'refund the customer in full whenever '.repeat(30)}`
  // Cited more often than the log's own rules, so all five shown are long.
  const rules = [...Array(6)].flatMap((_, n) => [...Array(4)].flatMap((_, i) => [ask(`r${n}${i}`, 1, { rule: 'x', ruleLine: long(n) }), close(`r${n}${i}`, 'tap', { choice: 'a' })]))
  const footer = measuresFooter([...log, ...rules] as Entry[], NOW)
  const byRule = footer.find(l => l.startsWith('All time, guesses held by rule:'))!
  const quoted = byRule.match(/`[^`]*`…?/g)!
  expect(quoted).toHaveLength(5)
  quoted.forEach((q, n) => {
    // The span holds a whole-word start of the rule's line, within the cap; the ellipsis follows the closing backtick.
    const inner = q.slice(1, -2)
    expect(q).toEndWith('`…')
    expect(inner.length).toBeLessThanOrEqual(RULE_QUOTED_MAX)
    expect(long(n).startsWith(inner) && long(n)[inner.length] === ' ').toBe(true)
  })
  expect(byRule).toEndWith('; and 3 more rules.')
  expect(`No decisions waiting on you.${footerText([...log, ...rules] as Entry[], NOW)}`.length).toBeLessThan(2000)
  // A rule within the cap is quoted whole.
  expect(footer.join('\n')).not.toContain('keep it simple x`…')
})

test('the override rate counts exactly the acts guessHeld judges, so it can never disagree with the other rates', () => {
  const acts = [
    act('o1', 1), close('o1', 'override'),
    act('o2', 1),
    act('o3', 1), close('o3', 'withdrawn'),
    // Outside its rule and then withdrawn: a miss regardless, so judged, though never overridden.
    act('o4', 1, { breach: 'none' }), close('o4', 'withdrawn'),
    // void_decision refuses an act, so only a hand edit or a later build writes this; guessHeld does not judge it, nor does the rate.
    act('o5', 1), close('o5', 'voided'),
    // A close this build does not know.
    act('o6', 1), close('o6', 'moved'),
  ] as Entry[]
  const judged = acts.filter(e => e.event === 'acted' && guessHeld(acts, e) !== undefined)
  expect(judged.map(e => (e as { id: string }).id)).toEqual(['o1', 'o2', 'o4'])
  expect(decisionMeasures(acts, NOW).overridden).toEqual({ held: 1, of: judged.length })
})
