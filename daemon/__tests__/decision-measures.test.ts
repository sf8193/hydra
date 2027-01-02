// The measures the operator reads together (design brief: fewer asks while overrides stay low; the held rate alone misleads), all
// derived from the log: posted per kind in the last 7 days and the 7 before, guesses held per kind, by how answered and per rule, the
// override rate over acts whose Override stood, acts outside their rule, expired and voided closes, and the why the operator gave a miss.
// Volume counts every decision posted, however it closed; only the rates leave out what a guess cannot be judged by (guessHeld). This
// file pins the footer, once; the other decision tests pin the facts, not the words.
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { decideDecisionClick, decideWhyClick, decisionClick, voidDecision } from '../../app/decisions.js'
import * as targets from '../../app/targets.js'
import { DECISIONS_LOG, closedLine, decisionMeasures, guessHeld, readLog, unreviewedMisses, whyOf, whyOffer, whyRow, type Asked, type Closed, type Entry, type TapAnswer } from '../../infra/decision-log.js'
import { footerText, measuresFooter } from '../../app/commands/decisions.js'
import { STATE_DIR, gateway } from '../../infra/config.js'
import { registry } from '../../sessions/registry.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import type { ButtonClick } from '../../gateways/gateway.js'
import { asked, closed, logOf, operatorConfig } from './decision-fixtures.js'

const orig = { send: gateway.send, edit: gateway.edit, isThreadId: gateway.isThreadId }
// A spy a failed spec left in place (its own restore never ran) is undone here, so later specs do not fail for the wrong reason.
afterEach(() => { mock.restore(); Object.assign(gateway, orig); registry.delete('s1'); registry.deleteThread('t1'); _setHydraConfigForTesting(undefined) })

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
  expect(m.weeks).toEqual([{ ask: 1, confirm: 1, act: 4 }, { ask: 2, confirm: 0, act: 1 }])
  expect(m.held).toEqual({ ask: { held: 1, of: 1 }, confirm: { held: 0, of: 1 }, act: { held: 2, of: 4 } })
  expect(m.byHow).toEqual({ tap: { held: 1, of: 1 }, typed: { held: 0, of: 1 } })
  // A withdrawn act had its Override taken off by a kill: it is not in the override rate.
  expect(m.overridden).toEqual({ held: 1, of: 4 })
  expect([...m.byRule]).toEqual([[REFUNDS, { held: 1, of: 2 }], ['keep it simple x', { held: 2, of: 3 }]])
  expect({ expired: m.expired, voided: m.voided, outside: m.outside }).toEqual({ expired: 1, voided: 1, outside: 1 })
  // q1 answered after 1 day, q2 after 2: the median of two is their mean.
  expect(m.toAnswer).toEqual({ median: 1.5 * 86_400_000, of: 2 })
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
    'All time, you answered in a median of 1d 12h (2 answers, by tap or typed reply).',
  ])
  expect(measuresFooter([], NOW)).toEqual([])
  // Older than two weeks and never answered: nothing to say.
  expect(measuresFooter([ask('q5', 20)] as Entry[], NOW)).toEqual([])
})

test('a week is the 7 days up to now: a decision exactly 7 days old is in the week before, and one from the future in neither', () => {
  const m = decisionMeasures([ask('w0', 0), ask('w1', 7), ask('w2', 14), ask('w3', -1)] as Entry[], NOW)
  expect(m.weeks).toEqual([{ ask: 1, confirm: 0, act: 0 }, { ask: 1, confirm: 0, act: 0 }])
})

test('a decision of a kind this build does not know is in no measure, and the footer still renders', () => {
  const newer = [ask('n1', 1, { kind: 'poll', rule: 'refund under $50' }), close('n1', 'tap', { choice: 'a' }), ask('n2', 1, { kind: 'poll' }), close('n2', 'expired'), ask('q1', 1), close('q1', 'tap', { choice: 'a' })] as Entry[]
  const m = decisionMeasures(newer, NOW)
  expect(m.weeks[0]).toEqual({ ask: 1, confirm: 0, act: 0 })
  expect(m.held).toEqual({ ask: { held: 1, of: 1 }, confirm: { held: 0, of: 0 }, act: { held: 0, of: 0 } })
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
    expect(inner.length).toBeLessThanOrEqual(80)   // the footer's cap on a quoted rule
    expect(long(n).startsWith(inner) && long(n)[inner.length] === ' ').toBe(true)
  })
  // The quoted text itself: a rule's line cut at the last word inside 80 characters, the ellipsis after the closing backtick.
  expect(quoted).toContain('`- **Rule 0**: refund the customer in full whenever refund the customer in full`…')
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

test('the time to answer is from the ask to the operator\'s answer, tap or typed, voided after or not, and leaves out a decision with no answer that counts', () => {
  const answered = (id: string, hours: number, how = 'tap') => [ask(id, 3), close(id, how, { choice: 'a', evidence: { clickerId: '100', text: 't', at: new Date(Date.parse(ago(3)) + hours * 3_600_000).toISOString() }, at: ago(0) })]
  const log = [
    ...answered('t1', 1), ...answered('t2', 2, 'typed'), ...answered('t3', 9),
    // Answered, then voided: the answer was given, so it counts (v1, 0.5h). Expired, withdrawn: no answer of the operator's. An override is not an answer to an ask.
    ...answered('v1', 0.5), close('v1', 'voided'),
    ask('e1', 3), close('e1', 'expired'), ask('w1', 3), close('w1', 'withdrawn'), act('o1', 3), close('o1', 'override'),
    // A kind this build does not know.
    ask('n1', 3, { kind: 'poll' }), close('n1', 'tap', { choice: 'a', evidence: { clickerId: '100', text: 't', at: ago(3) } }),
  ] as Entry[]
  // The answer's own time (evidence.at), not when its line was written (at): the middle of 0.5h, 1h, 2h and 9h.
  expect(decisionMeasures(log, NOW).toAnswer).toEqual({ median: 1.5 * 3_600_000, of: 4 })
  expect(decisionMeasures([...log, ...answered('t4', 4)] as Entry[], NOW).toAnswer).toEqual({ median: 2 * 3_600_000, of: 5 })
  expect(decisionMeasures([ask('q', 1)] as Entry[], NOW).toAnswer).toBeUndefined()
  expect(measuresFooter(log, NOW)).toContain('All time, you answered in a median of 1h 30m (4 answers, by tap or typed reply).')
  expect(measuresFooter(answered('t1', 1) as Entry[], NOW)).toContain('All time, you answered in a median of 1h (1 answer, by tap or typed reply).')
})


test('a guess counts only on a closed decision, and holds only when the operator chose the session\'s pick; a typed answer is counted apart from a tap', () => {
  const b = { ...asked, id: 'bbbbbbbbbb' }, c = { ...asked, id: 'cccccccccc' }, d = { ...asked, id: 'dddddddddd' }
  const log = [asked, b, c, d, closed, { ...closed, id: b.id, choice: 'a' }, { ...closed, id: d.id, how: 'typed', choice: 'none', evidence: { operatorMessageId: 'm', text: 'neither', at: closed.at } }] as Entry[]
  const m = decisionMeasures(log, NOW)
  expect(m.byHow).toEqual({ tap: { held: 1, of: 2 }, typed: { held: 0, of: 1 } })
  expect(m.held.ask).toEqual({ held: 1, of: 3 })
  // A decision still open, expired, voided unanswered or withdrawn is no answer of the operator's: it counts nowhere.
  const none = [asked, { ...closed, how: 'expired', by: 'hydra' }, { ...asked, id: 'vvvvvvvvvv' }, { ...closed, id: 'vvvvvvvvvv', how: 'voided' }] as Entry[]
  expect(decisionMeasures(none, NOW).held.ask).toEqual({ held: 0, of: 0 })
  expect(decisionMeasures(none, NOW).byHow).toEqual({})
})

test('the decisions list ends with the footer, after its first line', async () => {
  const { handleDecisionsIntercept } = await import('../../app/commands/decisions.js')
  writeFileSync(join(STATE_DIR, DECISIONS_LOG), [asked, closed].map(e => '\n' + JSON.stringify(e)).join(''))
  const sent: string[] = []
  ;(gateway as any).send = async (c: string, t: string) => { sent.push(t); return { id: 'r', channelId: c } }
  await handleDecisionsIntercept({ channelId: 'c1', id: 'm' } as any, NOW)
  rmSync(join(STATE_DIR, DECISIONS_LOG))
  expect(sent[0]).toStartWith('No decisions waiting on you.')
  expect(sent[0]).toContain(footerText([asked, closed] as Entry[], NOW).trim().split('\n')[0])
})


// The why row: a miss may say why, once, in one tap.
test('a missed tap keeps a why row; the operator says why once, the session is told the lesson, and a one-off leaves the misses a review reads', async () => {
  // A confirm-first: a prepared act, so "Never this kind" (ask first) is a lesson it can take.
  const confirm: Asked = { ...asked, kind: 'confirm' }
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify(confirm))
  registry.setThread('t1', 's1')
  operatorConfig()
  const told: string[] = [], seen: string[] = []
  const spy = spyOn(targets, 'toThread').mockImplementation(async (_t: string, text: string) => { told.push(text); return { ok: true } as any })
  const click = (customId: string, edited = true) => ({ userId: '100', customId, messageContent: 'card', edited: async () => edited,
    respond: async (t: string, b?: { id: string }[]) => { seen.push(`respond:${t.split('\n').at(-1)}${b ? ` [${b.map(x => x.id.split(':').at(-1)).join(' ')}]` : ''}`) }, clearButtons: async (t: string) => { seen.push(`clear:${t.split('\n').slice(-2).join(' / ')}`) } }) as unknown as ButtonClick
  // A held guess has no why row (whyOffer, as its close is written), and no why to give.
  expect(whyOffer(confirm, { ...closed, choice: 'a' } as TapAnswer)).toEqual([])
  expect(decideWhyClick('decision:0123456789:why:never', '100', ['100'], () => [confirm])).toMatchObject({ kind: 'refuse' })
  expect(decideWhyClick('decision:0123456789:why:never', '200', ['100'], () => [confirm, closed])).toMatchObject({ kind: 'refuse', text: expect.stringContaining('operator') })
  expect(decideWhyClick('decision:9999999999:why:never', '100', ['100'], () => [confirm, closed])).toMatchObject({ kind: 'refuse', text: expect.stringContaining('no record') })
  expect(decideWhyClick('decision:0123456789:why:sometimes', '100', ['100'], () => [confirm, closed])).toEqual({ kind: 'not-ours' })
  expect(decideDecisionClick('decision:0123456789:why:never', '100', ['100'], [confirm, closed], false, NOW)).toEqual({ kind: 'not-ours' })
  // A typed answer that misses offers no row: its words are in the thread.
  expect(decideWhyClick('decision:0123456789:why:other', '100', ['100'], () => [confirm, { ...closed, how: 'typed' } as Closed])).toMatchObject({ kind: 'refuse' })
  await decisionClick(click('decision:0123456789:b', false), dir, NOW)
  // The why row is on a card hydra redrew, so an edited card still takes it.
  await decisionClick(click('decision:0123456789:why:never'), dir, NOW)
  await decisionClick(click('decision:0123456789:why:once'), dir, NOW)
  spy.mockRestore()
  // The why row, as the miss's card leaves it: the prompt and one button per why. Then the chosen why on the card, and the second tap refused.
  expect(seen[0]).toBe('respond:Why, if it helps? [once never other]')
  expect(seen[1]).toContain('You chose outcomes first (my pick was decisions first)')
  expect(seen[1]).toContain('Why: Never this kind')
  expect(seen[2]).toBe('respond:You already said why on this one. Nothing was recorded.')
  expect(seen).toHaveLength(3)
  for (const part of ['said why', '0123456789', 'never do this kind without asking', 'ask-only rule line']) expect(told.at(-1)).toContain(part)
  expect(logOf(dir).filter(e => e.event === 'why')).toEqual([{ event: 'why', id: '0123456789', why: 'never', by: '100', at: new Date(NOW).toISOString() }])
  expect(unreviewedMisses(dir).map(m => [m.decision.id, m.why])).toEqual([['0123456789', 'never']])
  expect(decisionMeasures(readLog(dir), NOW)).toMatchObject({ why: { once: 0, never: 1, other: 0 }, whyAsked: 1 })
  // "Not this time": no lesson, so the miss leaves the list a review reads, still counts as a miss, and the session is not woken for it.
  const once = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(once, DECISIONS_LOG), [asked, { ...closed, offered: ['once', 'other'] }].map(e => '\n' + JSON.stringify(e)).join(''))
  const quiet: string[] = []
  const spy2 = spyOn(targets, 'toThread').mockImplementation(async (_t: string, text: string) => { quiet.push(text); return { ok: true } as any })
  await decisionClick(click('decision:0123456789:why:once'), once, NOW)
  spy2.mockRestore()
  expect(quiet).toEqual([])
  expect(unreviewedMisses(once)).toEqual([])
  // A typed miss offers no row, so it is not in the count of cards that asked.
  appendFileSync(join(once, DECISIONS_LOG), '\n' + JSON.stringify({ ...asked, id: 'bbbbbbbbbb' }) + '\n' + JSON.stringify({ ...closed, id: 'bbbbbbbbbb', how: 'typed', evidence: { operatorMessageId: 'm', text: 'b', at: closed.at } }))
  expect(decisionMeasures(readLog(once), NOW)).toMatchObject({ why: { once: 1, never: 0, other: 0 }, whyAsked: 1, held: { ask: { held: 0, of: 2 } } })
  const { measuresFooter } = await import('../../app/commands/decisions.js')
  expect(measuresFooter(readLog(once), NOW)).toContain('All time, you said why on 1 of 1 missed card that asked: Not this time 1.')
})

// Ported from d8068698 (wren/decision-why): the operator learns a why was lost only from this warning, so it is pinned.
test('a why the session cannot be told is said in the thread', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(dir, DECISIONS_LOG), [asked, { ...closed, offered: ['once', 'other'] }].map(e => '\n' + JSON.stringify(e)).join(''))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  operatorConfig()
  const posted: string[] = []
  ;(gateway as any).isThreadId = () => true
  ;(gateway as any).send = async (c: string, t: string) => { posted.push(t); return { id: 'w', channelId: c } }
  spyOn(targets, 'toThread').mockImplementation(async () => ({ ok: false, failure: { kind: 'gone', reason: 'gone' } }))
  const click = { userId: '100', customId: `decision:${asked.id}:why:other`, messageContent: 'card', edited: async () => true, respond: async () => {}, clearButtons: async () => {} } as unknown as ButtonClick
  await decisionClick(click, dir, NOW)
  expect(posted).toEqual([`⚠️ sloth could not be told why decision ${asked.id} missed: gone. It is held and delivered when a session in this thread can take it.`])
})

// "Not this time" speaks of the operator's preference, not of the rule: an act outside its rule stays on the list a review reads,
// with its once, so the rule violation is still printed; an act inside its rule leaves.
test('a one-off takes an overridden act off the review list only when the act was inside its rule', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const overridden = (id: string, extra = {}) => [{ ...act(id, 1, { rule: 'refund under $50', ...extra }) }, close(id, 'override', { offered: ['once', 'never', 'other'] }), { event: 'why', id, why: 'once', by: '100', at: ago(0) }]
  writeFileSync(join(dir, DECISIONS_LOG), [...overridden('a000000001'), ...overridden('a000000002', { breach: 'the rule is for under $50' })].map(e => '\n' + JSON.stringify(e)).join(''))
  expect(unreviewedMisses(dir).map(m => [m.decision.id, m.why])).toEqual([['a000000002', 'once']])
  // The script a review reads says it was still outside its rule.
  const out = Bun.spawnSync([process.execPath, join(import.meta.dir, '../../scripts/decision-misses.ts'), dir]).stdout.toString()
  expect(out).toContain('outside it: the rule is for under $50')
  expect(out).toContain('the act was still outside its rule')
  expect(out).not.toContain('a000000001')
})

// A `never` on an act that cited no rule has no rule line to edit: the review proposes a new ask-only line for that kind of act.
test('the misses script asks for a new ask-only rule line on a never about an act that cited no rule, and for the rule it cites otherwise', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const never = (id: string) => ({ event: 'why', id, why: 'never', by: '100', at: ago(0) })
  const lines = [act('a000000001', 1, { breach: 'it cites none of the operator\'s rules' }), close('a000000001', 'override', { offered: ['once', 'never', 'other'] }), never('a000000001'), act('a000000002', 1, { rule: 'refund under $50' }), close('a000000002', 'override', { offered: ['once', 'never', 'other'] }), never('a000000002')]
  writeFileSync(join(dir, DECISIONS_LOG), lines.map(e => '\n' + JSON.stringify(e)).join(''))
  const out = Bun.spawnSync([process.execPath, join(import.meta.dir, '../../scripts/decision-misses.ts'), dir]).stdout.toString()
  expect(out).toContain('the act cited no rule: propose a new ask-only rule line for this kind of act')
  expect(out.match(/draft the ask-only rule line for the rule it cites/g)).toHaveLength(1)
})

// Guards: a miss closed before the row existed counted as a card that asked, so the footer read "1 of 42"; and a why
// value from a newer build gave NaN in the measures.
test('only a close whose line records the row offered counts as asking why, and a why this build does not know counts nowhere', () => {
  const old = { ...asked, id: 'cccccccccc' }
  const log = [asked, { ...closed, offered: ['once', 'other'] }, old, { ...closed, id: old.id },
    { event: 'why', id: asked.id, why: 'someday', by: '100', at: closed.at }] as unknown as Entry[]
  expect(whyRow(closedLine(log, old.id))).toEqual([])
  expect(whyRow({ ...closed, offered: ['once', 'someday'] } as unknown as Closed)).toEqual(['once'])
  expect(decisionMeasures(log, NOW)).toMatchObject({ why: { once: 0, never: 0, other: 0 }, whyAsked: 1 })
  expect(Object.values(decisionMeasures(log, NOW).why).every(Number.isFinite)).toBe(true)
  expect(decideWhyClick(`decision:${old.id}:why:other`, '100', ['100'], () => log)).toMatchObject({ kind: 'refuse', text: expect.stringContaining('no longer has a miss') })
  expect(decideWhyClick('decision:0123456789:why:someday', '100', ['100'], () => log)).toEqual({ kind: 'not-ours' })
})

// Guards: the footer counted a missed card as one that asked why, while the click refused it ("no longer has a miss") once the session voided
// the decision: a miss stays a miss after a void (answerOf), so its why stays givable, and the click and the count read the same close.
test('an answered ask that is then voided stays a miss: it still takes a why, and the footer counts the card as asked and as said', () => {
  const tap = { ...closed, offered: ['once', 'other'] } as Closed
  const voided = { event: 'closed', id: asked.id, how: 'voided', by: 'sloth', evidence: { text: 'moved on', at: '2026-12-13T00:05:00Z' }, at: '2026-12-13T00:05:00Z' } as Closed
  const log = [asked, tap, voided] as Entry[]
  expect(closedLine(log, asked.id)?.how).toBe('voided')
  expect(guessHeld(log, asked)).toBe(false)
  expect(decisionMeasures(log, NOW)).toMatchObject({ whyAsked: 1, why: { once: 0, never: 0, other: 0 } })
  const w = decideWhyClick(`decision:${asked.id}:why:once`, '100', ['100'], () => log)
  expect(w).toMatchObject({ kind: 'why', why: 'once' })
  const said = [...log, { event: 'why', id: asked.id, why: 'once', by: '100', at: '2026-12-13T00:06:00Z' }] as Entry[]
  expect(decisionMeasures(said, NOW)).toMatchObject({ whyAsked: 1, why: { once: 1, never: 0, other: 0 } })
  expect(decideWhyClick(`decision:${asked.id}:why:once`, '100', ['100'], () => said)).toMatchObject({ kind: 'refuse', text: expect.stringContaining('already said why') })
})

test('an ask, which already asked, offers no "Never this kind"; a later answer takes the row back, a void does not, and a why said before a change no longer counts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify(asked))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  operatorConfig()
  const seen: string[] = []
  const click = (customId: string, edited = true) => ({ userId: '100', customId, messageContent: 'card', edited: async () => edited,
    respond: async (t: string, b?: { id: string }[]) => { seen.push(`${t.split('\n').at(-1)}${b ? ` [${b.map(x => x.id.split(':').at(-1)).join(' ')}]` : ''}`) }, clearButtons: async (t: string) => { seen.push(t.split('\n').at(-1)!) } }) as unknown as ButtonClick
  const spy = spyOn(targets, 'toThread').mockImplementation(async () => ({ ok: true }) as any)
  await decisionClick(click('decision:0123456789:b', false), dir, NOW)
  expect(seen.at(-1)).toBe('Why, if it helps? [once other]')
  expect(decideWhyClick('decision:0123456789:why:never', '100', ['100'], () => readLog(dir))).toMatchObject({ kind: 'refuse' })
  // Said why, then the operator typed another option that also misses: the why was of the old choice, so it no longer counts.
  await decisionClick(click('decision:0123456789:why:other'), dir, NOW)
  appendFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify({ event: 'closed', id: asked.id, how: 'typed', choice: 'none', by: '100', evidence: { operatorMessageId: 'm2', text: 'neither', at: new Date(NOW + 60_000).toISOString() }, at: new Date(NOW + 60_000).toISOString() }))
  expect(unreviewedMisses(dir).map(m => m.why)).toEqual([undefined])
  // The session voids it after the tap: the operator's answer still counts as a miss, so a why tap on the old row, through the real route, is recorded.
  const voided = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(voided, DECISIONS_LOG), '\n' + JSON.stringify(asked))
  await decisionClick(click('decision:0123456789:b', false), voided, NOW)
  voidDecision('s1', { id: asked.id, reason: 'moved on' }, voided)
  await decisionClick(click('decision:0123456789:why:other'), voided, NOW)
  spy.mockRestore()
  expect(seen.at(-1)).toContain('Why: ')
  expect(logOf(voided).filter(e => e.event === 'why')).toMatchObject([{ id: asked.id, why: 'other' }])
})
// The void edits the card the operator is looking at: the why row it still owes stays on that card, so the why is givable by a tap on the buttons it shows.
test('a void after a missed tap keeps the card\'s why buttons and shows the void; once a why is said, a void takes the buttons off', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify(asked))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  operatorConfig()
  const edits: { text: string; clear?: boolean; buttons?: string[] }[] = []
  gateway.edit = (async (_c: string, _m: string, text: string, o?: { clearButtons?: boolean; buttons?: { id: string }[] }) => { edits.push({ text, clear: o?.clearButtons, buttons: o?.buttons?.map(b => b.id) }); return 'm' }) as typeof gateway.edit
  let row: string[] = []
  const shown: string[] = []
  const click = (customId: string) => ({ userId: '100', customId, messageContent: 'card', edited: async () => false,
    respond: async (_t: string, b?: { id: string }[]) => { if (b) row = b.map(x => x.id) }, clearButtons: async (t: string) => { row = []; shown.push(t) } }) as unknown as ButtonClick
  const spy = spyOn(targets, 'toThread').mockImplementation(async () => ({ ok: true }) as any)
  await decisionClick(click('decision:0123456789:b'), dir, NOW)
  expect(row).toEqual(['decision:0123456789:why:once', 'decision:0123456789:why:other'])
  voidDecision('s1', { id: asked.id, reason: 'moved on' }, dir)
  await new Promise(r => setTimeout(r, 0))
  // The edit shows the void and keeps the row: no buttons are cleared, so those on the card are the ones the tap put there.
  expect(edits).toHaveLength(1)
  expect(edits[0]!.text).toContain('🚫 Voided by sloth')
  expect(edits[0]!.text).toContain('Why, if it helps?')
  expect(edits[0]!.clear).toBeUndefined()
  // An edit that gives no buttons leaves them to the platform, and Slack's rewrites the blocks they are in: the void edit gives the row again.
  expect(edits[0]!.buttons).toEqual(row)
  // A tap on a button the card still shows records the why, and the footer counts it as asked and said.
  await decisionClick(click(row[1]!), dir, NOW)
  expect(logOf(dir).filter(e => e.event === 'why')).toMatchObject([{ id: asked.id, why: 'other' }])
  // The why is said of a miss that still counts; the card keeps its void line.
  expect(shown.at(-1)).toContain('🚫 Voided by sloth (the operator had chosen')
  expect(shown.at(-1)).toContain('Why: Other reason…')
  expect(shown.at(-1)).not.toContain('✅ You chose')
  const m = decisionMeasures(readLog(dir), NOW)
  expect([m.whyAsked, m.why.other]).toEqual([1, 1])
  // Another decision whose why was said before the void: the void takes the buttons off.
  const said = { ...asked, id: '1111111111', messageId: 'm2' }
  appendFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify(said))
  await decisionClick(click('decision:1111111111:b'), dir, NOW)
  await decisionClick(click('decision:1111111111:why:once'), dir, NOW)
  voidDecision('s1', { id: said.id, reason: 'moved on' }, dir)
  await new Promise(r => setTimeout(r, 0))
  expect(edits.at(-1)!.clear).toBe(true)
  // A void after a why keeps the why on the card, as a why after a void does (one owner of a card's last lines).
  expect(edits.at(-1)!.text).toContain('🚫 Voided by sloth (the operator had chosen')
  expect(edits.at(-1)!.text).toContain('Why: Not this time')
  spy.mockRestore()
})
test('a tap on the session\'s pick keeps no why row and records none; an Override records the row it offered', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const act = { event: 'acted', id: 'aaaaaaaaaa', session: 'sloth', thread: 't1', messageId: 'm9', did: 'refunded', at: '2026-12-13T00:00:00Z' }
  writeFileSync(join(dir, DECISIONS_LOG), [asked, act].map(e => '\n' + JSON.stringify(e)).join(''))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  operatorConfig()
  const seen: string[] = []
  const click = (customId: string) => ({ userId: '100', customId, messageContent: 'card', edited: async () => false,
    respond: async (t: string, b?: { id: string }[]) => { seen.push(`${t.split('\n').at(-1)}${b ? ` [${b.map(x => x.id.split(':').at(-1)).join(' ')}]` : ''}`) }, clearButtons: async (t: string) => { seen.push(t.split('\n').at(-1)!) } }) as unknown as ButtonClick
  const spy = spyOn(targets, 'toThread').mockImplementation(async () => ({ ok: true }) as any)
  await decisionClick(click('decision:0123456789:a'), dir, NOW)
  await decisionClick(click('decision:aaaaaaaaaa:override'), dir, NOW)
  spy.mockRestore()
  expect(seen[0]).toBe('✅ You chose decisions first (my pick)')
  expect(seen[1]).toBe('Why, if it helps? [once never other]')
  const lines = logOf(dir).filter(e => e.event === 'closed')
  expect(lines.find(l => l.id === asked.id)).not.toHaveProperty('offered')
  expect(lines.find(l => l.id === 'aaaaaaaaaa')).toMatchObject({ how: 'override', offered: ['once', 'never', 'other'] })
})

// One rule of a miss: the why row a close offers, the rates and what a review is offered all read guessHeld, an answer given before a void included.
test('a card offers a why exactly where the measures count a miss, and an answer the session later voided is still a miss', () => {
  const tap = (choice: 'a' | 'b') => ({ ...closed, choice }) as TapAnswer
  for (const choice of ['a', 'b'] as const) expect(whyOffer(asked, tap(choice)).length > 0).toBe(guessHeld([asked, tap(choice)], asked) === false)
  const voided = [asked, closed, { event: 'closed', id: asked.id, how: 'voided', by: 'sloth', evidence: { text: 'moved on', at: '2026-12-13T00:05:00Z' }, at: '2026-12-13T00:05:00Z' }] as Entry[]
  expect(guessHeld(voided, asked)).toBe(false)
  const m = decisionMeasures(voided, NOW)
  expect(m.held.ask).toEqual({ held: 0, of: 1 })
  expect(m.byHow).toEqual({ tap: { held: 0, of: 1 } })
  expect(m.voided).toBe(1)
})

// The void ends the card, not what the operator said of the miss: their why stays on the measures with the miss it explains.
test("a why the operator gave survives the session voiding the miss afterwards", () => {
  const why = { event: 'why', id: asked.id, why: 'other', by: '100', at: '2026-12-13T00:02:00Z' }
  const voided = { event: 'closed', id: asked.id, how: 'voided', by: 'sloth', evidence: { text: 'moved on', at: '2026-12-13T00:05:00Z' }, at: '2026-12-13T00:05:00Z' }
  const log = [asked, { ...closed, offered: ['once', 'other'] }, why, voided] as Entry[]
  expect(whyOf(log, asked.id)).toBe('other')
  expect(decisionMeasures(log, NOW).why.other).toBe(1)
})

// One definition of the close that counts for a why (whyCloseOf): the footer's "asked" and the why tap must agree on every log, an act's typed
// close and a void after the answer included.
test('the footer counts a card as asking why exactly when a why tap on it is taken, over every ordering of its closes', () => {
  const ask1 = { ...asked } as Entry, conf = { ...asked, kind: 'confirm' } as Entry
  const act1 = { event: 'acted', id: asked.id, session: 'sloth', thread: 't1', messageId: 'm1', did: 'did', at: '2026-12-13T00:00:00Z' } as Entry
  const at = (n: number) => `2026-12-13T00:0${n}:00Z`
  const closes = (n: number): Closed[] => [
    { ...closed, offered: ['once', 'never', 'other'], evidence: { ...closed.evidence, at: at(n) }, at: at(n) } as Closed,
    { ...closed, how: 'typed', choice: 'none', evidence: { operatorMessageId: 'm2', text: 'neither', at: at(n) }, at: at(n) } as unknown as Closed,
    { event: 'closed', id: asked.id, how: 'override', by: '100', evidence: { clickerId: '100', text: 'override', at: at(n) }, at: at(n), offered: ['once', 'never', 'other'] } as Closed,
    { event: 'closed', id: asked.id, how: 'withdrawn', by: 'hydra', evidence: { text: 'killed', at: at(n) }, at: at(n) } as unknown as Closed,
    { event: 'closed', id: asked.id, how: 'expired', by: 'hydra', evidence: { text: 'expired', at: at(n) }, at: at(n) } as unknown as Closed,
    { event: 'closed', id: asked.id, how: 'voided', by: 'sloth', evidence: { text: 'moved on', at: at(n) }, at: at(n) } as Closed,
  ]
  let logs = 0
  // The closes a decision can reach: an Override only an act's, a tap and a void only an ask's.
  const reach = (d: Entry) => d.event === 'acted' ? [1, 2, 3, 4] : [0, 1, 3, 4, 5]
  for (const d of [ask1, conf, act1]) for (const i of reach(d)) for (const j of reach(d)) for (const said of [false, true]) {
    const log = [d, closes(1)[i]!, closes(2)[j]!, ...(said ? [{ event: 'why', id: asked.id, why: 'once', by: '100', at: at(3) } as Entry] : [])] as Entry[]
    const m = decisionMeasures(log, NOW)
    const takes = (['once', 'never', 'other'] as const).some(w => decideWhyClick(`decision:${asked.id}:why:${w}`, '100', ['100'], () => log).kind === 'why')
    // A tap is taken exactly when the card asked and no why is said yet; the footer's asked counts the card either way, its said only a why that counts.
    expect(takes).toBe(m.whyAsked === 1 && whyOf(log, asked.id) === undefined)
    expect(m.why.once).toBe(whyOf(log, asked.id) === 'once' && m.whyAsked === 1 ? 1 : 0)
    logs++
  }
  expect(logs).toBe(2 * 5 * 5 * 2 + 4 * 4 * 2)
})
