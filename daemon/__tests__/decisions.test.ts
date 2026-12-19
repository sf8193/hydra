// A decision is answered once, only by the operator's click, and the log alone says whether it is closed (it survives a restart).
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { actAndReport, answerDecision, askDecision, bindDecisionWithdrawals, cardDrawing, decideDecisionClick, decideWhyClick, decisionClick, decisionMessage, expireDue, ruleHome, startDecisionExpiry, voidDecision, withdrawThread } from '../../app/decisions.js'
import * as targets from '../../app/targets.js'
import { emit } from '../../infra/event-bus.js'
import { parseToolCall } from '../../shared/tool-args.js'
import { DECISIONS_LOG, closedLine, decisionMeasures, guessHeld, openDecisions, readLog, unreviewedMisses, whyOffer, whyRow, type Asked, type Closed, type Entry, type TapAnswer } from '../../infra/decision-log.js'
import { STATE_DIR, gateway } from '../../infra/config.js'
import { safeSend } from '../../infra/util.js'
import { utcClock } from '../../shared/gateways/index.js'
import { registry } from '../../sessions/registry.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import type { HydraConfig } from '../../config/types.js'
import type { ButtonClick } from '../../gateways/gateway.js'

const asked: Asked = { event: 'asked', kind: 'ask', id: '0123456789', session: 'sloth', thread: 't1', messageId: 'm1', question: 'Start where?', options: ['decisions first', 'outcomes first'], pick: 'a', at: '2026-12-13T00:00:00Z' }
const live = () => true
const NOW = Date.parse('2026-12-13T00:30:00Z')
/** Guesses held by how each was settled (the footer's measures): an ask's or a confirm's by tap or typed reply, an act's by standing. */
function pickHits(dir: string) {
  const m = decisionMeasures(readLog(dir), Date.now())
  const shown = { ...m.byHow, ...(m.held.acted.of && { acted: m.held.acted }) }
  return Object.fromEntries(Object.entries(shown).map(([k, n]) => [k, { hits: n.held, answered: n.of }]))
}
const closed: Closed = { event: 'closed', id: '0123456789', how: 'tap', choice: 'b', by: '100', evidence: { clickerId: '100', text: 'outcomes first', at: '2026-12-13T00:01:00Z' }, at: '2026-12-13T00:01:00Z' }

test('the operator answers an open decision; anyone else, a second click, an unknown id or another feature\'s button does not', () => {
  expect(decideDecisionClick('decision:0123456789:b', '100', ['100'], [asked], false, live, NOW)).toEqual({ kind: 'answer', asked, choice: 'b' })
  expect(decideDecisionClick('decision:0123456789:b', '300', ['100'], [asked], false, live, NOW).kind).toBe('refuse')
  expect(decideDecisionClick('decision:0123456789:a', '100', ['100'], [asked, closed], false, live, NOW).kind).toBe('refuse')
  expect(decideDecisionClick('decision:ffffffffff:a', '100', ['100'], [asked], false, live, NOW).kind).toBe('refuse')
  expect(decideDecisionClick('cfgprop:approve:0123456789', '100', ['100'], [asked], false, live, NOW).kind).toBe('not-ours')
  // Regression: the asking session could edit its card's options before the tap; an edited card, or one the platform can't vouch for, is refused.
  expect(decideDecisionClick('decision:0123456789:b', '100', ['100'], [asked], true, live, NOW).kind).toBe('refuse')
  expect(decideDecisionClick('decision:0123456789:b', '100', ['100'], [asked], undefined, live, NOW).kind).toBe('refuse')
  expect(decideDecisionClick('decision:0123456789:b', '100', ['100'], [asked], false, () => false, NOW).kind).toBe('refuse')
})

test('the open list leaves out closed decisions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const b = { ...asked, id: 'bbbbbbbbbb' }
  writeFileSync(join(dir, DECISIONS_LOG), [asked, b, closed].map(e => JSON.stringify(e) + '\n').join(''))
  expect(openDecisions(readLog(dir), live)).toEqual([b])
  // Regression: a thread whose session was killed (or deleted by hand) kept showing its decisions as waiting.
  expect(openDecisions(readLog(dir), () => false)).toEqual([])
})

test('a guess counts only on closed decisions, and hits only when the operator chose the session\'s pick', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const b = { ...asked, id: 'bbbbbbbbbb' }, c = { ...asked, id: 'cccccccccc' }
  writeFileSync(join(dir, DECISIONS_LOG), [asked, b, c, closed, { ...closed, id: b.id, choice: 'a' }].map(e => JSON.stringify(e) + '\n').join(''))
  expect(pickHits(dir)).toEqual({ tap: { hits: 1, answered: 2 } })
})

// Regression: the daily review re-offered misses it had already seen, and offered hits and open decisions as misses.
test('a miss is a closed decision whose choice was not the pick, until a reviewed line names it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const hit = { ...asked, id: 'hhhhhhhhhh' }, seen = { ...asked, id: 'ssssssssss' }, open = { ...asked, id: 'oooooooooo' }
  const log = [asked, closed, hit, { ...closed, id: hit.id, choice: 'a' }, seen, { ...closed, id: seen.id }, open, { event: 'reviewed', ids: [seen.id], by: 'review', at: asked.at }]
  writeFileSync(join(dir, DECISIONS_LOG), log.map(e => '\n' + JSON.stringify(e)).join(''))
  expect(unreviewedMisses(dir).map(m => m.decision.id)).toEqual([asked.id])
})

/** Lists rules files (path → text) in the config, each with its ceiling, if any. */
const rulesConfig = (files: Record<string, string>, ceilings: Record<string, 'ask' | 'confirm'> = {}) => {
  for (const [f, t] of Object.entries(files)) writeFileSync(f, t)
  _setHydraConfigForTesting({ operator: 'op', connectors: {}, gateways: {}, slackApps: {}, specialists: {}, places: {}, schedules: {}, rules: [],
    people: { op: { id: 'op', addresses: ['discord:100'], roles: [], name: 'op' } }, operatorRules: Object.keys(files), operatorRuleCeilings: ceilings } as HydraConfig)
}

const orig = { send: gateway.send, edit: gateway.edit, isThreadId: gateway.isThreadId, maxMessageLength: gateway.maxMessageLength, fetchMessageById: gateway.fetchMessageById }
// A spy a failed spec left in place (its own restore never ran) is undone here, so later specs do not fail for the wrong reason.
afterEach(() => { mock.restore(); Object.assign(gateway, orig); for (const s of ['s1', 's2', 's3']) registry.delete(s); for (const t of ['t1', 't2', 't3']) registry.deleteThread(t); _setHydraConfigForTesting(undefined) })

// Regression: writing before the post left a line for a card the operator never saw; a post that fails must leave no line.
test('the asked line is written only after the card posts, and carries the card\'s message id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  ;(gateway as any).isThreadId = () => true
  ;(gateway as any).send = async () => { throw new Error('down') }
  await expect(askDecision('s1', { question: 'Q?', options: ['x', 'y'], pick: 'a' }, dir)).rejects.toThrow('nothing is open')
  // Regression: an option longer than a button's label was cut on its button, so the operator tapped text they could not read whole.
  await expect(askDecision('s1', { question: 'Q?', options: ['x', 'y'.repeat(gateway.maxButtonLabel + 1)], pick: 'a' }, dir)).rejects.toThrow('(b) is')
  // A card must keep room for its outcome line: one that would leave none is refused before it is posted.
  await expect(askDecision('s1', { question: 'Q'.repeat(gateway.maxMessageLength - 250), options: ['x', 'y'], pick: 'a' }, dir)).rejects.toThrow('one card holds')
  expect(() => readFileSync(join(dir, DECISIONS_LOG), 'utf8')).toThrow()
  let buttons: Array<{ label: string; style: string }> = []
  let card = ''
  ;(gateway as any).send = async (c: string, t: string, o: { buttons: typeof buttons }) => { card = t; buttons = o.buttons; return { id: 'card-1', channelId: c } }
  const full = 'y'.repeat(gateway.maxButtonLabel)
  rulesConfig({ [join(dir, 'rules.md')]: '- **Simple**: keep it simple.\n' })
  await askDecision('s1', { question: 'Q?', options: ['x', full], pick: 'b', rule: 'keep it simple' }, dir)
  expect(buttons.map(b => [b.label, b.style])).toEqual([['x', 'secondary'], [full, 'success']])
  // This gateway colors the pick's button green, so the card does not name the pick again; the rule names its file.
  expect(card).toBe('🧭 **Q?**\n📜 "keep it simple" (rules.md)')
  const line = JSON.parse(readFileSync(join(dir, DECISIONS_LOG), 'utf8'))
  expect(line).toMatchObject({ event: 'asked', kind: 'ask', messageId: 'card-1', thread: 't1', pick: 'b', rule: 'keep it simple', options: ['x', full] })
})

// Regression: a click that wrote no closed line answered twice; an answer appended after a line a crash cut short was lost with it.
test('two clicks record one answer and refuse the second, after a cut-short line', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify({ ...asked, expiresAt: '2099-01-01T00:00:00Z' }) + '\n{"event":"clo')
  registry.setThread('t1', 's1')
  _setHydraConfigForTesting({ operator: 'op', connectors: {}, gateways: {}, slackApps: {}, specialists: {}, places: {}, schedules: {}, rules: [],
    people: { op: { id: 'op', addresses: ['discord:100'], roles: [], name: 'op' } } } as HydraConfig)
  ;(gateway as any).isThreadId = () => true
  ;(gateway as any).send = async (c: string) => ({ id: 'x', channelId: c })
  const seen: string[] = []
  const click = { userId: '100', customId: 'decision:0123456789:b', messageContent: 'card', edited: async () => false,
    respond: async (t: string, b?: { id: string }[]) => { seen.push(`respond:${t}${b ? ` [${b.map(x => x.id).join(' ')}]` : ''}`) }, clearButtons: async (t: string) => { seen.push(`clear:${t}`) } } as ButtonClick
  await decisionClick(click, dir)
  await decisionClick(click, dir)
  const lines = readFileSync(join(dir, DECISIONS_LOG), 'utf8').split('\n').filter(l => l.includes('"closed"'))
  expect(lines.length).toBe(1)
  expect(JSON.parse(lines[0])).toMatchObject({ how: 'tap', choice: 'b', by: '100', evidence: { clickerId: '100', text: 'outcomes first' } })
  // A closed card shows its outcome, not its expiry, which no longer applies.
  // A miss keeps a why row on the card.
  expect(seen).toEqual(['respond:🧭 **Start where?**\n✅ You picked outcomes first (my pick was decisions first)\nWhy, if it helps? [decision:0123456789:why:once decision:0123456789:why:other]', 'respond:This decision is already answered. To change it, say so in the thread.'])
})

// Regression: formatting grew a card into two messages, and the first, with no buttons, was recorded as the card.
test('a card that does not fit one message once formatted is not sent at all', async () => {
  const sent: string[] = []
  ;(gateway as any).isThreadId = () => true
  ;(gateway as any).send = async (c: string, t: string) => { sent.push(t); return { id: 'part', channelId: c } }
  ;(gateway as any).maxMessageLength = 60
  expect(await safeSend('t1', 'x '.repeat(50), { oneMessage: true })).toEqual([])
  expect(sent).toEqual([])
})

// Regression: a changed answer counted by write order, so a late-written older answer (a slow typed record after a later tap) won.
test('the answer that counts is the one the operator gave last, whatever order the lines were written in', () => {
  const later = { ...closed, how: 'typed' as const, choice: 'a' as const, evidence: { operatorMessageId: 'm9', text: 'a', at: '2026-12-13T00:05:00Z' } }
  expect(closedLine([asked, later, closed], asked.id)).toEqual(later)
  expect(closedLine([asked, closed, later], asked.id)).toEqual(later)
})

// Regression: a session's quote of the operator stood in for the operator's words. Now hydra reads the message itself, by id.
test('a typed answer is recorded only from the operator\'s own message in the thread, sent after the ask and after the answer it replaces', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify(asked))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  _setHydraConfigForTesting({ operator: 'op', connectors: {}, gateways: {}, slackApps: {}, specialists: {}, places: {}, schedules: {}, rules: [],
    people: { op: { id: 'op', addresses: ['discord:100'], roles: [], name: 'op' } } } as HydraConfig)
  const msgs: Record<string, { authorId: string; content: string; at: string }> = {
    early: { authorId: '100', content: 'a', at: '2026-12-12T23:59:00Z' }, guest: { authorId: '300', content: 'b', at: '2026-12-13T00:02:00Z' },
    first: { authorId: '100', content: '1b', at: '2026-12-13T00:02:00Z' }, second: { authorId: '100', content: 'actually none', at: '2026-12-13T00:03:00Z' },
  }
  ;(gateway as any).fetchMessageById = async (thread: string, id: string) => thread === 't1' && msgs[id]
    ? { id, authorId: msgs[id].authorId, authorUsername: 'x', content: msgs[id].content, attachmentCount: 0, createdAt: new Date(msgs[id].at) } : null
  const answer = (message_id: string, choice = 'b') => answerDecision('s1', { id: asked.id, choice, message_id }, dir)
  await expect(answer('early')).rejects.toThrow('before')
  await expect(answer('guest')).rejects.toThrow("not the operator's")
  await expect(answer('nope')).rejects.toThrow('no message')
  await expect(answer('first', 'e')).rejects.toThrow('choice is one of')
  const edits: string[] = []
  ;(gateway as any).edit = async (_c: string, id: string, text: string, opts: { clearButtons?: boolean }) => { edits.push(`${id}:${opts?.clearButtons}:${text.split('\n').at(-1)}`); return id }
  expect(await answer('first')).toContain('recorded')
  expect(edits).toEqual(['m1:true:✅ Answered in the thread: outcomes first'])
  expect(await answer('second', 'none')).toContain('changed')
  await expect(answer('first')).rejects.toThrow('already has an answer')
  const c = closedLine(readFileSync(join(dir, DECISIONS_LOG), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)), asked.id)
  expect(c).toMatchObject({ how: 'typed', choice: 'none', by: '100', evidence: { operatorMessageId: 'second', text: 'actually none' } })
  expect(pickHits(dir)).toEqual({ typed: { hits: 0, answered: 1 } })
  registry.set('s2', { sessionId: 's2', tmuxName: 'other', threadId: 't2' } as any)
  await expect(answerDecision('s2', { id: asked.id, choice: 'a', message_id: 'first' }, dir)).rejects.toThrow('in your thread')
  registry.delete('s2')
})

// Regression: a killed session's cards kept live buttons, and a withdrawal counted as a guess the operator answered.
test('a deliberate kill withdraws only its thread\'s open decisions, clears their buttons, and is not counted as an answer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const done = { ...asked, id: 'dddddddddd' }, elsewhere = { ...asked, id: 'eeeeeeeeee', thread: 't2' }
  writeFileSync(join(dir, DECISIONS_LOG), [asked, done, { ...closed, id: done.id }, elsewhere].map(e => '\n' + JSON.stringify(e)).join(''))
  const edits: Array<[string, string, unknown]> = []
  ;(gateway as any).edit = async (thread: string, id: string, _t: string, opts: unknown) => { edits.push([thread, id, opts]); return id }
  withdrawThread('t1', dir)
  const log = readFileSync(join(dir, DECISIONS_LOG), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  expect(log.filter(e => e.how === 'withdrawn').map(e => e.id)).toEqual([asked.id])
  expect(edits).toEqual([['t1', 'm1', { clearButtons: true }]])
  expect(pickHits(dir)).toEqual({ tap: { hits: 0, answered: 1 } })
  // One rule for tap and typed: an answer outranks a withdrawal. A cleared card reads as edited and is refused.
  expect(decideDecisionClick('decision:0123456789:a', '100', ['100'], log, false, live, NOW).kind).toBe('answer')
  expect(decideDecisionClick('decision:0123456789:a', '100', ['100'], log, true, live, NOW).kind).toBe('refuse')
})

// Regression guard: a handoff, respawn or crash ends a session without deliberate, and must not withdraw its thread's decisions.
test('only a deliberate end withdraws; an answer the operator gave before the kill still counts after it', async () => {
  writeFileSync(join(STATE_DIR, DECISIONS_LOG), '\n' + JSON.stringify(asked))
  ;(gateway as any).edit = async (_c: string, id: string) => id
  const off = bindDecisionWithdrawals()
  const death = (deliberate: boolean) => emit('session:death', { deliberate, sessionId: 's1', threadId: 't1', wasOwner: true, tmuxName: 'sloth' })
  death(false)
  expect(readFileSync(join(STATE_DIR, DECISIONS_LOG), 'utf8')).not.toContain('withdrawn')
  death(true)
  off()
  const log = () => readFileSync(join(STATE_DIR, DECISIONS_LOG), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  expect(closedLine(log(), asked.id)?.how).toBe('withdrawn')
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  _setHydraConfigForTesting({ operator: 'op', connectors: {}, gateways: {}, slackApps: {}, specialists: {}, places: {}, schedules: {}, rules: [],
    people: { op: { id: 'op', addresses: ['discord:100'], roles: [], name: 'op' } } } as HydraConfig)
  ;(gateway as any).fetchMessageById = async (_t: string, id: string) => ({ id, authorId: '100', authorUsername: 'x', content: 'b', attachmentCount: 0, createdAt: new Date('2026-12-13T00:00:30Z') })
  expect(await answerDecision('s1', { id: asked.id, choice: 'b', message_id: 'before-kill' })).toContain('recorded')
  expect(closedLine(log(), asked.id)).toMatchObject({ how: 'typed', choice: 'b' })
  rmSync(join(STATE_DIR, DECISIONS_LOG))
})

// One case holds one open decision per topic, across threads: a second ask is refused in the writer, even two in one turn.
test('a second open decision with the same case and topic is refused; another topic, a closed one or a thread with no session is not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  ;(gateway as any).isThreadId = () => true
  let n = 0
  let release: () => void = () => {}
  const gate = new Promise<void>(r => { release = r })
  ;(gateway as any).send = async (c: string) => { if (n === 0) await gate; return { id: `card-${n++}`, channelId: c } }
  const ask = (kase?: string, topic?: string) => askDecision('s1', { question: 'Refund?', options: ['x', 'y'], pick: 'a', case: kase, topic }, dir)
  // Two asks in one turn: the second is refused while the first card is still posting.
  const first = ask('INC-1', 'refund'), second = ask('INC-1', 'refund')
  release()
  await expect(second).rejects.toThrow('being posted now')
  expect(await first).toContain('posted')
  await expect(ask(undefined, 'refund')).rejects.toThrow('give the case too')
  await expect(ask('INC-1', 'refund')).rejects.toThrow('already has an open decision on topic refund')
  await expect(ask('INC-1')).resolves.toContain('posted')
  await expect(ask('INC-1')).rejects.toThrow('with no topic')
  // Regression: a blank topic was keyed apart from no topic, so it slipped past an open no-topic decision on the same case.
  await expect(ask('INC-1', '  ')).rejects.toThrow('with no topic')
  await expect(ask('INC-1', 'escalate')).resolves.toContain('posted')
  // A post that fails frees the case and topic: nothing is open, and the same ask can be made again.
  const send = (gateway as any).send
  ;(gateway as any).send = async () => { throw new Error('down') }
  await expect(ask('INC-2', 'refund')).rejects.toThrow('nothing is open')
  ;(gateway as any).send = send
  await expect(ask('INC-2', 'refund')).resolves.toContain('posted')
  // Compared as given: hydra does not interpret a case, so another spelling is another case.
  await expect(ask('inc-2', 'refund')).resolves.toContain('posted')
  const log = readFileSync(join(dir, DECISIONS_LOG), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  expect(log.map(e => [e.case, e.topic])).toEqual([['INC-1', 'refund'], ['INC-1', undefined], ['INC-1', 'escalate'], ['INC-2', 'refund'], ['inc-2', 'refund']])
  // Closed, or its thread has no session: no longer open, so the case and topic are free again.
  appendFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify({ ...closed, id: log[0].id }))
  await expect(ask('INC-1', 'refund')).resolves.toContain('posted')
  registry.deleteThread('t1')
  registry.set('s3', { sessionId: 's3', tmuxName: 'heron', threadId: 't3' } as any)
  registry.setThread('t3', 's3')
  await expect(askDecision('s3', { question: 'Q?', options: ['x', 'y'], pick: 'a', case: 'INC-2', topic: 'refund' }, dir)).resolves.toContain('posted')
})

const operatorConfig = () => _setHydraConfigForTesting({ operator: 'op', connectors: {}, gateways: {}, slackApps: {}, specialists: {}, places: {}, schedules: {}, rules: [],
  people: { op: { id: 'op', addresses: ['discord:100'], roles: [], name: 'op' } } } as HydraConfig)
const logOf = (dir: string) => readFileSync(join(dir, DECISIONS_LOG), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
const opMessage = (at: string) => async (_t: string, id: string) => ({ id, authorId: '100', authorUsername: 'x', content: 'b', attachmentCount: 0, createdAt: new Date(at) })

test('an ask may carry a token and an expiry: the card says how long it waits, and a malformed or too long expiry is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  ;(gateway as any).isThreadId = () => true
  let card = ''
  ;(gateway as any).send = async (c: string, t: string) => { card = t; return { id: 'card-1', channelId: c } }
  const ask = (expires_in?: string) => askDecision('s1', { question: 'Q?', options: ['x', 'y'], pick: 'a', token: 'v7', expires_in }, dir, Date.parse('2026-12-13T00:00:00Z'))
  await expect(ask('soon')).rejects.toThrow('expires_in is a duration')
  await expect(ask('8d')).rejects.toThrow('at most 7d')
  expect(await ask('4h')).toContain('2026-12-13T04:00:00.000Z')
  // The gateway draws the time in the reader's own timezone, and how long until it, live.
  const unix = Date.parse('2026-12-13T04:00:00Z') / 1000
  expect(card.split('\n').at(-1)).toBe(`⏳ Expires <t:${unix}:t> (<t:${unix}:R>)`)
  expect(logOf(dir)[0]).toMatchObject({ token: 'v7', expiresAt: '2026-12-13T04:00:00.000Z', at: '2026-12-13T00:00:00.000Z' })
})

// Silence is never the operator's answer (K7): an expiry closes, tells the asker, and counts nowhere.
test('a decision past its expiry closes as expired, once, clears its card, tells its thread with the token, and is never counted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const due = { ...asked, token: 'v7', expiresAt: '2026-12-13T01:00:00Z' }, later = { ...asked, id: 'llllllllll', expiresAt: '2026-12-13T09:00:00Z' }
  writeFileSync(join(dir, DECISIONS_LOG), [due, later].map(e => '\n' + JSON.stringify(e)).join(''))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  const told: string[] = []
  const spy = spyOn(targets, 'toThread').mockImplementation(async (_t: string, text: string) => { told.push(text); return { ok: true } as any })
  const edits: string[] = []
  ;(gateway as any).edit = async (_c: string, id: string, text: string, o: { clearButtons?: boolean }) => { edits.push(`${id}:${o?.clearButtons}:${text.split('\n').at(-1)}`); return id }
  expect(expireDue(dir, Date.parse('2026-12-13T00:59:00Z'))).toEqual([])
  // Past its expiry and not yet swept, a decision is no longer open: it holds no case and lists nowhere.
  expect(openDecisions(readLog(dir), live, Date.parse('2026-12-13T00:59:59Z')).map(a => a.id)).toEqual([due.id, later.id])
  expect(openDecisions(readLog(dir), live, Date.parse('2026-12-13T01:00:00Z')).map(a => a.id)).toEqual([later.id])
  expect(expireDue(dir, Date.parse('2026-12-13T01:00:00Z')).map(a => a.id)).toEqual([due.id])
  expect(expireDue(dir, Date.parse('2026-12-13T02:00:00Z'))).toEqual([])
  spy.mockRestore()
  expect(edits).toEqual(['m1:true:⏳ Expired unanswered.'])
  expect(told).toEqual([`Decision ${due.id} ("Start where?") expired unanswered at 2026-12-13T01:00:00Z: the operator gave no answer, so apply your own default (your token: v7)`])
  const log = logOf(dir)
  expect(closedLine(log, due.id)).toMatchObject({ how: 'expired', by: 'hydra' })
  expect(openDecisions(readLog(dir), live, Date.parse('2026-12-13T02:00:00Z')).map(a => a.id)).toEqual([later.id])
  expect(pickHits(dir)).toEqual({})
  expect(decideDecisionClick(`decision:${due.id}:a`, '100', ['100'], log, false, live, NOW)).toMatchObject({ kind: 'refuse', text: expect.stringContaining('expired') })
  // A reply sent at or after the expiry answers nothing; one sent before it, recorded late, still outranks the expiry, and the session,
  // told to apply its default, is told the answer now stands.
  operatorConfig()
  ;(gateway as any).fetchMessageById = opMessage('2026-12-13T01:00:00Z')
  await expect(answerDecision('s1', { id: due.id, choice: 'b', message_id: 'late' }, dir)).rejects.toThrow('after decision')
  ;(gateway as any).fetchMessageById = opMessage('2026-12-13T00:59:59.999Z')
  expect(await answerDecision('s1', { id: due.id, choice: 'b', message_id: 'in-time' }, dir)).toBe(`decision ${due.id} recorded: b (your token: v7). It had expired and you were told to apply your default; the operator replied before the expiry, so this answer stands: act on it, and undo the default if you applied it`)
  expect(closedLine(logOf(dir), due.id)).toMatchObject({ how: 'typed', choice: 'b' })
  expect(pickHits(dir)).toEqual({ typed: { hits: 0, answered: 1 } })
})

test('the tap tells the session the time and its token', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify({ ...asked, token: 'v7' }))
  registry.setThread('t1', 's1')
  operatorConfig()
  const told: string[] = []
  const spy = spyOn(targets, 'toThread').mockImplementation(async (_t: string, text: string) => { told.push(text); return { ok: true } as any })
  const seen: string[] = []
  await decisionClick({ userId: '100', customId: 'decision:0123456789:a', messageContent: 'card', edited: async () => false, respond: async (t: string) => { seen.push(`respond:${t}`) }, clearButtons: async (t: string) => { seen.push(`clear:${t.split('\n').at(-1)}`) } } as unknown as ButtonClick, dir, Date.parse('2026-12-13T00:02:00Z'))
  spy.mockRestore()
  // A held guess is never asked why: the card closes with no row.
  expect(seen).toEqual(['clear:✅ You picked decisions first (my pick)'])
  expect(told).toEqual(['The operator picked (a) on decision 0123456789 ("Start where?") at 2026-12-13T00:02:00.000Z: decisions first (your token: v7)'])
})

test('a card closed by hydra drops its expiry and shows only how it ended', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify({ ...asked, context: 'one fact', expiresAt: '2099-01-01T00:00:00Z' }))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  let text = ''
  ;(gateway as any).edit = async (_c: string, id: string, t: string) => { text = t; return id }
  voidDecision('s1', { id: asked.id, why: 'moved on' }, dir)
  expect(text).toBe('🧭 **Start where?**\none fact\n🚫 Voided by sloth: moved on')
})

// The asker owns its case's state: when the case moved on, it voids the decision, and the void is final and counted nowhere.
test('the thread\'s session voids a decision, open or answered: final, the card says why, and no rate includes it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const answered = { ...asked, id: 'aaaaaaaaaa' }, expired = { ...asked, id: 'xxxxxxxxxx' }
  writeFileSync(join(dir, DECISIONS_LOG), [asked, answered, { ...closed, id: answered.id }, expired, { event: 'closed', id: expired.id, how: 'expired', by: 'hydra', evidence: { text: 'no answer', at: asked.at }, at: asked.at }].map(e => '\n' + JSON.stringify(e)).join(''))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.set('s2', { sessionId: 's2', tmuxName: 'other', threadId: 't2' } as any)
  const edits: string[] = []
  ;(gateway as any).edit = async (_c: string, id: string, text: string) => { edits.push(text.split('\n').at(-1)!); return id }
  expect(pickHits(dir)).toEqual({ tap: { hits: 0, answered: 1 } })
  expect(() => voidDecision('s2', { id: asked.id, why: 'moved on' }, dir)).toThrow('in your thread')
  expect(() => voidDecision('s1', { id: asked.id, why: ' ' }, dir)).toThrow('say why')
  expect(() => voidDecision('s1', { id: expired.id, why: 'moved on' }, dir)).toThrow('already closed (expired)')
  expect(voidDecision('s1', { id: asked.id, why: 'the grant was revoked' }, dir)).toBe(`decision ${asked.id} voided`)
  expect(voidDecision('s1', { id: answered.id, why: 'the customer withdrew' }, dir)).toContain("the operator's answer no longer counts")
  expect(edits).toEqual(['🚫 Voided by sloth: the grant was revoked', '🚫 Voided by sloth (the operator had chosen outcomes first): the customer withdrew'])
  expect(() => voidDecision('s1', { id: asked.id, why: 'again' }, dir)).toThrow('already closed (voided)')
  const log = logOf(dir)
  expect(closedLine(log, answered.id)).toMatchObject({ how: 'voided', by: 'sloth', evidence: { text: 'the customer withdrew' } })
  expect(pickHits(dir)).toEqual({})
  expect(unreviewedMisses(dir)).toEqual([])
  expect(openDecisions(readLog(dir), live)).toEqual([])
  expect(decideDecisionClick(`decision:${asked.id}:a`, '100', ['100'], log, false, live, NOW)).toMatchObject({ kind: 'refuse', text: expect.stringContaining('voided') })
  // A later operator answer does not revive it.
  operatorConfig()
  ;(gateway as any).fetchMessageById = opMessage('2026-12-13T05:00:00Z')
  await expect(answerDecision('s1', { id: answered.id, choice: 'a', message_id: 'later' }, dir)).rejects.toThrow('voided by sloth')
  registry.delete('s2')
})

// A void is final in the reader too, not only in the writer: an answer whose evidence is newer (the platform's clock can run ahead of
// the daemon's) does not outrank it, and an answer outranks hydra's own closes whatever their times.
test('closedLine ranks: a void over any answer, an answer over a withdrawal or an expiry, then the newest evidence', () => {
  const v = { event: 'closed', id: asked.id, how: 'voided', by: 'sloth', evidence: { text: 'moved on', at: '2026-12-13T00:01:30Z' }, at: '2026-12-13T00:01:30Z' } as Closed
  const typedLater = { ...closed, how: 'typed', evidence: { operatorMessageId: 'm', text: 'b', at: '2026-12-13T00:02:00Z' } } as Closed
  const exp = { event: 'closed', id: asked.id, how: 'expired', by: 'hydra', evidence: { text: 'x', at: '2026-12-13T09:00:00Z' }, at: '2026-12-13T09:00:00Z' } as Closed
  expect(closedLine([asked, v, typedLater], asked.id)).toEqual(v)
  expect(closedLine([asked, typedLater, v], asked.id)).toEqual(v)
  expect(closedLine([asked, closed, exp], asked.id)).toEqual(closed)
})

test('a decision past its expiry frees its case and topic before the sweep writes the expiry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify({ ...asked, case: 'INC-9', topic: 'refund', expiresAt: '2026-12-13T01:00:00Z' }))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  ;(gateway as any).isThreadId = () => true
  ;(gateway as any).send = async (c: string) => ({ id: 'card', channelId: c })
  const ask = (at: string) => askDecision('s1', { question: 'Refund?', options: ['x', 'y'], pick: 'a', case: 'INC-9', topic: 'refund' }, dir, Date.parse(at))
  await expect(ask('2026-12-13T00:59:59Z')).rejects.toThrow('already has an open decision')
  await expect(ask('2026-12-13T01:00:00Z')).resolves.toContain('posted')
})

// Regression: a tap after expiresAt but before the sweep wrote the expiry (up to 30 s, or a whole downtime) was recorded as an answer.
test('a tap after the expiry is refused even before the expiry line is written, and the first sweep with the gateway up closes what expired while down', () => {
  const due = { ...asked, expiresAt: '2026-12-13T00:10:00Z' }
  expect(decideDecisionClick(`decision:${due.id}:a`, '100', ['100'], [due], false, live, Date.parse('2026-12-13T00:09:59Z')).kind).toBe('answer')
  expect(decideDecisionClick(`decision:${due.id}:a`, '100', ['100'], [due], false, live, Date.parse('2026-12-13T00:10:00Z'))).toMatchObject({ kind: 'refuse', text: expect.stringContaining('expired') })
  writeFileSync(join(STATE_DIR, DECISIONS_LOG), '\n' + JSON.stringify(due))
  ;(gateway as any).edit = async (_c: string, id: string) => id
  // A gateway that is not connected would fail the card edit: the sweep waits for it.
  ;(gateway as any).isConnected = () => false
  startDecisionExpiry()()
  expect(closedLine(logOf(STATE_DIR), due.id)).toBeUndefined()
  ;(gateway as any).isConnected = () => true
  const off = startDecisionExpiry()
  off()
  expect(closedLine(logOf(STATE_DIR), due.id)).toMatchObject({ how: 'expired' })
  rmSync(join(STATE_DIR, DECISIONS_LOG))
})

test('an expiry in a thread with no session is written with no notice; a notice that cannot be delivered is posted in the thread', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const due = { ...asked, expiresAt: '2026-12-13T00:10:00Z' }
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify(due))
  ;(gateway as any).edit = async (_c: string, id: string) => id
  const told: string[] = []
  const spy = spyOn(targets, 'toThread').mockImplementation(async (_t: string, text: string) => { told.push(text); return { ok: false, exit: 3, reason: 'gone' } as any })
  expireDue(dir, NOW)
  expect(told).toEqual([])
  expect(closedLine(logOf(dir), due.id)).toMatchObject({ how: 'expired' })
  // With a session that cannot be told, the thread says so.
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify(due))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  const posted: string[] = []
  ;(gateway as any).isThreadId = () => true
  ;(gateway as any).send = async (c: string, t: string) => { posted.push(t); return { id: 'w', channelId: c } }
  expireDue(dir, NOW)
  await new Promise(r => setTimeout(r, 10))
  spy.mockRestore()
  expect(told.length).toBe(1)
  expect(posted).toEqual([`⚠️ sloth could not be told that decision ${due.id} expired: gone`])
})

test('a void\'s reason is shown on the card, so one too long for the card\'s outcome line is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify(asked))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  expect(() => voidDecision('s1', { id: asked.id, why: 'x'.repeat(151) }, dir)).toThrow('keep it to 150')
  ;(gateway as any).edit = async (_c: string, id: string) => id
  expect(voidDecision('s1', { id: asked.id, why: 'x'.repeat(150) }, dir)).toContain('voided')
})

// Regression: a build reading a log a later build wrote (after a revert) counted an unknown close as an answered miss.
test('a close of a kind this build does not know closes the decision but is never an answer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const later = { event: 'closed', id: asked.id, how: 'reopened', by: 'hydra', evidence: { text: 'reopened', at: asked.at }, at: asked.at }
  writeFileSync(join(dir, DECISIONS_LOG), [asked, later].map(e => '\n' + JSON.stringify(e)).join(''))
  expect(openDecisions(readLog(dir), live)).toEqual([])
  expect(pickHits(dir)).toEqual({})
  expect(unreviewedMisses(dir)).toEqual([])
  expect(decideDecisionClick(`decision:${asked.id}:a`, '100', ['100'], logOf(dir), false, live, NOW)).toEqual({ kind: 'refuse', text: 'This decision is closed. Nothing was recorded.' })
  // Written first, it still yields to a later answer: which close counts does not depend on line order.
  const tap = { ...closed, id: asked.id }
  writeFileSync(join(dir, DECISIONS_LOG), [asked, later, tap].map(e => '\n' + JSON.stringify(e)).join(''))
  expect(closedLine(logOf(dir), asked.id)?.how).toBe('tap')
})

// K8: a rule is found by its exact words, once, in one listed file; hydra refuses rather than guess which rule was meant.
test('a cited rule is found once across the listed files, or refused: absent, ambiguous, or in a file hydra cannot read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'))
  const hard = join(dir, 'hard.md'), work = join(dir, 'work.md')
  rulesConfig({ [hard]: '- **No prod**: never change production unasked.\n', [work]: '- **Refunds**: refund under $50.\n- **Simple**: keep it simple, refund fast.\n- **Fast**: keep it simple, refund fast.\n' }, { [hard]: 'ask' })
  expect(ruleHome('never change production unasked')).toEqual({ file: hard, ceiling: 'ask', line: '- **No prod**: never change production unasked.' })
  expect(ruleHome('refund under $50')).toEqual({ file: work, ceiling: 'acted', line: '- **Refunds**: refund under $50.' })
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
  _setHydraConfigForTesting({ operator: 'op', connectors: {}, gateways: {}, slackApps: {}, specialists: {}, places: {}, schedules: {}, rules: [], people: {}, operatorRules: [hard, join(dir, 'missing.md')] } as unknown as HydraConfig)
  expect(ruleHome('never change production unasked')).toContain('cannot read the rules file')
})

// A file's list fixes the highest kind its rules may back: ask_only, an ask; confirm, an ask or a confirm-first; otherwise any.
test('an ask is refused above its rule\'s file ceiling, an act above it is posted as outside its rule, and a confirm needs a rule and two options', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'))
  const hard = join(dir, 'hard.md'), work = join(dir, 'work.md'), grant = join(dir, 'grant.md')
  rulesConfig({ [hard]: 'never change production unasked\n', [work]: 'tell the customer within a day\n', [grant]: 'refund under $50\n' }, { [hard]: 'ask', [work]: 'confirm' })
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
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
  await expect(ask('acted', 'refund under $50')).rejects.toThrow('kind is ask or confirm')
  await expect(ask('ask', 'a rule nobody wrote')).rejects.toThrow('holds these exact words')
  await expect(actAndReport('s1', { did: 'refunded $20', rule: ' ' }, dir)).resolves.toContain('cites none of the operator\'s rules')
  expect(decisionMessage({ did: 'refunded $20', rule: '', breach: 'it cites none of the operator\'s rules' }, cardDrawing())).toBe('⚡ **Done: refunded $20**\n⚠️ On none of your rules, so it should have been asked first.')
  const log = logOf(dir)
  expect(log.map(e => e.kind ?? e.event)).toEqual(['ask', 'acted', 'confirm', 'acted', 'confirm', 'acted', 'acted'])
  expect(log.map(e => e.breach && e.breach.split(' ').slice(0, 3).join(' '))).toEqual([undefined, 'the rule is', undefined, 'the rule is', undefined, undefined, 'it cites none'])
  // The line a rule was found on is recorded, also on an act its file's ceiling did not back; a rule not found has none.
  expect(log.map(e => e.ruleLine)).toEqual(['never change production unasked', 'never change production unasked', 'tell the customer within a day', 'tell the customer within a day', 'refund under $50', 'refund under $50', undefined])
  // Outside its rule, an act is a miss whatever the operator does, and the review sees it.
  expect(pickHits(dir)).toEqual({ acted: { hits: 1, answered: 4 } })
  expect(unreviewedMisses(dir).map(m => m.decision.id)).toEqual([log[1].id, log[3].id, log[6].id])
})

// An act report is never refused over its rule: one with no rule key is posted, as outside the operator's rules, like an empty one.
test('an act reported with no rule is posted and recorded as outside its rule', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'))
  rulesConfig({ [join(dir, 'grant.md')]: 'refund under $50\n' })
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  let card = ''
  ;(gateway as any).send = async (c: string, t: string) => { card = t; return { id: 'card-1', channelId: c } }
  const parsed = parseToolCall('act_and_report', { did: 'Refunded $20' })
  expect(parsed.ok).toBe(true)
  await expect(actAndReport('s1', (parsed as any).call.args, dir)).resolves.toContain('cites none of the operator\'s rules')
  expect(card).toBe('⚡ **Done: Refunded $20**\n⚠️ On none of your rules, so it should have been asked first.')
  const [act] = logOf(dir)
  expect(act.rule).toBeUndefined()
  expect(act.breach).toBe('it cites none of the operator\'s rules')
})

// A kill takes an act's Override off for good: no later session did the act, so none is told to reverse it. A breach stays a miss:
// it is a fact about what the session did, and the kill does not undo it.
test('a withdrawn act takes no Override, even on a card whose edit failed; withdrawn, it is in no rate unless it was outside its rule', () => {
  const act = (id: string, extra = {}) => ({ event: 'acted', id, session: 'sloth', thread: 't1', messageId: 'c', did: 'x', rule: 'refund under $50', at: asked.at, ...extra }) as any
  const withdrawn = (id: string) => ({ event: 'closed', id, how: 'withdrawn', by: 'hydra', at: asked.at }) as any
  const log = [act('a000000001'), withdrawn('a000000001'), act('a000000002', { breach: 'no' }), withdrawn('a000000002')]
  expect(decideDecisionClick('decision:a000000001:override', '100', ['100'], log, false, live, NOW)).toEqual({ kind: 'refuse', text: 'The session that did this was killed, so no one is left to reverse it: Override is off. Nothing was recorded.' })
  expect(guessHeld(log, log[0])).toBeUndefined()
  expect(guessHeld(log, log[2])).toBe(false)
})

test('an act outside its rule says so on its card', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'))
  const work = join(dir, 'work.md')
  rulesConfig({ [work]: 'tell the customer within a day\n' }, { [work]: 'confirm' })
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  let card = ''
  ;(gateway as any).send = async (c: string, t: string) => { card = t; return { id: 'card-1', channelId: c } }
  await actAndReport('s1', { did: 'Emailed the customer', rule: 'tell the customer within a day' }, dir)
  expect(card).toBe(`⚡ **Done: Emailed the customer**\n📜 "tell the customer within a day" (work.md)\n⚠️ Outside its rule, so this should have been asked first: the rule is in ${work}, which hydra.toml marks confirm: its rules back an ask or a confirm-first, not an act-and-report.`)
})

// Act-and-report: the act is reported with one Override; it is not waiting on the operator, it counts as a hit until overridden.
test('an act is posted with one Override button, is not open, counts as a hit; an override is a miss, once, and tells the session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'))
  const grant = join(dir, 'grant.md')
  rulesConfig({ [grant]: 'refund under $50\n' })
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  ;(gateway as any).isThreadId = () => true
  let card = '', buttons: unknown[] = []
  ;(gateway as any).send = async (c: string, t: string, o: { buttons: unknown[] }) => { card = t; buttons = o.buttons; return { id: 'card-1', channelId: c } }
  await expect(actAndReport('s1', { did: ' ', rule: 'refund under $50' }, dir)).rejects.toThrow('say what you did')
  expect(await actAndReport('s1', { did: 'Refunded $20 to the customer', rule: 'refund under $50', token: 'v3' }, dir)).toContain('reported')
  const act = logOf(dir)[0]
  expect(act).toMatchObject({ event: 'acted', did: 'Refunded $20 to the customer', rule: 'refund under $50', messageId: 'card-1', token: 'v3' })
  expect(card).toBe('⚡ **Done: Refunded $20 to the customer**\n📜 "refund under $50" (grant.md)')
  expect(act).toMatchObject({ ruleLine: 'refund under $50', ruleFile: grant })
  expect(buttons).toEqual([{ id: `decision:${act.id}:override`, label: 'Override', style: 'danger' }])
  expect(openDecisions(readLog(dir), live)).toEqual([])
  expect(pickHits(dir)).toEqual({ acted: { hits: 1, answered: 1 } })
  // A letter on an act's card, or an override on an ask's, belongs to no card.
  expect(decideDecisionClick(`decision:${act.id}:a`, '100', ['100'], logOf(dir), false, live, NOW)).toMatchObject({ kind: 'refuse', text: expect.stringContaining('does not belong') })
  expect(decideDecisionClick(`decision:${asked.id}:override`, '100', ['100'], [asked], false, live, NOW)).toMatchObject({ kind: 'refuse', text: expect.stringContaining('does not belong') })
  await expect(answerDecision('s1', { id: act.id, choice: 'a', message_id: 'm' }, dir)).rejects.toThrow('not a question')
  const told: string[] = [], seen: string[] = []
  const spy = spyOn(targets, 'toThread').mockImplementation(async (_t: string, text: string) => { told.push(text); return { ok: true } as any })
  const click = { userId: '100', customId: `decision:${act.id}:override`, messageContent: card, edited: async () => false,
    respond: async (t: string, b?: unknown[]) => { seen.push(`respond:${b ? t.split('\n').slice(-2).join(' / ') + ` [${b.length}]` : t}`) }, clearButtons: async (t: string) => { seen.push(`clear:${t.split('\n').at(-1)}`) } } as unknown as ButtonClick
  await decisionClick(click, dir, NOW)
  await decisionClick(click, dir, NOW)
  spy.mockRestore()
  expect(seen).toEqual(['respond:↩️ You overrode this; the session is told to reverse it. / Why, if it helps? [3]', 'respond:You already overrode this; the session was told to reverse it.'])
  expect(told).toEqual([`The operator overrode act ${act.id} ("Refunded $20 to the customer") at 2026-12-13T00:30:00.000Z: reverse what you did (your token: v3)`])
  expect(closedLine(logOf(dir), act.id)).toMatchObject({ how: 'override', by: '100' })
  expect(pickHits(dir)).toEqual({ acted: { hits: 0, answered: 1 } })
  expect(unreviewedMisses(dir).map(m => [m.decision.id, m.closed?.how])).toEqual([[act.id, 'override']])
  // The session cannot void an act, overridden or not: the Override is the operator's veto.
  expect(() => voidDecision('s1', { id: act.id, why: 'moved on' }, dir)).toThrow('it stands until the operator overrides it')
})

test('a session cannot void an act; a killed session\'s act loses its Override, stands, and is in no rate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'))
  const act = { event: 'acted', id: 'aaaaaaaaaa', session: 'sloth', thread: 't1', messageId: 'card-1', did: 'Refunded $20', rule: 'refund under $50', at: asked.at }
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify(act))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  expect(() => voidDecision('s1', { id: act.id, why: 'moved on' }, dir)).toThrow('it stands until the operator overrides it')
  expect(pickHits(dir)).toEqual({ acted: { hits: 1, answered: 1 } })
  const edits: string[] = []
  ;(gateway as any).edit = async (_c: string, id: string, text: string) => { edits.push(text.split('\n').at(-1)!); return id }
  withdrawThread('t1', dir, NOW)
  expect(edits).toEqual(['The session that did this was killed, so no one is left to reverse it: Override is off.'])
  expect(closedLine(logOf(dir), act.id)).toMatchObject({ how: 'withdrawn' })
  expect(pickHits(dir)).toEqual({})
  expect(unreviewedMisses(dir)).toEqual([])
})

// Revert walk: a line written before kinds is an ask; an act is its own event, which no reader of what is asked meets.
test('an asked line with no kind is an ask; an acted line is never open and never expires', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const { kind: _, ...old } = asked
  const act = { event: 'acted', id: 'aaaaaaaaaa', session: 'sloth', thread: 't1', messageId: 'card-1', did: 'Refunded $20', rule: 'refund under $50', at: asked.at }
  writeFileSync(join(dir, DECISIONS_LOG), [old, act].map(e => '\n' + JSON.stringify(e)).join(''))
  expect(openDecisions(readLog(dir), live).map(a => a.id)).toEqual([asked.id])
  expect(expireDue(dir, Date.parse('2027-12-13T00:00:00Z'))).toEqual([])
  expect(decideDecisionClick(`decision:${asked.id}:a`, '100', ['100'], logOf(dir), false, live, NOW)).toMatchObject({ kind: 'answer' })
})

test('the decisions list ends with the measures footer', async () => {
  const { handleDecisionsIntercept } = await import('../../app/commands/decisions.js')
  const act = (id: string, extra = {}) => ({ event: 'acted', id, session: 'sloth', thread: 't9', messageId: 'c', did: 'x', rule: 'r', at: asked.at, ...extra })
  const log = [asked, closed, act('a000000001'), act('a000000002'), { event: 'closed', id: 'a000000002', how: 'override', by: '100', evidence: { clickerId: '100', text: 'Override', at: asked.at }, at: asked.at }, act('a000000003', { breach: 'no' })]
  writeFileSync(join(STATE_DIR, DECISIONS_LOG), log.map(e => '\n' + JSON.stringify(e)).join(''))
  const sent: string[] = []
  ;(gateway as any).send = async (c: string, t: string) => { sent.push(t); return { id: 'r', channelId: c } }
  await handleDecisionsIntercept({ channelId: 'c1', id: 'm' } as any, NOW)
  rmSync(join(STATE_DIR, DECISIONS_LOG))
  expect(sent.join('\n')).toBe('No decisions waiting on you.' + ['Last 7 days: 1 ask, 0 confirm-firsts, 3 acts; the 7 before: 0 asks, 0 confirm-firsts, 0 acts.', 'All time, guesses held: 0 of 1 ask, 1 of 3 acts; 1 of 4 in all (25%).',
    'All time, sessions guessed your pick by tap in 0 of 1 (0%).', 'All time, you overrode 1 of 3 acts (33%).', 'All time, 1 act was outside your rules, so it should have been asked first.', 'All time, guesses held by rule: `r` 1 of 3.'].map(l => `\n_${l}_`).join(''))
})

// A gateway that cannot color a button or draw a time: the card names the pick and writes the time out in UTC, with how long until it.
const PLAIN = { clock: utcClock, colorsPick: false }
test('a confirm-first card is marked as a prepared act, its question bold, and it quotes the rule it cites with its file', () => {
  expect(decisionMessage({ ...asked, kind: 'confirm', rule: 'refund under $50', ruleFile: '/x/rotation.md' }, PLAIN)).toBe('☑️ **Start where?**\n📜 "refund under $50" (rotation.md)\nmy pick: decisions first')
  // A line written before the file was recorded quotes the rule alone.
  expect(decisionMessage({ ...asked, rule: 'refund under $50' }, PLAIN)).toBe('🧭 **Start where?**\n📜 "refund under $50"\nmy pick: decisions first')
  expect(decisionMessage(asked, { ...PLAIN, colorsPick: true })).toBe('🧭 **Start where?**')
})

test('a card\'s context is one bullet per line, and a single line stays a line', () => {
  expect(decisionMessage({ ...asked, context: 'Alert cleared 05:40Z\n- Errors at baseline for 10 min\n\n• No customer impact' }, PLAIN))
    .toBe('🧭 **Start where?**\n- Alert cleared 05:40Z\n- Errors at baseline for 10 min\n- No customer impact\nmy pick: decisions first')
  expect(decisionMessage({ ...asked, context: 'Errors at baseline' }, PLAIN)).toBe('🧭 **Start where?**\nErrors at baseline\nmy pick: decisions first')
  expect(decisionMessage({ did: 'Resolved INC-1', context: 'Alert cleared\nNo impact', rule: 'refund under $50', ruleFile: '/x/rotation.md' }, PLAIN))
    .toBe('⚡ **Done: Resolved INC-1**\n- Alert cleared\n- No impact\n📜 "refund under $50" (rotation.md)')
})

// A countdown written once would freeze while the card stays open for hours: only a gateway that draws it live shows one.
test('where the gateway draws no live countdown, the expiry is its clock time alone', () => {
  const at = new Date(NOW + 2 * 3_600_000)
  expect(decisionMessage({ ...asked, expiresAt: at.toISOString() }, PLAIN).split('\n').at(-1)).toBe('⏳ Expires 02:30 UTC')
  expect(decisionMessage({ ...asked, expiresAt: at.toISOString() }, { ...PLAIN, relative: () => 'LIVE' }).split('\n').at(-1)).toBe('⏳ Expires 02:30 UTC (LIVE)')
})

// The daily review reads this script's output: an act with no rule reads as the card does, never as "undefined".
test('the misses script names an act with no rule as on no rule', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify({ event: 'acted', id: 'a000000001', session: 'sloth', thread: 't1', messageId: 'c', did: 'Refunded $20', breach: 'it cites none of the operator\'s rules', at: asked.at }))
  const out = Bun.spawnSync([process.execPath, join(import.meta.dir, '../../scripts/decision-misses.ts'), dir]).stdout.toString()
  expect(out).toBe(`act a000000001 (${asked.at}, sloth): Refunded $20\n  on no rule; outside it: it cites none of the operator's rules\n`)
})

test('a withdrawal returns what it withdrew and names it in the thread; with nothing to withdraw it posts nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const act = { event: 'acted', id: 'aaaaaaaaaa', session: 'sloth', thread: 't1', messageId: 'card-1', did: 'Refunded $20', rule: 'r', at: asked.at }
  writeFileSync(join(dir, DECISIONS_LOG), [asked, act].map(e => '\n' + JSON.stringify(e)).join(''))
  const posted: string[] = []
  ;(gateway as any).isThreadId = () => true
  ;(gateway as any).edit = async (_c: string, id: string) => id
  ;(gateway as any).send = async (c: string, t: string) => { posted.push(`${c}: ${t}`); return { id: 'n', channelId: c } }
  expect(withdrawThread('t1', dir, NOW).map(d => d.id)).toEqual([asked.id, act.id])
  expect(withdrawThread('t1', dir, NOW)).toEqual([])
  await new Promise(r => setTimeout(r, 5))
  expect(posted).toEqual(['t1: Withdrawn with the kill: decision 0123456789 "Start where?"; act aaaaaaaaaa "Refunded $20".'])
})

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
  expect(decideWhyClick('decision:0123456789:why:never', '100', ['100'], [confirm])).toMatchObject({ kind: 'refuse' })
  expect(decideWhyClick('decision:0123456789:why:never', '200', ['100'], [confirm, closed])).toMatchObject({ kind: 'refuse', text: expect.stringContaining('operator') })
  expect(decideWhyClick('decision:9999999999:why:never', '100', ['100'], [confirm, closed])).toMatchObject({ kind: 'refuse', text: expect.stringContaining('no record') })
  expect(decideWhyClick('decision:0123456789:why:sometimes', '100', ['100'], [confirm, closed])).toEqual({ kind: 'not-ours' })
  expect(decideDecisionClick('decision:0123456789:why:never', '100', ['100'], [confirm, closed], false, live, NOW)).toEqual({ kind: 'not-ours' })
  // A typed answer that misses offers no row: its words are in the thread.
  expect(decideWhyClick('decision:0123456789:why:other', '100', ['100'], [confirm, { ...closed, how: 'typed' }])).toMatchObject({ kind: 'refuse' })
  await decisionClick(click('decision:0123456789:b', false), dir, NOW)
  // The why row is on a card hydra redrew, so an edited card still takes it.
  await decisionClick(click('decision:0123456789:why:never'), dir, NOW)
  await decisionClick(click('decision:0123456789:why:once'), dir, NOW)
  spy.mockRestore()
  expect(seen).toEqual(['respond:Why, if it helps? [once never other]', 'clear:✅ You picked outcomes first (my pick was decisions first) / Why: Never this kind', 'respond:You already said why on this one. Nothing was recorded.'])
  expect(told.at(-1)).toBe('The operator said why your guess on decision 0123456789 missed: never do this kind without asking: next time ask first, with nothing done or prepared; a review of misses drafts the ask-only rule line')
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

// Review of #1206: the operator learns a why was lost only from this warning, so it is pinned.
test('a why the session cannot be told is said in the thread', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(dir, DECISIONS_LOG), [asked, { ...closed, offered: ['once', 'other'] }].map(e => '\n' + JSON.stringify(e)).join(''))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  operatorConfig()
  const posted: string[] = []
  ;(gateway as any).isThreadId = () => true
  ;(gateway as any).send = async (c: string, t: string) => { posted.push(t); return { id: 'w', channelId: c } }
  spyOn(targets, 'toThread').mockImplementation(async () => ({ ok: false, exit: 3, reason: 'gone' }) as any)
  const click = { userId: '100', customId: `decision:${asked.id}:why:other`, messageContent: 'card', edited: async () => true, respond: async () => {}, clearButtons: async () => {} } as unknown as ButtonClick
  await decisionClick(click, dir, NOW)
  expect(posted).toEqual([`⚠️ sloth could not be told why decision ${asked.id} missed: gone`])
})

// Review of #1206: "Not this time" speaks of the operator's preference, not of the rule. An act outside its rule stays on the list a
// review reads after it, with its once, so the rule violation is still printed; an act inside its rule leaves.
test('a one-off takes an overridden act off the review list only when the act was inside its rule', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const act = (id: string, extra = {}) => ({ event: 'acted', id, session: 'sloth', thread: 't1', messageId: 'c', did: 'x', rule: 'refund under $50', at: asked.at, ...extra })
  const over = (id: string) => ({ event: 'closed', id, how: 'override', by: '100', evidence: { clickerId: '100', text: 'Override', at: closed.at }, at: closed.at, offered: ['once', 'never', 'other'] })
  const once = (id: string) => ({ event: 'why', id, why: 'once', by: '100', at: closed.at })
  const log = [act('a000000001'), over('a000000001'), once('a000000001'), act('a000000002', { breach: 'the rule is for under $50' }), over('a000000002'), once('a000000002')]
  writeFileSync(join(dir, DECISIONS_LOG), log.map(e => '\n' + JSON.stringify(e)).join(''))
  expect(unreviewedMisses(dir).map(m => [m.decision.id, m.why])).toEqual([['a000000002', 'once']])
})

// Guards (review of #1206): a miss closed before the row existed counted as a card that asked, so the footer read "1 of 42"; and a why
// value from a newer build gave NaN in the measures.
test('only a close whose line records the row offered counts as asking why, and a why this build does not know counts nowhere', () => {
  const old = { ...asked, id: 'cccccccccc' }
  const log = [asked, { ...closed, offered: ['once', 'other'] }, old, { ...closed, id: old.id },
    { event: 'why', id: asked.id, why: 'someday', by: '100', at: closed.at }] as unknown as Entry[]
  expect(whyRow(closedLine(log, old.id))).toEqual([])
  expect(whyRow({ ...closed, offered: ['once', 'someday'] } as unknown as Closed)).toEqual(['once'])
  expect(decisionMeasures(log, NOW)).toMatchObject({ why: { once: 0, never: 0, other: 0 }, whyAsked: 1 })
  expect(Object.values(decisionMeasures(log, NOW).why).every(Number.isFinite)).toBe(true)
  expect(decideWhyClick(`decision:${old.id}:why:other`, '100', ['100'], log)).toMatchObject({ kind: 'refuse', text: expect.stringContaining('no longer has a miss') })
  expect(decideWhyClick('decision:0123456789:why:someday', '100', ['100'], log)).toEqual({ kind: 'not-ours' })
})

test('an ask, which already asked, offers no "Never this kind"; a void or a later answer takes the row back, and a why said before a change no longer counts', async () => {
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
  expect(decideWhyClick('decision:0123456789:why:never', '100', ['100'], readLog(dir))).toMatchObject({ kind: 'refuse' })
  // Said why, then the operator typed another option that also misses: the why was of the old choice, so it no longer counts.
  await decisionClick(click('decision:0123456789:why:other'), dir, NOW)
  appendFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify({ event: 'closed', id: asked.id, how: 'typed', choice: 'none', by: '100', evidence: { operatorMessageId: 'm2', text: 'neither', at: new Date(NOW + 60_000).toISOString() }, at: new Date(NOW + 60_000).toISOString() }))
  expect(unreviewedMisses(dir).map(m => m.why)).toEqual([undefined])
  // The session voids it: a why tap on the old row, through the real route, is refused.
  const voided = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(voided, DECISIONS_LOG), '\n' + JSON.stringify(asked))
  await decisionClick(click('decision:0123456789:b', false), voided, NOW)
  voidDecision('s1', { id: asked.id, why: 'moved on' }, voided)
  await decisionClick(click('decision:0123456789:why:other'), voided, NOW)
  spy.mockRestore()
  expect(seen.at(-1)).toBe('This decision no longer has a miss to explain. Nothing was recorded.')
  expect(logOf(voided).filter(e => e.event === 'why')).toEqual([])
})
