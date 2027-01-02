// A decision is answered once, only by the operator's click or typed reply, and the log alone says whether it is closed (it survives a restart).
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { changeQuiet, readQuiet, unsnooze } from '../../infra/web-quiet.js'
import { answerDecision, askDecision, decideDecisionClick, decisionClick, decisionMessage, expireDue, startDecisionExpiry, voidDecision } from '../../app/decisions.js'
import * as targets from '../../app/targets.js'
import * as dashboard from '../../app/dashboard.js'
import { DECISIONS_LOG, closedLine, guessHeld, openDecisions, readLog, unreviewedMisses, type Closed } from '../../infra/decision-log.js'
import { STATE_DIR, gateway } from '../../infra/config.js'
import { safeSend } from '../../infra/util.js'
import { gatewayProfile, utcClock } from '../../shared/gateways/index.js'
import { registry } from '../../sessions/registry.js'
import { on } from '../../infra/event-bus.js'
import { openNeed } from '../../infra/home-status.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import type { HydraConfig } from '../../config/types.js'
import type { ButtonClick } from '../../gateways/gateway.js'
import { NOW, asked, closed, logOf, opMessage, operatorConfig } from './decision-fixtures.js'

const orig = { send: gateway.send, edit: gateway.edit, isThreadId: gateway.isThreadId, maxMessageLength: gateway.maxMessageLength, fetchMessageById: gateway.fetchMessageById, isConnected: gateway.isConnected }
// A spy a failed spec left in place (its own restore never ran) is undone here, so later specs do not fail for the wrong reason.
afterEach(() => { mock.restore(); Object.assign(gateway, orig); for (const s of ['s1', 's2', 's3']) registry.delete(s); for (const t of ['t1', 't2', 't3']) registry.deleteThread(t); _setHydraConfigForTesting(undefined) })

test('the operator answers an open decision; anyone else, a second click, an unknown id or another feature\'s button does not', () => {
  expect(decideDecisionClick('decision:0123456789:b', '100', ['100'], [asked], false, NOW)).toEqual({ kind: 'answer', asked, choice: 'b' })
  expect(decideDecisionClick('decision:0123456789:b', '300', ['100'], [asked], false, NOW).kind).toBe('refuse')
  expect(decideDecisionClick('decision:0123456789:a', '100', ['100'], [asked, closed], false, NOW).kind).toBe('refuse')
  expect(decideDecisionClick('decision:ffffffffff:a', '100', ['100'], [asked], false, NOW).kind).toBe('refuse')
  expect(decideDecisionClick('cfgprop:approve:0123456789', '100', ['100'], [asked], false, NOW).kind).toBe('not-ours')
  // Regression: the asking session could edit its card's options before the tap; an edited card, or one the platform can't vouch for, is refused.
  expect(decideDecisionClick('decision:0123456789:b', '100', ['100'], [asked], true, NOW).kind).toBe('refuse')
  expect(decideDecisionClick('decision:0123456789:b', '100', ['100'], [asked], undefined, NOW).kind).toBe('refuse')
  // The log alone decides: a thread with no session in it still takes the answer (it is queued for a revived session).
  expect(decideDecisionClick('decision:0123456789:b', '100', ['100'], [asked], false, NOW).kind).toBe('answer')
})

test('the open list leaves out closed decisions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const b = { ...asked, id: 'bbbbbbbbbb' }
  writeFileSync(join(dir, DECISIONS_LOG), [asked, b, closed].map(e => JSON.stringify(e) + '\n').join(''))
  expect(openDecisions(readLog(dir))).toEqual([b])
})

// Regression: writing before the post left a line for a card the operator never saw; a post that fails must leave no line.
test('the asked line is written only after the card posts, and carries the card\'s message id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  ;(gateway as any).isThreadId = () => true
  ;(gateway as any).send = async () => { throw new Error('down') }
  await expect(askDecision('s1', { question: 'Q?', options: ['x', 'y'], pick: 'a' }, dir)).rejects.toThrow('nothing is open')
  // An empty option is refused, not dropped: the letters, and the pick, follow the order the session gave.
  for (const options of [['', 'x', 'y'], ['x', ' ']]) await expect(askDecision('s1', { question: 'Q?', options, pick: 'a' }, dir)).rejects.toThrow('is empty')
  // Regression: an option longer than a button's label was cut on its button, so the operator tapped text they could not read whole.
  await expect(askDecision('s1', { question: 'Q?', options: ['x', 'y'.repeat(gatewayProfile(gateway.platform).maxButtonLabel + 1)], pick: 'a' }, dir)).rejects.toThrow('(b) is')
  // A card must keep room for its outcome line: one that would leave none is refused before it is posted.
  await expect(askDecision('s1', { question: 'Q'.repeat(gateway.maxMessageLength - 250), options: ['x', 'y'], pick: 'a' }, dir)).rejects.toThrow('one card holds')
  // An empty question posted a card reading "🧭 ****" with live buttons.
  for (const question of ['', '  \n ']) await expect(askDecision('s1', { question, options: ['x', 'y'], pick: 'a' }, dir)).rejects.toThrow('say the question')
  expect(() => readFileSync(join(dir, DECISIONS_LOG), 'utf8')).toThrow()
  let buttons: Array<{ label: string; style: string }> = []
  let card = ''
  ;(gateway as any).send = async (c: string, t: string, o: { buttons: typeof buttons }) => { card = t; buttons = o.buttons; return { id: 'card-1', channelId: c } }
  const full = 'y'.repeat(gatewayProfile(gateway.platform).maxButtonLabel)
  await askDecision('s1', { question: 'Q?', options: ['x', full], pick: 'b' }, dir)
  expect(buttons.map(b => [b.label, b.style])).toEqual([['x', 'secondary'], [full, 'success']])
  // This gateway colors the pick's button green, so the card does not name the pick again.
  expect(card).not.toContain('my pick')
  const line = JSON.parse(readFileSync(join(dir, DECISIONS_LOG), 'utf8'))
  expect(line).toMatchObject({ event: 'asked', messageId: 'card-1', thread: 't1', pick: 'b', options: ['x', full] })
})
// A restart while the card is being edited must not lose the answer: its notice is on disk before the card edit starts.
test('a tap\'s notice is held on disk before its card is edited', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify({ ...asked, expiresAt: '2099-01-01T00:00:00Z' }))
  operatorConfig()
  ;(gateway as any).isThreadId = () => true
  ;(gateway as any).send = async (c: string) => ({ id: 'x', channelId: c })
  let heldDuringEdit = ''
  const read = async () => { heldDuringEdit = readFileSync(join(dir, 'decision-notices.json'), 'utf8') }
  // Either card update: a miss keeps a row of whys (a respond), a hit takes the buttons off.
  const click = { userId: '100', customId: 'decision:0123456789:b', messageContent: 'card', edited: async () => false, respond: read, clearButtons: read } as unknown as ButtonClick
  await decisionClick(click, dir)
  expect(heldDuringEdit).toContain('The operator chose (b)')
})
// Regression: a click that wrote no closed line answered twice; an answer appended after a line a crash cut short was lost with it.
test('two clicks record one answer and refuse the second, after a cut-short line', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify({ ...asked, expiresAt: '2099-01-01T00:00:00Z' }) + '\n{"event":"clo')
  registry.setThread('t1', 's1')
  operatorConfig()
  ;(gateway as any).isThreadId = () => true
  ;(gateway as any).send = async (c: string) => ({ id: 'x', channelId: c })
  const seen: string[] = []
  const click = { userId: '100', customId: 'decision:0123456789:b', messageContent: 'card', edited: async () => false,
    // A card update (a refusal carries no buttons): a miss keeps a row of whys, so its update is a respond with buttons.
    respond: async (t: string, buttons?: unknown) => { if (buttons) await new Promise(r => setTimeout(r, 0)); seen.push(`${buttons ? 'clear' : 'respond'}:${t}`) },
    clearButtons: async (t: string) => { await new Promise(r => setTimeout(r, 0)); seen.push(`clear:${t}`) } } as ButtonClick
  // Both clicks arrive before either one's card update lands: the answer is recorded before that first await, so the second reads it.
  changeQuiet({ kind: 'snooze', askIds: ['0123456789', 'a-other'], until: Date.now() + 60_000 })
  await Promise.all([decisionClick(click, dir), decisionClick(click, dir)])
  // Closed, it is put off no more; nothing else comes back with it.
  expect(Object.keys(readQuiet().snoozedUntil)).toEqual(['a-other'])
  unsnooze(() => true)
  const lines = readFileSync(join(dir, DECISIONS_LOG), 'utf8').split('\n').filter(l => l.includes('"closed"'))
  expect(lines.length).toBe(1)
  expect(JSON.parse(lines[0])).toMatchObject({ how: 'tap', choice: 'b', by: '100', evidence: { clickerId: '100', text: 'outcomes first' } })
  // The closed card says what the operator chose and that it was not the session's pick; the second click is told it is answered.
  expect(seen).toContain('respond:This decision is already answered. To change it, say so in the thread.')
  expect(seen.filter(t => t.startsWith('clear:'))).toHaveLength(1)
  expect(seen.find(t => t.startsWith('clear:'))).toContain('You chose outcomes first (my pick was decisions first)')
  expect(seen).toHaveLength(2)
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
  registry.setThread('t1', 's1')
  operatorConfig()
  const msgs: Record<string, { authorId: string; content: string; at: string; byHand?: boolean }> = {
    app: { authorId: '100', content: 'b', at: '2026-12-13T00:02:00Z', byHand: false },
    early: { authorId: '100', content: 'a', at: '2026-12-12T23:59:00Z' }, guest: { authorId: '300', content: 'b', at: '2026-12-13T00:02:00Z' },
    first: { authorId: '100', content: '1b', at: '2026-12-13T00:02:00Z' }, second: { authorId: '100', content: 'actually none', at: '2026-12-13T00:03:00Z' },
  }
  ;(gateway as any).fetchMessageById = async (thread: string, id: string) => thread === 't1' && msgs[id]
    ? { id, authorId: msgs[id].authorId, byHand: msgs[id].byHand ?? true, authorUsername: 'x', content: msgs[id].content, attachmentCount: 0, createdAt: new Date(msgs[id].at) } : null
  const answer = (message_id: string, choice = 'b') => answerDecision('s1', { id: asked.id, choice, message_id }, dir)
  await expect(answer('early')).rejects.toThrow('before')
  await expect(answer('guest')).rejects.toThrow("not the operator's")
  // An app posted it under the operator's account.
  await expect(answer('app')).rejects.toThrow("not the operator's")
  await expect(answer('nope')).rejects.toThrow('no message')
  await expect(answer('first', 'e')).rejects.toThrow('choice is one of')
  const edits: string[] = []
  ;(gateway as any).edit = async (_c: string, id: string, text: string, opts: { clearButtons?: boolean }) => { edits.push(`${id}:${opts?.clearButtons}:${text.split('\n').at(-1)}`); return id }
  const said: string[] = []
  ;(gateway as any).send = async (c: string, text: string) => { said.push(text); return { id: 'e1', channelId: c } }
  expect(await answer('first')).toContain('recorded')
  // The operator sees the session's reading of their words, where they can correct it.
  expect(said.filter(t => t.startsWith('Recorded: B · '))).toHaveLength(1)
  expect(edits).toHaveLength(1)
  expect(edits[0]).toStartWith('m1:true:')
  expect(edits[0]).toContain('outcomes first')
  expect(await answer('second', 'none')).toContain('changed')
  await expect(answer('first')).rejects.toThrow('already has an answer')
  const c = closedLine(readFileSync(join(dir, DECISIONS_LOG), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)), asked.id)
  expect(c).toMatchObject({ how: 'typed', choice: 'none', by: '100', evidence: { operatorMessageId: 'second', text: 'actually none' } })
  registry.set('s2', { sessionId: 's2', tmuxName: 'other', threadId: 't2' } as any)
  registry.setThread('t2', 's2')
  await expect(answerDecision('s2', { id: asked.id, choice: 'a', message_id: 'first' }, dir)).rejects.toThrow('in your thread')
  registry.delete('s2')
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
  // Closed: no longer open, so the case and topic are free again.
  appendFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify({ ...closed, id: log[0].id }))
  await expect(ask('INC-1', 'refund')).resolves.toContain('posted')
  // A thread that lost its session keeps its decision open: only a close, an expiry or a void frees the case.
  registry.deleteThread('t1')
  registry.set('s3', { sessionId: 's3', tmuxName: 'heron', threadId: 't3' } as any)
  registry.setThread('t3', 's3')
  await expect(askDecision('s3', { question: 'Q?', options: ['x', 'y'], pick: 'a', case: 'INC-2', topic: 'refund' }, dir)).rejects.toThrow('already has an open decision')
})

test('an ask may carry a token and an expiry: the card says how long it waits, and a malformed or too long expiry is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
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
  expect(openDecisions(readLog(dir), Date.parse('2026-12-13T00:59:59Z')).map(a => a.id)).toEqual([due.id, later.id])
  expect(openDecisions(readLog(dir), Date.parse('2026-12-13T01:00:00Z')).map(a => a.id)).toEqual([later.id])
  expect(expireDue(dir, Date.parse('2026-12-13T01:00:00Z')).map(a => a.id)).toEqual([due.id])
  expect(expireDue(dir, Date.parse('2026-12-13T02:00:00Z'))).toEqual([])
  spy.mockRestore()
  expect(edits).toEqual([expect.stringMatching(/^m1:true:.*Expired/)])
  expect(told).toHaveLength(1)
  expect(told[0]).toContain(due.id)
  expect(told[0]).toContain('apply your own default')
  expect(told[0]).toContain('v7')
  const log = logOf(dir)
  expect(closedLine(log, due.id)).toMatchObject({ how: 'expired', by: 'hydra' })
  expect(openDecisions(readLog(dir), Date.parse('2026-12-13T02:00:00Z')).map(a => a.id)).toEqual([later.id])
  expect(decideDecisionClick(`decision:${due.id}:a`, '100', ['100'], log, false, NOW)).toMatchObject({ kind: 'refuse', text: expect.stringContaining('expired') })
  // A reply sent at or after the expiry answers nothing; one sent before it, recorded late, still outranks the expiry, and the session,
  // told to apply its default, is told the answer now stands.
  operatorConfig()
  ;(gateway as any).fetchMessageById = opMessage('2026-12-13T01:00:00Z')
  await expect(answerDecision('s1', { id: due.id, choice: 'b', message_id: 'late' }, dir)).rejects.toThrow('after decision')
  ;(gateway as any).fetchMessageById = opMessage('2026-12-13T00:59:59.999Z')
  const stands = await answerDecision('s1', { id: due.id, choice: 'b', message_id: 'in-time' }, dir)
  expect(stands).toContain('recorded: b (your token: v7)')
  expect(stands).toContain('this answer stands')
  expect(closedLine(logOf(dir), due.id)).toMatchObject({ how: 'typed', choice: 'b' })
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
  // The operator chose the session's pick: the card says so, and the session is told which option, when, and its token.
  expect(seen).toEqual([expect.stringContaining('You chose decisions first (my pick)')])
  expect(told).toHaveLength(1)
  for (const part of ['chose (a)', asked.id, 'decisions first', '2026-12-13T00:02:00.000Z', 'your token: v7']) expect(told[0]).toContain(part)
})
test('a card closed by hydra drops its expiry and shows only how it ended', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify({ ...asked, context: 'one fact', expiresAt: '2099-01-01T00:00:00Z' }))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  let text = ''
  ;(gateway as any).edit = async (_c: string, id: string, t: string) => { text = t; return id }
  voidDecision('s1', { id: asked.id, reason: 'moved on' }, dir)
  expect(text).toBe('🧭 **Start where?**\none fact\n🚫 Voided by sloth: moved on')
})
// The asker owns its case's state: when the case moved on, it voids the decision, and the void is final. What the operator had chosen
// still counts in the measures: a session cannot void away a miss.
test('the thread\'s session voids a decision, open or answered: final, the card says why, and an answer given before it still counts as a miss', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const answered = { ...asked, id: 'aaaaaaaaaa' }, expired = { ...asked, id: 'xxxxxxxxxx' }
  writeFileSync(join(dir, DECISIONS_LOG), [asked, answered, { ...closed, id: answered.id }, expired, { event: 'closed', id: expired.id, how: 'expired', by: 'hydra', evidence: { text: 'no answer', at: asked.at }, at: asked.at }].map(e => '\n' + JSON.stringify(e)).join(''))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  registry.set('s2', { sessionId: 's2', tmuxName: 'other', threadId: 't2' } as any)
  registry.setThread('t2', 's2')
  const edits: string[] = []
  ;(gateway as any).edit = async (_c: string, id: string, text: string) => { edits.push(text.split('\n').at(-1)!); return id }
  expect(() => voidDecision('s2', { id: asked.id, reason: 'moved on' }, dir)).toThrow('in your thread')
  expect(() => voidDecision('s1', { id: asked.id, reason: ' ' }, dir)).toThrow('say why')
  expect(() => voidDecision('s1', { id: expired.id, reason: 'moved on' }, dir)).toThrow('already closed (expired)')
  expect(voidDecision('s1', { id: asked.id, reason: 'the grant was revoked' }, dir)).toBe(`decision ${asked.id} voided`)
  expect(voidDecision('s1', { id: answered.id, reason: 'the customer withdrew' }, dir)).toContain("the operator's answer still counts in the measures")
  expect(edits[0]).toContain('the grant was revoked')
  expect(edits[1]).toContain('the operator had chosen outcomes first')
  expect(edits[1]).toContain('the customer withdrew')
  expect(() => voidDecision('s1', { id: asked.id, reason: 'again' }, dir)).toThrow('already closed (voided)')
  const log = logOf(dir)
  expect(closedLine(log, answered.id)).toMatchObject({ how: 'voided', by: 'sloth', evidence: { text: 'the customer withdrew' } })
  // The void closed it; the operator's tap against the pick is still a miss, in the rates and in what a review is offered.
  expect(guessHeld(log, answered)).toBe(false)
  expect(guessHeld(log, asked)).toBeUndefined()
  writeFileSync(join(dir, DECISIONS_LOG), log.map(e => '\n' + JSON.stringify(e)).join(''))
  expect(unreviewedMisses(dir).map(m => m.decision.id)).toEqual([answered.id])
  expect(openDecisions(readLog(dir))).toEqual([])
  expect(decideDecisionClick(`decision:${asked.id}:a`, '100', ['100'], log, false, NOW)).toMatchObject({ kind: 'refuse', text: expect.stringContaining('voided') })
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
  expect(decideDecisionClick(`decision:${due.id}:a`, '100', ['100'], [due], false, Date.parse('2026-12-13T00:09:59Z')).kind).toBe('answer')
  expect(decideDecisionClick(`decision:${due.id}:a`, '100', ['100'], [due], false, Date.parse('2026-12-13T00:10:00Z'))).toMatchObject({ kind: 'refuse', text: expect.stringContaining('expired') })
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
test('an expiry is queued for the thread whether or not a session is there now; a notice that cannot be delivered is posted in the thread', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const due = { ...asked, expiresAt: '2026-12-13T00:10:00Z' }
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify(due))
  ;(gateway as any).edit = async (_c: string, id: string) => id
  const told: string[] = []
  const queued: unknown[] = []
  const spy = spyOn(targets, 'toThread').mockImplementation(async (_t: string, text: string, o: unknown) => { told.push(text); queued.push(o); return { ok: true } as any })
  expireDue(dir, NOW)
  // No session in t1: the notice is still sent, queued, so a revived session hears it.
  expect(told.length).toBe(1)
  expect(queued[0]).toMatchObject({ queue: true })
  expect(closedLine(logOf(dir), due.id)).toMatchObject({ how: 'expired' })
  told.length = 0
  spy.mockImplementation(async (_t: string, text: string) => { told.push(text); return { ok: false, failure: { kind: 'gone', reason: 'gone' } } })
  // With a session that cannot be told, the thread says so.
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify(due))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  const posted: string[] = []
  ;(gateway as any).isThreadId = () => true
  ;(gateway as any).send = async (c: string, t: string) => { posted.push(t); return { id: 'w', channelId: c } }
  expireDue(dir, NOW)
  for (let i = 0; i < 200 && posted.length < 1; i++) await new Promise(r => setTimeout(r, 5))   // until the notice's chain has posted, not a fixed wait
  spy.mockRestore()
  expect(told.length).toBe(1)
  expect(posted).toEqual([`⚠️ sloth could not be told that decision ${due.id} expired: gone. It is held and delivered when a session in this thread can take it.`])
})

test('a void\'s reason is shown on the card, so one too long for the card\'s outcome line is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify(asked))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  expect(() => voidDecision('s1', { id: asked.id, reason: 'x'.repeat(151) }, dir)).toThrow('keep it to 150')
  ;(gateway as any).edit = async (_c: string, id: string) => id
  expect(voidDecision('s1', { id: asked.id, reason: 'x'.repeat(150) }, dir)).toContain('voided')
})
// Regression: a build reading a log a later build wrote (after a revert) counted an unknown close as an answered miss.
test('a tap on a closed decision is told by how it closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const refused = (close: object) => {
    writeFileSync(join(dir, DECISIONS_LOG), [asked, { ...closed, id: asked.id, ...close }].map(e => '\n' + JSON.stringify(e)).join(''))
    return decideDecisionClick(`decision:${asked.id}:a`, '100', ['100'], logOf(dir), false, NOW)
  }
  expect(refused({})).toEqual({ kind: 'refuse', text: 'This decision is already answered. To change it, say so in the thread.' })
  expect(refused({ how: 'typed' })).toMatchObject({ kind: 'refuse', text: expect.stringContaining('already answered') })
  expect(refused({ how: 'expired', by: 'hydra' })).toMatchObject({ kind: 'refuse', text: expect.stringContaining('expired unanswered') })
  expect(refused({ how: 'voided', by: 'sloth' })).toMatchObject({ kind: 'refuse', text: expect.stringContaining('voided') })
  // Which close counts does not depend on line order: an answer written after an expiry still wins.
  const expired = { event: 'closed', id: asked.id, how: 'expired', by: 'hydra', evidence: { text: 'no answer', at: asked.at }, at: asked.at }
  writeFileSync(join(dir, DECISIONS_LOG), [asked, expired, { ...closed, id: asked.id }].map(e => '\n' + JSON.stringify(e)).join(''))
  expect(closedLine(logOf(dir), asked.id)?.how).toBe('tap')
})
// A countdown written once would freeze while the card stays open for hours: only a gateway that draws it live shows one.
test('where the gateway draws no live countdown, the expiry is its clock time alone', () => {
  const at = new Date(NOW + 2 * 3_600_000)
  expect(decisionMessage({ ...asked, expiresAt: at.toISOString() }, PLAIN).split('\n').at(-1)).toBe('⏳ Expires 02:30 UTC')
  expect(decisionMessage({ ...asked, expiresAt: at.toISOString() }, { ...PLAIN, relative: () => 'LIVE' }).split('\n').at(-1)).toBe('⏳ Expires 02:30 UTC (LIVE)')
})

// A gateway that cannot draw a time: the card writes it out in UTC.
const PLAIN = { clock: utcClock }
// The ask card, as the operator reads it: one golden. Its other tests pin the facts, not the words.
test('an ask card: the question in bold, its context as bullets (a single line stays a line), the pick is its green button, not text', () => {
  expect(decisionMessage({ ...asked, context: 'Alert cleared 05:40Z\n- Errors at baseline for 10 min\n\n• No customer impact' }, PLAIN))
    .toBe('🧭 **Start where?**\n- Alert cleared 05:40Z\n- Errors at baseline for 10 min\n- No customer impact')
  expect(decisionMessage({ ...asked, context: 'Errors at baseline' }, PLAIN)).toBe('🧭 **Start where?**\nErrors at baseline')
  expect(decisionMessage(asked, PLAIN)).toBe('🧭 **Start where?**')
})

// The why row's id is matched once, in decideWhyClick, and before the log is read: every other feature's tap passes through it, and none of
// them may pay for, or fail on, a parse of the whole decision log.
test('a tap on another feature\'s button is not answered, refused or recorded by the decision click path, and does not read the log', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  mkdirSync(join(dir, DECISIONS_LOG))   // a log that cannot be read: a read of it is an error on stderr
  const said: string[] = [], err: string[] = []
  const write = spyOn(process.stderr, 'write').mockImplementation(((t: string) => { err.push(String(t)); return true }) as any)
  const click = { userId: '100', customId: 'cfgprop:approve:0123456789', messageContent: 'card', edited: async () => false, respond: async (t: string) => { said.push(t) }, clearButtons: async () => { said.push('cleared') } } as unknown as ButtonClick
  try { await decisionClick(click, dir, NOW) } finally { write.mockRestore() }
  expect(said).toEqual([])
  expect(err).toEqual([])
})

// A board skips a refresh while a session's status key is unchanged, and a session already waiting on the operator keeps the same key:
// without its own refresh, a second card would show only at the periodic one.
test('a card opening or closing refreshes the published boards', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const refresh = spyOn(dashboard, 'refreshDashboard').mockImplementation(() => {})
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  registry.setThread('t1', 's1')
  ;(gateway as any).isThreadId = () => true
  ;(gateway as any).send = async (c: string) => ({ id: 'm1', channelId: c })
  await askDecision('s1', { question: 'Q?', options: ['x', 'y'], pick: 'a' }, dir)
  expect(refresh).toHaveBeenCalledTimes(1)
  const id = (readLog(dir).at(-1) as { id: string }).id
  voidDecision('s1', { id, reason: 'no longer needed' }, dir)
  expect(refresh).toHaveBeenCalledTimes(2)
})

// Regression: a tap closed the card but the `needs_you` line sent beside it stayed on the board until the session's turn ended.
test('a tap on the last open card ends the asking session\'s turn of "you"; with a card left, it stands', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const open = { ...asked, expiresAt: '2099-01-01T00:00:00Z' }
  writeFileSync(join(dir, DECISIONS_LOG), [open, { ...open, id: 'bbbbbbbbbb' }].map(e => JSON.stringify(e) + '\n').join(''))
  const info = { sessionId: 's1', tmuxName: 'sloth', threadId: 't1', progress: { inFlight: '', next: 'Decide', needsYou: ['Decide where to start.'], holder: 'you', at: 1 } } as any
  registry.set('s1', info)
  registry.setThread('t1', 's1')
  operatorConfig()
  ;(gateway as any).isThreadId = () => true
  spyOn(targets, 'toThread').mockImplementation(async () => ({ ok: true, status: 'delivered', sessionId: 's1', sessionName: 'sloth', threadId: 't1', revived: false }))
  const answered: unknown[] = [], cleared: string[] = [], replied: string[] = []
  const offs = [on('operator:replied', e => { replied.push(e.sessionId) }, 'test'), on('session:operator-answered', e => { answered.push(e.message) }, 'test'), on('session:need-answered', e => { cleared.push(e.sessionId) }, 'test')]
  const tap = (id: string, now = NOW) => decisionClick({ userId: '100', customId: `decision:${id}:a`, messageContent: 'card', edited: async () => false, respond: async () => {}, clearButtons: async () => {} } as unknown as ButtonClick, dir, now)
  try {
    await tap('0123456789')
    expect([openNeed(info), cleared]).toEqual([true, []])
    await tap('bbbbbbbbbb')
    // No message id on the answered turn: the Decisions page lists the tap from its card, never a second time from the progress log.
    expect([openNeed(info), cleared, answered]).toEqual([false, ['s1'], [undefined]])
    // Nor is it the operator's reply, which would close the questions the session asked in words.
    expect(replied).toEqual([])
    // Regression: the tap also ended a merge ask it did not answer, and took its Merge button with it.
    appendFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify({ ...open, id: 'cccccccccc' }) + '\n')
    info.progress = { ...info.progress, at: NOW + 1, act: { verb: 'merge', via: 'pr' } }
    await tap('cccccccccc', NOW + 2)
    expect([openDecisions(readLog(dir), NOW + 2), openNeed(info)]).toEqual([[], true])
    // The act of the session's own next step is no reason to keep the card's line.
    appendFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify({ ...open, id: 'dddddddddd' }) + '\n')
    info.progress = { ...info.progress, holder: 'me', act: { verb: 'run', via: 'task' } }
    await tap('dddddddddd', NOW + 3)
    expect(openNeed(info)).toBe(false)
  } finally { for (const off of offs) off() }
})
