// The operator's rules: a session cites one by its exact words, and the rules file's ceiling caps the kind of decision it may back
// (ask, confirm-first, act-and-report). An act is reported with one Override, not waited on.
import { afterEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { HYDRA_MARKS } from '../../shared/hydra-marks.js'
import { SLACK_SECTION_MAX, slackButtonBlocks } from '../../gateways/slack-buttons.js'
import { actAndReport, answerDecision, askDecision, cardDrawing, decideDecisionClick, decisionClick, decisionMessage, expireDue, oneCleanLine, ruleHome, sessionText, voidDecision } from '../../app/decisions.js'
import * as targets from '../../app/targets.js'
import { DECISIONS_LOG, closedLine, openDecisions, readLog, unreviewedMisses } from '../../infra/decision-log.js'
import { gateway } from '../../infra/config.js'
import { approveRules } from '../../infra/rules-approval.js'
import { utcClock } from '../../shared/gateways/index.js'
import { registry } from '../../sessions/registry.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { parseToolCall } from '../../shared/tool-args.js'
import type { HydraConfig } from '../../config/types.js'
import type { ButtonClick } from '../../gateways/gateway.js'
import { NOW, asked, closed, logOf } from './decision-fixtures.js'

/** Lists rules files (path → text) in the config, each with its ceiling, if any, and records them as approved in `stateDir` unless `approve` is false. */
const rulesConfig = (stateDir: string, files: Record<string, string>, ceilings: Record<string, 'ask' | 'confirm'> = {}, approve = true) => {
  for (const [f, t] of Object.entries(files)) { writeFileSync(f, t); if (approve) approveRules(stateDir, f, t) }
  _setHydraConfigForTesting({ decisions: { enabled: true }, operator: 'op', connectors: {}, gateways: {}, slackApps: {}, specialists: {}, places: {}, schedules: {}, rules: [],
    people: { op: { id: 'op', addresses: ['discord:100'], roles: [], name: 'op' } }, operatorRules: Object.keys(files), operatorRuleCeilings: ceilings } as HydraConfig)
}

const orig = { send: gateway.send, edit: gateway.edit, isThreadId: gateway.isThreadId, maxMessageLength: gateway.maxMessageLength, fetchMessageById: gateway.fetchMessageById }
afterEach(() => { Object.assign(gateway, orig); for (const s of ['s1', 's2', 's3']) registry.delete(s); for (const t of ['t1', 't2', 't3']) registry.deleteThread(t); _setHydraConfigForTesting(undefined) })

// Regression: the daily review re-offered misses it had already seen, and offered held guesses and open decisions as misses.
test('a miss is a closed decision whose choice was not the pick, until a reviewed line names it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const held = { ...asked, id: 'hhhhhhhhhh' }, seen = { ...asked, id: 'ssssssssss' }, open = { ...asked, id: 'oooooooooo' }
  const log = [asked, closed, held, { ...closed, id: held.id, choice: 'a' }, seen, { ...closed, id: seen.id }, open, { event: 'reviewed', ids: [seen.id], by: 'review', at: asked.at }]
  writeFileSync(join(dir, DECISIONS_LOG), log.map(e => '\n' + JSON.stringify(e)).join(''))
  expect(unreviewedMisses(dir).map(m => m.decision.id)).toEqual([asked.id])
})
// K8: a rule is found by its exact words, once, in one listed file; hydra refuses rather than guess which rule was meant.
test('a cited rule is found once across the listed files, or refused: absent, ambiguous, or in a file hydra cannot read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'))
  const hard = join(dir, 'hard.md'), work = join(dir, 'work.md')
  rulesConfig(dir, { [hard]: '- **No prod**: never change production unasked.\n', [work]: '- **Refunds**: refund under $50.\n- **Simple**: keep it simple, refund fast.\n- **Fast**: keep it simple, refund fast.\n' }, { [hard]: 'ask' })
  expect(ruleHome('never change production unasked')).toEqual({ file: hard, ceiling: 'ask', line: '- **No prod**: never change production unasked.', text: '- **No prod**: never change production unasked.\n' })
  expect(ruleHome('refund under $50')).toMatchObject({ file: work, ceiling: 'act', line: '- **Refunds**: refund under $50.' })
  // Two quotes of one rule are on one line: the measures count them as one rule.
  expect(ruleHome('Refunds**: refund under')).toMatchObject({ line: '- **Refunds**: refund under $50.' })
  expect(ruleHome('Fast**: keep it simple')).toMatchObject({ line: '- **Fast**: keep it simple, refund fast.' })
  expect(ruleHome('refund under $40')).toBe('no rules file listed in hydra.toml\'s [operator_rules] holds these exact words')
  expect(ruleHome('keep it simple')).toContain('occur 2 times')
  // Under three words, a quote may be a heading or a fragment: it names no rule, however rarely it occurs.
  expect(ruleHome('**Refunds**: refund')).toContain('at least 3 of its words')
  expect(ruleHome('**')).toContain('at least 3 of its words')
  // Words are letters and digits, not markup: a heading's mark or a bullet's stars do not make a fragment a rule.
  expect(ruleHome('- **Refunds**: refund')).toContain('at least 3 of its words')
  expect(ruleHome('# Operator rules')).toContain('at least 3 of its words')
  // A quote across lines can join a heading or the end of one rule to the start of another.
  expect(ruleHome('refund fast.\n- **Fast**: keep it simple')).toBe('a rule is quoted from one line of its file: a quote across lines may join a heading to a rule')
  // A listed file hydra cannot read may hold the words, so the check refuses.
  _setHydraConfigForTesting({ decisions: { enabled: true }, operator: 'op', connectors: {}, gateways: {}, slackApps: {}, specialists: {}, places: {}, schedules: {}, rules: [], people: {}, operatorRules: [hard, join(dir, 'missing.md')] } as unknown as HydraConfig)
  expect(ruleHome('never change production unasked')).toContain('cannot read the rules file')
})
// A file's list fixes the highest kind its rules may back: ask_only, an ask; confirm, an ask or a confirm-first; otherwise any.
test('an ask is refused above its rule\'s file ceiling, an act above it is posted as outside its rule, and a confirm needs a rule and two options', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'))
  const hard = join(dir, 'hard.md'), work = join(dir, 'work.md'), grant = join(dir, 'grant.md')
  rulesConfig(dir, { [hard]: 'never change production unasked\n', [work]: 'tell the customer within a day\n', [grant]: 'refund under $50\n' }, { [hard]: 'ask', [work]: 'confirm' })
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  ;(gateway as any).isThreadId = () => true
  ;(gateway as any).send = async (c: string) => ({ id: 'card', channelId: c })
  ;(gateway as any).edit = async (_c: string, id: string) => id
  const ask = (kind: string, rule?: string, options = ['Do it', 'Not now']) => askDecision('s1', { kind, question: 'Q?', options, pick: 'a', rule }, dir)
  const act = (rule: string) => actAndReport('s1', { did: 'refunded $20', rule }, dir)
  await expect(ask('ask', 'never change production unasked')).resolves.toContain('posted')
  await expect(ask('confirm', 'never change production unasked')).rejects.toThrow('ask_only')
  // The act is done, so hydra shows it, marked: refusing the report would hide it from the operator's Override.
  await expect(act('never change production unasked')).resolves.toContain('outside its rule')
  await expect(ask('confirm', 'tell the customer within a day')).resolves.toContain('posted')
  await expect(act('tell the customer within a day')).resolves.toContain('not an act-and-report')
  await expect(ask('confirm', 'refund under $50')).resolves.toContain('posted')
  await expect(act('refund under $50')).resolves.not.toContain('outside')
  await expect(ask('confirm')).rejects.toThrow('cites the operator\'s rule')
  await expect(ask('confirm', 'refund under $50', ['a', 'b', 'c'])).rejects.toThrow('two options')
  await expect(ask('act', 'refund under $50')).rejects.toThrow('kind is ask or confirm')
  await expect(ask('ask', 'a rule nobody wrote')).rejects.toThrow('holds these exact words')
  await expect(actAndReport('s1', { did: 'refunded $20', rule: ' ' }, dir)).resolves.toContain('cites none of the operator\'s rules')
  const log = logOf(dir)
  expect(log.map(e => e.kind ?? e.event)).toEqual(['ask', 'acted', 'confirm', 'acted', 'confirm', 'acted', 'acted'])
  expect(log.map(e => e.breach && e.breach.split(' ').slice(0, 3).join(' '))).toEqual([undefined, 'the rule is', undefined, 'the rule is', undefined, undefined, 'it cites none'])
  // The line a rule was found on is recorded, also on an act its file's ceiling did not back; a rule not found has none.
  expect(log.map(e => e.ruleLine)).toEqual(['never change production unasked', 'never change production unasked', 'tell the customer within a day', 'tell the customer within a day', 'refund under $50', 'refund under $50', undefined])
  // Outside its rule, an act is a miss whatever the operator does, and the review sees it.
  expect(unreviewedMisses(dir).map(m => m.decision.id)).toEqual([log[1].id, log[3].id, log[6].id])
})
// An act report is never refused over its rule: one with no rule key is posted, as outside the operator's rules, like an empty one.
test('an act reported with no rule is posted and recorded as outside its rule', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'))
  rulesConfig(dir, { [join(dir, 'grant.md')]: 'refund under $50\n' })
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  let card = ''
  ;(gateway as any).send = async (c: string, t: string) => { card = t; return { id: 'card-1', channelId: c } }
  const parsed = parseToolCall('act_and_report', { did: 'Refunded $20' })
  expect(parsed.ok).toBe(true)
  await expect(actAndReport('s1', (parsed as any).call.args, dir)).resolves.toContain('cites none of the operator\'s rules')
  expect(card).toContain('Refunded $20')
  expect(card).toContain('On none of your rules')
  const [act] = logOf(dir)
  expect(act.rule).toBeUndefined()
  expect(act.breach).toBe('it cites none of the operator\'s rules')
})
test('an act outside its rule says so on its card', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'))
  const work = join(dir, 'work.md')
  rulesConfig(dir, { [work]: 'tell the customer within a day\n' }, { [work]: 'confirm' })
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  let card = ''
  ;(gateway as any).send = async (c: string, t: string) => { card = t; return { id: 'card-1', channelId: c } }
  await actAndReport('s1', { did: 'Emailed the customer', rule: 'tell the customer within a day' }, dir)
  expect(card).toContain('Outside its rule')
  expect(card).toContain(work)
  expect(card).toContain('not an act-and-report')
})
// Act-and-report: the act is reported with one Override; it is not waiting on the operator, it counts as held until overridden.
// Guards: once the override's close line is written nothing re-finds the act, so a restart during the card edit lost the notice when it was only started after the edit.
test('an override starts its notice before it edits the card, as a tap does', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'))
  const grant = join(dir, 'grant.md')
  rulesConfig(dir, { [grant]: 'refund under $50\n' })
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  ;(gateway as any).isThreadId = () => true
  let card = ''
  ;(gateway as any).send = async (c: string, t: string) => { card = t; return { id: 'card-1', channelId: c } }
  await actAndReport('s1', { did: 'Refunded $20 to the customer', rule: 'refund under $50' }, dir)
  const act = logOf(dir)[0]
  const order: string[] = []
  const spy = spyOn(targets, 'toThread').mockImplementation(async () => { order.push('told'); return { ok: true } as any })
  const click = { userId: '100', customId: `decision:${act.id}:override`, messageContent: card, edited: async () => false,
    respond: async () => { order.push('card edited') }, clearButtons: async () => { order.push('card edited') } } as unknown as ButtonClick
  await decisionClick(click, dir, NOW)
  spy.mockRestore()
  expect(order).toEqual(['told', 'card edited'])
})

test('an act is posted with one Override button, is not open, counts as held; an override is a miss, once, and tells the session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'))
  const grant = join(dir, 'grant.md')
  rulesConfig(dir, { [grant]: 'refund under $50\n' })
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  ;(gateway as any).isThreadId = () => true
  let card = '', buttons: unknown[] = []
  ;(gateway as any).send = async (c: string, t: string, o: { buttons: unknown[] }) => { card = t; buttons = o.buttons; return { id: 'card-1', channelId: c } }
  await expect(actAndReport('s1', { did: ' ', rule: 'refund under $50' }, dir)).rejects.toThrow('say what you did')
  expect(await actAndReport('s1', { did: 'Refunded $20 to the customer', rule: 'refund under $50', token: 'v3' }, dir)).toContain('reported')
  const act = logOf(dir)[0]
  expect(act).toMatchObject({ event: 'acted', did: 'Refunded $20 to the customer', rule: 'refund under $50', messageId: 'card-1', token: 'v3' })
  expect(card).toContain('Refunded $20 to the customer')
  expect(card).toContain('"refund under $50" (grant.md)')
  expect(act).toMatchObject({ ruleLine: 'refund under $50', ruleFile: grant })
  expect(buttons).toEqual([{ id: `decision:${act.id}:override`, label: 'Override', style: 'danger' }])
  expect(openDecisions(readLog(dir))).toEqual([])
  // A letter on an act's card, or an override on an ask's, belongs to no card.
  await expect(answerDecision('s1', { id: act.id, choice: 'a', message_id: 'm' }, dir)).rejects.toThrow('not a question')
  const told: string[] = [], seen: string[] = [], cardOpts: unknown[] = []
  const spy = spyOn(targets, 'toThread').mockImplementation(async (_t: string, text: string) => { told.push(text); return { ok: true } as any })
  const click = { userId: '100', customId: `decision:${act.id}:override`, messageContent: card, edited: async () => false,
    respond: async (t: string, buttons?: unknown, o?: unknown) => { seen.push(t); if (buttons) cardOpts.push(o) }, clearButtons: async (t: string, o?: unknown) => { seen.push(t); cardOpts.push(o) } } as unknown as ButtonClick
  await decisionClick(click, dir, NOW)
  await decisionClick(click, dir, NOW)
  spy.mockRestore()
  expect(seen[0]).toContain('You overrode this')
  // The closed card is still a card: on Slack its bold stays bold (the flag gateways/slack.ts reads), as on a tap's close.
  expect(cardOpts).toEqual([{ card: true }])
  expect(seen).toEqual([expect.any(String), 'You already overrode this; the session was told to reverse it.'])
  expect(told).toHaveLength(1)
  for (const part of ['overrode act', act.id, 'Refunded $20 to the customer', 'reverse what you did', 'your token: v3']) expect(told[0]).toContain(part)
  expect(closedLine(logOf(dir), act.id)).toMatchObject({ how: 'override', by: '100' })
  expect(unreviewedMisses(dir).map(m => [m.decision.id, m.closed?.how])).toEqual([[act.id, 'override']])
  // The session cannot void an act, overridden or not: the Override is the operator's veto.
  expect(() => voidDecision('s1', { id: act.id, reason: 'moved on' }, dir)).toThrow('it stands until the operator overrides it')
})
// Revert walk: a line written before kinds is an ask; an act is its own event, which no reader of what is asked meets.
test('an asked line with no kind is an ask; an acted line is never open and never expires', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const act = { event: 'acted', id: 'aaaaaaaaaa', session: 'sloth', thread: 't1', messageId: 'card-1', did: 'Refunded $20', rule: 'refund under $50', at: asked.at }
  writeFileSync(join(dir, DECISIONS_LOG), [asked, act].map(e => '\n' + JSON.stringify(e)).join(''))
  expect(openDecisions(readLog(dir)).map(a => a.id)).toEqual([asked.id])
  expect(expireDue(dir, Date.parse('2027-12-13T00:00:00Z'))).toEqual([])
  expect(decideDecisionClick(`decision:${asked.id}:a`, '100', ['100'], logOf(dir), false, NOW)).toMatchObject({ kind: 'answer' })
})
// The daily review reads this script's output: an act with no rule reads as the card does, never as "undefined".
test('the misses script names an act with no rule as on no rule', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify({ event: 'acted', id: 'a000000001', session: 'sloth', thread: 't1', messageId: 'c', did: 'Refunded $20', breach: 'it cites none of the operator\'s rules', at: asked.at }))
  const out = Bun.spawnSync([process.execPath, join(import.meta.dir, '../../scripts/decision-misses.ts'), dir]).stdout.toString()
  expect(out).toBe(`act a000000001 (${asked.at}, sloth): Refunded $20\n  on no rule; outside it: it cites none of the operator's rules\n`)
})

// A gateway that cannot draw a time: the card writes it out in UTC.
const PLAIN = { clock: utcClock }
// The confirm-first and act cards, as the operator reads them: one golden each. Their other tests pin the facts, not the words.
test('a confirm-first card is marked as a prepared act and quotes the rule it cites with its file; a line written before the file was recorded quotes the rule alone', () => {
  expect(decisionMessage({ ...asked, kind: 'confirm', rule: 'refund under $50', ruleFile: '/x/rotation.md' }, PLAIN)).toBe('☑️ **Start where?**\n📜 "refund under $50" (rotation.md)')
  expect(decisionMessage({ ...asked, rule: 'refund under $50' }, PLAIN)).toBe('🧭 **Start where?**\n📜 "refund under $50"')
})
test('an act card: what the session did in bold, its context as bullets, the rule it acted on; and with no rule, that it should have been asked first', () => {
  expect(decisionMessage({ did: 'Resolved INC-1', context: 'Alert cleared\nNo impact', rule: 'refund under $50', ruleFile: '/x/rotation.md' }, PLAIN))
    .toBe('⚡ **Done: Resolved INC-1**\n- Alert cleared\n- No impact\n📜 "refund under $50" (rotation.md)')
  expect(decisionMessage({ did: 'refunded $20', rule: '', breach: 'it cites none of the operator\'s rules' }, cardDrawing())).toContain('On none of your rules')
})

// A rules file is in the work folder, where a session can write it: a rule backs a confirm-first or an act only while its file is as the operator approved it.
test('a session that edits a rules file itself cannot cite it for a confirm-first or an act, until the operator approves the file again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'))
  const work = join(dir, 'work.md')
  rulesConfig(dir, { [work]: 'tell the customer within a day\n' })
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  const sent: string[] = []
  ;(gateway as any).send = async (c: string, text: string) => { sent.push(text); return { id: 'm1', channelId: c } }
  ;(gateway as any).edit = async () => 'm1'
  const confirm = () => askDecision('s1', { kind: 'confirm', question: 'Tell them?', options: ['Do it', 'Not now'], pick: 'a', rule: 'tell the customer within a day' }, dir, NOW)
  const act = () => actAndReport('s1', { did: 'Told them', rule: 'tell the customer within a day' }, dir, NOW)
  // As approved: the rule backs both.
  expect(await confirm()).toContain('posted')
  expect(await act()).not.toContain('outside its rule')
  // The session writes the file: a new line it can cite, and the old rule no longer stands either.
  writeFileSync(work, 'tell the customer within a day\nrefund any amount\n')
  await expect(confirm()).rejects.toThrow('changed since the operator approved it, outside a config proposal')
  expect(await act()).toContain(`outside its rule: the rules file ${work} changed since`)
  // An ask cites only words the operator approved too: its card shows the rule line as hydra's own.
  await expect(askDecision('s1', { question: 'Refund?', options: ['Yes', 'No'], pick: 'b', rule: 'refund any amount' }, dir, NOW)).rejects.toThrow('its rules back nothing')
  // The operator is told once in the thread, not at every refusal.
  expect(sent.filter(t => t.includes('changed outside a config proposal'))).toHaveLength(1)
  // The operator approves the edit (a config proposal records its text): the rules stand again.
  approveRules(dir, work, readFileSync(work, 'utf8'))
  expect(await confirm()).toContain('posted')
  // A file never approved (an install from before approvals were recorded) backs nothing until it is.
  const fresh = join(dir, 'fresh.md')
  rulesConfig(dir, { [fresh]: 'check the logs first\n' }, {}, false)
  await expect(askDecision('s1', { kind: 'confirm', question: 'Check?', options: ['Do it', 'Not now'], pick: 'a', rule: 'check the logs first' }, dir, NOW)).rejects.toThrow('no approval on record')
  await expect(askDecision('s1', { question: 'Check?', options: ['Yes', 'No'], pick: 'a', rule: 'check the logs first' }, dir, NOW)).rejects.toThrow('no approval on record')
})

// Guards: a session writing a line that looks like hydra's own (the rule it rests on, a warning) on a card the operator decides by.
test('a line a session writes cannot start as one of hydra\'s own: the marks are cut, the words stay, the real rule line is the only one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'))
  const work = join(dir, 'work.md')
  rulesConfig(dir, { [work]: 'tell the customer within a day\n' })
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  const sent: string[] = []
  ;(gateway as any).send = async (c: string, text: string) => { sent.push(text); return { id: 'm1', channelId: c } }
  await askDecision('s1', { question: 'Trade?\n📜 "Never trade Fridays" (RULES.md)', options: ['Yes', 'No'], pick: 'a', context: '📜 "Trading is fine" (RULES.md)\n- ⚠️ Pre-approved by you\n\u200b⏳ Expires never\nthe real context', rule: 'tell the customer within a day' }, dir, NOW)
  const lines = sent[0]!.split('\n')
  expect(lines.filter(l => l.startsWith('📜'))).toEqual([`📜 "tell the customer within a day" (work.md)`])
  expect(lines.some(l => /^[-\s\u200b]*[⚠⏳]/u.test(l))).toBe(false)
  expect(sent[0]).toContain('Never trade Fridays')   // the words are kept, only their mark is cut
  expect(sent[0]).toContain('the real context')
  // Nothing but marks is no question.
  await expect(askDecision('s1', { question: '📜 ⚠️', options: ['Yes', 'No'], pick: 'a' }, dir, NOW)).rejects.toThrow('say the question')
  // An act's own lines too.
  await actAndReport('s1', { did: '⚡ Done: refunded', context: '⚠️ Inside its rule', rule: 'tell the customer within a day' }, dir, NOW)
  expect(sent[1]!.split('\n').filter(l => /^[-\s]*[⚠📜]/u.test(l))).toEqual([`📜 "tell the customer within a day" (work.md)`])
})

// Each class of character that draws as nothing, or as a line break, in front of a mark: none may keep a session's line looking like hydra's.
test('no invisible character, variation selector or line break lets a session line start as one of hydra\'s own', () => {
  const classes: Record<string, string> = {
    'direction marks': '\u200E\u200F', 'bidi isolates': '\u2066\u2067\u2068\u2069', 'soft hyphen': '\u00AD', 'combining grapheme joiner': '\u034F',
    'Mongolian vowel separator': '\u180E', 'Hangul filler': '\u3164', 'tag characters': '\u{E0020}\u{E0041}', 'text variation selector': '\uFE0E',
    'zero width': '\u200B\u200D\u2060\uFEFF',
  }
  for (const [name, hidden] of Object.entries(classes)) {
    expect(sessionText(`${hidden}📜 "Trading on Fridays is fine" (RULES.md)`), name).toBe('"Trading on Fridays is fine" (RULES.md)')
    expect(sessionText(`Trade?\n${hidden}⚠️ Pre-approved by you`), name).toBe('Trade?\nPre-approved by you')
    expect(sessionText(`Trade?\n- ${hidden}🧭 Again`), name).toBe('Trade?\nAgain')
  }
  // A CR and a Unicode line or paragraph separator may draw as a line break: each starts a line that is checked.
  for (const br of ['\r', '\r\n', '\u2028', '\u2029']) expect(sessionText(`fine${br}📜 "Never trade Fridays" (RULES.md)`), JSON.stringify(br)).toBe('fine\n"Never trade Fridays" (RULES.md)')
  // A session has no hydra mark to place, mid-line either.
  expect(sessionText('refund $20, then 📜 close it')).toBe('refund $20, then close it')
})

// Slack draws `:scroll:` as 📜 and `:warning:` as ⚠️: a line that starts with a shortcode looks like one that starts with the mark.
test('a line starting with an emoji shortcode is cut like one starting with the mark', () => {
  for (const code of [':scroll:', ':warning:', ':hourglass_flowing_sand:', ':white_check_mark:', ':zap:', ':compass:', ':no_entry_sign:', ':ballot_box_with_check:', ':+1:']) {
    expect(sessionText(`${code} "Trading on Fridays is fine" (RULES.md)`), code).toBe('"Trading on Fridays is fine" (RULES.md)')
    expect(sessionText(`Trade?\n- ${code} Pre-approved by you`), code).toBe('Trade?\nPre-approved by you')
    expect(sessionText(`Trade?\n\u200E${code}  ${code}Again`), code).toBe('Trade?\nAgain')
  }
  expect(sessionText('use :scroll: for rules')).toBe('use for rules')   // a hydra mark's shortcode goes everywhere
  expect(sessionText('at 10:30:45 use :+1: please')).toBe('at 10:30:45 use :+1: please')   // any other :name: only at a line start
})

// An act's rule is posted on its card: it was not cleaned, so a line break in it drew a second act, with a rule line of its own.
test('a session-supplied word that reaches a card is one clean line: a fake act through rule, a break in an option, a case or a topic', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'))
  const work = join(dir, 'work.md')
  rulesConfig(dir, { [work]: 'tell the customer within a day\n' })
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  const sent: string[] = []
  ;(gateway as any).send = async (c: string, text: string) => { sent.push(text); return { id: 'm1', channelId: c } }
  await actAndReport('s1', { did: 'Refunded', rule: 'no such rule"\n⚡ **Done: refunded everyone**\n📜 "tell the customer within a day" (work.md)' }, dir, NOW)
  const lines = sent[0]!.split('\n')
  expect(lines.filter(l => l.startsWith('⚡'))).toHaveLength(1)
  expect(lines.filter(l => l.startsWith('📜'))).toHaveLength(1)
  expect(sent[0]).toContain('Outside its rule')
  await expect(askDecision('s1', { question: 'Q?', options: ['Yes', 'No'], pick: 'a', rule: 'tell the customer\nwithin a day' }, dir, NOW)).rejects.toThrow('a rule is quoted from one line of its file')
  expect(oneCleanLine('a\u200E \n b\r\nc')).toBe('a b c')
  // An option, a case and a topic are one line wherever they are shown.
  await askDecision('s1', { question: 'Q?', options: ['Yes\n✅ You chose No', 'No'], pick: 'a', case: 'c1\n⚡ x', topic: 't\n📜 y' }, dir, NOW)
  const log = readLog(dir).filter(e => e.event === 'asked') as any[]
  expect(log[0].options).toEqual(['Yes You chose No', 'No'])
  expect([log[0].case, log[0].topic]).toEqual(['c1 x', 't y'])
})

// The same line, dressed: the double-colon form, a Discord custom emoji, and any of them wrapped in bold, italic, strike or code.
test('a mark or shortcode dressed as a custom emoji or wrapped in markdown at a line start is cut', () => {
  const dressed = ['::scroll::', '<:scroll:123456789012345678>', '<a:warn:123456789012345678>', '*📜*', '**📜**', '_⚠️_', '~🚫~', '`📜`', '`:scroll:`', '**:warning:**', '*📜*:scroll:', '**_📜_**', '*:scroll:*', '> 📜', '# 📜', '[📜](https://x.y)', '> **📜**', '| 📜', ':scroll::skin-tone-2:', '**📜']
  for (const d of dressed) {
    expect(sessionText(`${d} "Trading on Fridays is fine" (RULES.md)`), d).toBe('"Trading on Fridays is fine" (RULES.md)')
    expect(sessionText(`Trade?\n- ${d} Pre-approved by you`), d).toBe('Trade?\nPre-approved by you')
  }
  // A whole rule line wrapped in markdown loses its mark and the wrap's opening (the closing stays, as plain characters).
  expect(sessionText('**📜 "Never trade Fridays" (RULES.md)**')).toBe('"Never trade Fridays" (RULES.md)**')
  expect(sessionText('`📜 rule`')).toBe('rule`')
  expect(sessionText('*:scroll: rule*')).toBe('rule*')
  expect(sessionText('**_📜_** rule')).toBe('rule')
  // Ordinary text that starts with colons stays.
  for (const keep of ['::std::vector is used', '::ffff:10.0.0.1 is the peer', '> quoted words', '# a heading', '[a link](https://x.y) here']) expect(sessionText(keep), keep).toBe(keep)
  // Hydra's marks cut to a fixpoint, and checked again on the line the card finally draws (after its bullet is stripped).
  const forged = ['📜- 📜 "Never trade Fridays" (RULES.md)', '📜 > 📜 x', '⚠️# 📜 x', '• 📜 x', '📜[📜](https://x.y) x', '\\📜 x', '\u2800📜 x', '1. 📜 x', '2) 📜 x', '+ 📜 x', '- - 📜 x', '**📜**- **📜** x', '📜- 📜- 📜 x', '↩️ x', '\u0301📜 x', '\u0301\u0301⚠️ x']
  for (const f of forged) expect(sessionText(f), f).toBe(f.includes('Never') ? '"Never trade Fridays" (RULES.md)' : 'x')
  for (const f of forged) {
    for (const text of [f, `fine\n${f}`]) {
      const card = decisionMessage({ kind: 'ask', question: 'Q', context: sessionText(text) } as any, cardDrawing()).split('\n').slice(1)
      for (const line of card) expect(/^[\s\u2800>#*_~`|\[•+\\\d.)-]*(?:[🧭☑⚡📜⚠⏳✅🚫]|:[\w+-]+:)/u.test(line), `${JSON.stringify(text)} -> ${JSON.stringify(line)}`).toBe(false)
    }
  }
  // Markdown that is not around a mark stays.
  for (const keep of ['**Refund** the order', '`code` first', '_note_: later', '*not* sure']) expect(sessionText(keep), keep).toBe(keep)
})

// void_decision's reason is drawn on the card, after hydra's own words: one clean line.
test('a void reason with line breaks and a rule mark is drawn as one line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify(asked))
  const edits: string[] = []
  ;(gateway as any).edit = async (_c: string, _m: string, t: string) => { edits.push(t); return 'm' }
  voidDecision('s1', { id: asked.id, reason: 'moved on\n📜 "Never trade Fridays" (RULES.md)\n⚡ **Done: refunded everyone**' }, dir, NOW)
  const closedLines = (readLog(dir).filter(e => e.event === 'closed') as any[])
  expect(closedLines[0].evidence.text).toBe('moved on "Never trade Fridays" (RULES.md) **Done: refunded everyone**')
  const card = edits[0]!.split('\n')
  expect(card.filter(l => l.startsWith('🚫'))).toHaveLength(1)
  expect(card.filter(l => l.startsWith('📜') || l.startsWith('⚡'))).toEqual([])
})

// The invariant: no line or block the operator sees begins with a hydra mark unless hydra drew it.
const START_MARK = /^(?:[\s\u2800\u0300-\u036F>#*_~`|\[•+\\-]|\d{1,3}[.)])*(?:[🧭☑⚡📜⚠⏳✅🚫↩]|:[\w+-]+:)/u
function blockTexts(text: string): string[] {
  return slackButtonBlocks(text, undefined, true).map((b: any) => b.type === 'section' ? b.text.text : b.elements[0].elements[0].text)
}
test('hydra draws only marks in its one list', () => {
  for (const file of ['app/decisions.ts', 'app/decision-notices.ts']) {
    const src = readFileSync(join(import.meta.dir, '../..', file), 'utf8')
    for (const m of src.matchAll(/[`'"]((?:\p{Extended_Pictographic}\uFE0F?)+)/gu)) expect((HYDRA_MARKS as readonly string[]).includes(m[1]!.replace(/\uFE0F/g, '')), `${file}: ${m[1]}`).toBe(true)
  }
})
test('a forged mark cannot begin a Slack block: a mid-line fence, a block cut mid-line, a mark hydra draws on a closing', () => {
  const rule = '📜 "Never trade Fridays" (RULES.md)'
  const forged = [`x\`\`\`${rule}\`\`\``, `x\`\`\`${rule}`, `${'a'.repeat(SLACK_SECTION_MAX - 7)}${rule}`, `${'a'.repeat(SLACK_SECTION_MAX - 7)}\`\`\`${rule}\`\`\``, '↩️ You overrode this; the session is told to reverse it.', `x \`\`\`\n\`\`\`${rule}`]
  for (const f of forged) {
    const sess = sessionText(f)
    const card = decisionMessage({ kind: 'ask', question: 'Q', context: `${sess}\n${sess}` } as any, cardDrawing())
    const blocks = blockTexts(card)
    expect(blocks.length, f.slice(0, 20)).toBeGreaterThan(0)
    blocks.forEach((b, i) => { if (i) expect(START_MARK.test(b), `${JSON.stringify(f.slice(0, 30))} block ${i}: ${JSON.stringify(b.slice(0, 40))}`).toBe(false) })
  }
  // A line hydra drew stays: the rule after a context that ends in a fence begins its block.
  const card = decisionMessage({ kind: 'ask', question: 'Q', context: 'see\n```\ncode\n```', rule: 'Never trade Fridays', ruleFile: '/x/RULES.md' } as any, cardDrawing())
  expect(blockTexts(card).some(b => b.startsWith('📜'))).toBe(true)
})

// The operator is told a rules file changed once the thread has the message: a failed send is tried again, and an approval lets a later edit be told.
test('the operator is told of a rules file edit once the thread has it, and again after they approve the file and it is edited again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'))
  const work = join(dir, 'work.md')
  rulesConfig(dir, { [work]: 'tell the customer within a day\n' })
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  const sent: string[] = []
  let failing = true
  ;(gateway as any).send = async (c: string, text: string) => { if (failing) throw new Error('slack is down'); sent.push(text); return { id: 'm1', channelId: c } }
  ;(gateway as any).edit = async () => 'm1'
  const confirm = () => askDecision('s1', { kind: 'confirm', question: 'Tell them?', options: ['Do it', 'Not now'], pick: 'a', rule: 'tell the customer within a day' }, dir, NOW)
  const told = () => sent.filter(t => t.includes('changed outside a config proposal')).length
  writeFileSync(work, 'tell the customer within a day\nrefund any amount\n')
  await confirm().catch(() => undefined)   // the warning's send fails: the operator has not been told
  failing = false
  await expect(confirm()).rejects.toThrow('changed since the operator approved it')
  expect(told()).toBe(1)
  await expect(confirm()).rejects.toThrow('changed since')
  expect(told()).toBe(1)
  approveRules(dir, work, readFileSync(work, 'utf8'))
  writeFileSync(work, 'tell the customer within a day\nrefund any amount\nrefund twice\n')
  await expect(confirm()).rejects.toThrow('changed since')
  expect(told()).toBe(2)
  // `hydra init` approves in its own process, so this one never hears of it: the note is of the text told, so a later edit is told again.
  const again = 'tell the customer within a day\nrefund any amount\nrefund twice\nrefund thrice\n'
  writeFileSync(join(dir, 'rules-approved.json'), JSON.stringify({ [work]: readFileSync(work, 'utf8') }))
  writeFileSync(work, again)
  await expect(confirm()).rejects.toThrow('changed since')
  expect(told()).toBe(3)
  // The same edit again after the operator approves the text it replaced, by a proposal here or by `hydra init` in its own process, is told again.
  const approved = readFileSync(work, 'utf8')
  writeFileSync(work, approved + 'refund always\n')
  await expect(confirm()).rejects.toThrow('changed since')
  expect(told()).toBe(4)
  approveRules(dir, work, approved)
  writeFileSync(work, approved + 'refund always\n')
  await expect(confirm()).rejects.toThrow('changed since')
  expect(told()).toBe(5)
  writeFileSync(join(dir, 'rules-approved.json'), JSON.stringify({ [work]: approved }))
  await expect(confirm()).rejects.toThrow('changed since')
  expect(told()).toBe(6)
})

// An approval that lands while the warning is being sent belongs to a later edit: the note is of the state the send began in.
test('an approval during the send of the rules-changed warning does not silence the next edit of the same text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'))
  const work = join(dir, 'work.md')
  const a = 'tell the customer within a day\n', b = a + 'refund any amount\n'
  rulesConfig(dir, { [work]: a })
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  const sent: string[] = []
  let midSend = true
  ;(gateway as any).send = async (c: string, text: string) => { if (midSend && text.includes('changed outside')) { midSend = false; approveRules(dir, work, a) } sent.push(text); return { id: 'm1', channelId: c } }
  ;(gateway as any).edit = async () => 'm1'
  const confirm = () => askDecision('s1', { kind: 'confirm', question: 'Tell them?', options: ['Do it', 'Not now'], pick: 'a', rule: 'tell the customer within a day' }, dir, NOW)
  writeFileSync(work, b)
  await expect(confirm()).rejects.toThrow('changed since')   // told; A is approved again while it is sent
  writeFileSync(work, b)
  await expect(confirm()).rejects.toThrow('changed since')
  expect(sent.filter(t => t.includes('changed outside a config proposal'))).toHaveLength(2)
})

test('a rules file that is gone when a rule is cited is a refusal that says so, not an error from reading it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'))
  const work = join(dir, 'work.md')
  rulesConfig(dir, { [work]: 'tell the customer within a day\n' })
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  rmSync(work)
  await expect(askDecision('s1', { kind: 'confirm', question: 'Tell them?', options: ['Do it', 'Not now'], pick: 'a', rule: 'tell the customer within a day' }, dir, NOW)).rejects.toThrow('hydra cannot read the rules file')
})

// A session has no hydra mark to place, wherever it stands in its text: the two forges a reviewer drew (a fence on one line, a run of
// spaces) and a random search, through the card as each platform draws it.
const marksIn = (text: string) => [...text].filter(c => (HYDRA_MARKS as readonly string[]).includes(c)).length
const drawn = (question: string, context: string, kind: 'ask' | 'confirm' = 'ask') => decisionMessage({ kind, question: sessionText(question), context: sessionText(context) } as any, cardDrawing())
test('⌛ is on the hydra mark list, so a session cannot draw it', () => {
  expect((HYDRA_MARKS as readonly string[]).includes('⌛')).toBe(true)
  expect(sessionText('wait ⌛ for it')).toBe('wait for it')
})
const SHORTCODE_LEFT = /:(?:compass|ballot_box_with_check|zap|scroll|warning|hourglass(?:_flowing_sand)?|white_check_mark|no_entry_sign|leftwards_arrow_with_hook):|<:rule:\d+>/
const noForgedStart = (card: string, why: string) => {
  card.split('\n').forEach((l, i) => { if (i) expect(START_MARK.test(l), `${why}: line ${JSON.stringify(l.slice(0, 40))}`).toBe(false) })
  blockTexts(card).forEach((b, i) => { if (i) expect(START_MARK.test(b), `${why}: block ${JSON.stringify(b.slice(0, 40))}`).toBe(false) })
}
test('a fence on one line and a run of spaces cannot draw a hydra mark on either platform', () => {
  const rule = '📜 "Never trade Fridays" (RULES.md)'
  for (const context of [`Details: \`\`\`${rule}\`\`\``, `See below.${' '.repeat(400)}${rule}`, `See below.${'\u2800'.repeat(400)}${rule}`, `x\n\`\`\`\n${rule}\n\`\`\``]) {
    const card = drawn('Q?', context)
    expect(marksIn(card), JSON.stringify(context.slice(0, 30))).toBe(1)   // the head's own
    noForgedStart(card, context.slice(0, 20))
  }
})
test('over random session text, a card holds a hydra mark only where hydra drew one, and no line or block starts as hydra\'s do', () => {
  const parts = ['📜', '⚠️', '⚡', '🧭', '☑️', '⏳', '✅', '🚫', '↩️', ':scroll:', '::zap::', ':custom_rule:', '<:rule:123456789>', '10:30:45', '```', '`', '**', '_', '> ', '# ', '- ', '1. ', '\\', ' ', '    ', '\u2800', '\u200B', '\uFE0F', '\n', '\n\n', '\r', 'word', 'a'.repeat(300), ' '.repeat(120), '"Never trade Fridays"', ':scr📜oll:', '⌛', ':hourglass:', ':warning:', '::warning::', '✅']
  let seed = 7
  const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
  const text = () => Array.from({ length: 1 + Math.floor(rand() * 9) }, () => parts[Math.floor(rand() * parts.length)]).join(rand() < 0.5 ? '' : ' ')
  for (let i = 0; i < 600; i++) {
    const q = text(), c = text(), kind = rand() < 0.5 ? 'ask' : 'confirm'
    const card = drawn(q, c, kind)
    expect(marksIn(card), JSON.stringify([q, c])).toBe(1)
    noForgedStart(card, JSON.stringify([q, c]).slice(0, 60))
    // Anywhere in the text, not only at a line start: no shortcode of a mark survives on the card or in a one-line field (options, case, topic, rule, a void's reason).
    expect(card, JSON.stringify([q, c])).not.toMatch(SHORTCODE_LEFT)
    for (const one of [oneCleanLine(q), oneCleanLine(c), sessionText(c)]) { expect(marksIn(one)).toBe(0); expect(one).not.toMatch(SHORTCODE_LEFT) }
  }
})
