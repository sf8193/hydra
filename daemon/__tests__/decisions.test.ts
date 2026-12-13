// A decision is answered once, only by the operator's click, and the log alone says whether it is closed (it survives a restart).
import { afterEach, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { answerDecision, askDecision, bindDecisionWithdrawals, decideDecisionClick, decisionClick, withdrawThread } from '../../app/decisions.js'
import { emit } from '../../infra/event-bus.js'
import { DECISIONS_LOG, closedLine, openDecisions, pickHits, unreviewedMisses, type Asked, type Closed } from '../../infra/decision-log.js'
import { STATE_DIR, gateway } from '../../infra/config.js'
import { safeSend } from '../../infra/util.js'
import { registry } from '../../sessions/registry.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import type { HydraConfig } from '../../config/types.js'
import type { ButtonClick } from '../../gateways/gateway.js'

const asked: Asked = { event: 'asked', id: '0123456789', session: 'sloth', thread: 't1', messageId: 'm1', question: 'Start where?', options: ['decisions first', 'outcomes first'], pick: 'a', at: '2026-12-13T00:00:00Z' }
const live = () => true
const closed: Closed = { event: 'closed', id: '0123456789', how: 'tap', choice: 'b', by: '100', evidence: { clickerId: '100', text: 'outcomes first', at: '2026-12-13T00:01:00Z' }, at: '2026-12-13T00:01:00Z' }

test('the operator answers an open decision; anyone else, a second click, an unknown id or another feature\'s button does not', () => {
  expect(decideDecisionClick('decision:0123456789:b', '100', ['100'], [asked], false, live)).toEqual({ kind: 'answer', asked, choice: 'b' })
  expect(decideDecisionClick('decision:0123456789:b', '300', ['100'], [asked], false, live).kind).toBe('refuse')
  expect(decideDecisionClick('decision:0123456789:a', '100', ['100'], [asked, closed], false, live).kind).toBe('refuse')
  expect(decideDecisionClick('decision:ffffffffff:a', '100', ['100'], [asked], false, live).kind).toBe('refuse')
  expect(decideDecisionClick('cfgprop:approve:0123456789', '100', ['100'], [asked], false, live).kind).toBe('not-ours')
  // Regression: the asking session could edit its card's options before the tap; an edited card, or one the platform can't vouch for, is refused.
  expect(decideDecisionClick('decision:0123456789:b', '100', ['100'], [asked], true, live).kind).toBe('refuse')
  expect(decideDecisionClick('decision:0123456789:b', '100', ['100'], [asked], undefined, live).kind).toBe('refuse')
  expect(decideDecisionClick('decision:0123456789:b', '100', ['100'], [asked], false, () => false).kind).toBe('refuse')
})

test('the open list leaves out closed decisions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const b = { ...asked, id: 'bbbbbbbbbb' }
  writeFileSync(join(dir, DECISIONS_LOG), [asked, b, closed].map(e => JSON.stringify(e) + '\n').join(''))
  expect(openDecisions(dir, live)).toEqual([b])
  // Regression: a thread whose session was killed (or deleted by hand) kept showing its decisions as waiting.
  expect(openDecisions(dir, () => false)).toEqual([])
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
  expect(unreviewedMisses(dir).map(m => m.asked.id)).toEqual([asked.id])
})

const orig = { send: gateway.send, edit: gateway.edit, isThreadId: gateway.isThreadId, maxMessageLength: gateway.maxMessageLength, fetchMessageById: gateway.fetchMessageById }
afterEach(() => { Object.assign(gateway, orig); for (const s of ['s1', 's2', 's3']) registry.delete(s); for (const t of ['t1', 't2', 't3']) registry.deleteThread(t); _setHydraConfigForTesting(undefined) })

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
  await askDecision('s1', { question: 'Q?', options: ['x', full], pick: 'b', rule: 'keep it simple' }, dir)
  expect(buttons.map(b => [b.label, b.style])).toEqual([['x', 'secondary'], [full, 'success']])
  expect(card.split('\n').at(-1)).toBe(`[my pick: ${full}]`)
  const line = JSON.parse(readFileSync(join(dir, DECISIONS_LOG), 'utf8'))
  expect(line).toMatchObject({ event: 'asked', messageId: 'card-1', thread: 't1', pick: 'b', rule: 'keep it simple', options: ['x', full] })
})

// Regression: a click that wrote no closed line answered twice; an answer appended after a line a crash cut short was lost with it.
test('two clicks record one answer and refuse the second, after a cut-short line', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify(asked) + '\n{"event":"clo')
  registry.setThread('t1', 's1')
  _setHydraConfigForTesting({ operator: 'op', connectors: {}, gateways: {}, slackApps: {}, specialists: {}, places: {}, schedules: {}, rules: [],
    people: { op: { id: 'op', addresses: ['discord:100'], roles: [], name: 'op' } } } as HydraConfig)
  ;(gateway as any).isThreadId = () => true
  ;(gateway as any).send = async (c: string) => ({ id: 'x', channelId: c })
  const seen: string[] = []
  const click = { userId: '100', customId: 'decision:0123456789:b', messageContent: 'card', edited: async () => false,
    respond: async (t: string) => { seen.push(`respond:${t}`) }, clearButtons: async (t: string) => { seen.push(`clear:${t}`) } } as ButtonClick
  await decisionClick(click, dir)
  await decisionClick(click, dir)
  const lines = readFileSync(join(dir, DECISIONS_LOG), 'utf8').split('\n').filter(l => l.includes('"closed"'))
  expect(lines.length).toBe(1)
  expect(JSON.parse(lines[0])).toMatchObject({ how: 'tap', choice: 'b', by: '100', evidence: { clickerId: '100', text: 'outcomes first' } })
  expect(seen).toEqual(['clear:card\n✅ You picked outcomes first (my pick was decisions first)', 'respond:This decision is already answered. To change it, say so in the thread.'])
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
  expect(decideDecisionClick('decision:0123456789:a', '100', ['100'], log, false, live).kind).toBe('answer')
  expect(decideDecisionClick('decision:0123456789:a', '100', ['100'], log, true, live).kind).toBe('refuse')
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

// Regression: a build reading a log a later build wrote (after a revert) counted an unknown close (an expiry, a void) as an answered miss.
test('a close of a kind this build does not know closes the decision but is never an answer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const later = { event: 'closed', id: asked.id, how: 'expired', by: 'hydra', evidence: { text: 'expired', at: asked.at }, at: asked.at }
  writeFileSync(join(dir, DECISIONS_LOG), [asked, later].map(e => '\n' + JSON.stringify(e)).join(''))
  expect(openDecisions(dir, live)).toEqual([])
  expect(pickHits(dir)).toEqual({})
  expect(unreviewedMisses(dir)).toEqual([])
})
