// A decision is answered once, only by the operator's click, and the log alone says whether it is closed (it survives a restart).
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { answerDecision, askDecision, decideDecisionClick, decisionClick } from '../../app/decisions.js'
import { DECISIONS_LOG, closedLine, openDecisions, pickHits, unreviewedMisses, type Asked, type Closed } from '../../infra/decision-log.js'
import { gateway } from '../../infra/config.js'
import { safeSend } from '../../infra/util.js'
import { registry } from '../../sessions/registry.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import type { HydraConfig } from '../../config/types.js'
import type { ButtonClick } from '../../gateways/gateway.js'

const asked: Asked = { event: 'asked', id: '0123456789', session: 'sloth', thread: 't1', messageId: 'm1', question: 'Start where?', options: ['decisions first', 'outcomes first'], pick: 'a', at: '2026-12-13T00:00:00Z' }
const closed: Closed = { event: 'closed', id: '0123456789', how: 'tap', choice: 'b', by: '100', evidence: { clickerId: '100', text: 'outcomes first', at: '2026-12-13T00:01:00Z' }, at: '2026-12-13T00:01:00Z' }

test('the operator answers an open decision; anyone else, a second click, an unknown id or another feature\'s button does not', () => {
  expect(decideDecisionClick('decision:0123456789:b', '100', ['100'], [asked], false)).toEqual({ kind: 'answer', asked, choice: 'b' })
  expect(decideDecisionClick('decision:0123456789:b', '300', ['100'], [asked], false).kind).toBe('refuse')
  expect(decideDecisionClick('decision:0123456789:a', '100', ['100'], [asked, closed], false).kind).toBe('refuse')
  expect(decideDecisionClick('decision:ffffffffff:a', '100', ['100'], [asked], false).kind).toBe('refuse')
  expect(decideDecisionClick('cfgprop:approve:0123456789', '100', ['100'], [asked], false).kind).toBe('not-ours')
  // Regression: the asking session could edit its card's options before the tap; an edited card, or one the platform can't vouch for, is refused.
  expect(decideDecisionClick('decision:0123456789:b', '100', ['100'], [asked], true).kind).toBe('refuse')
  expect(decideDecisionClick('decision:0123456789:b', '100', ['100'], [asked], undefined).kind).toBe('refuse')
})

test('the open list leaves out closed decisions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const b = { ...asked, id: 'bbbbbbbbbb' }
  writeFileSync(join(dir, DECISIONS_LOG), [asked, b, closed].map(e => JSON.stringify(e) + '\n').join(''))
  expect(openDecisions(dir)).toEqual([b])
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

const orig = { send: gateway.send, isThreadId: gateway.isThreadId, maxMessageLength: gateway.maxMessageLength, fetchMessageById: gateway.fetchMessageById }
afterEach(() => { Object.assign(gateway, orig); registry.delete('s1'); _setHydraConfigForTesting(undefined) })

// Regression: writing before the post left a line for a card the operator never saw; a post that fails must leave no line.
test('the asked line is written only after the card posts, and carries the card\'s message id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  ;(gateway as any).isThreadId = () => true
  ;(gateway as any).send = async () => { throw new Error('down') }
  await expect(askDecision('s1', { question: 'Q?', options: ['x', 'y'], pick: 'a' }, dir)).rejects.toThrow('nothing is open')
  expect(() => readFileSync(join(dir, DECISIONS_LOG), 'utf8')).toThrow()
  ;(gateway as any).send = async (c: string) => ({ id: 'card-1', channelId: c })
  await askDecision('s1', { question: 'Q?', options: ['x', 'y'], pick: 'b', rule: 'keep it simple' }, dir)
  const line = JSON.parse(readFileSync(join(dir, DECISIONS_LOG), 'utf8'))
  expect(line).toMatchObject({ event: 'asked', messageId: 'card-1', thread: 't1', pick: 'b', rule: 'keep it simple' })
})

// Regression: a click that wrote no closed line answered twice; an answer appended after a line a crash cut short was lost with it.
test('two clicks record one answer and refuse the second, after a cut-short line', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify(asked) + '\n{"event":"clo')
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
  expect(seen).toEqual(['clear:card\n✅ <@100> picked (b)', 'respond:This decision is already answered. To change it, say so in the thread.'])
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
  expect(await answer('first')).toContain('recorded')
  expect(await answer('second', 'none')).toContain('changed')
  await expect(answer('first')).rejects.toThrow('already has an answer')
  const c = closedLine(readFileSync(join(dir, DECISIONS_LOG), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)), asked.id)
  expect(c).toMatchObject({ how: 'typed', choice: 'none', by: '100', evidence: { operatorMessageId: 'second', text: 'actually none' } })
  expect(pickHits(dir)).toEqual({ typed: { hits: 0, answered: 1 } })
  registry.set('s2', { sessionId: 's2', tmuxName: 'other', threadId: 't2' } as any)
  await expect(answerDecision('s2', { id: asked.id, choice: 'a', message_id: 'first' }, dir)).rejects.toThrow('in your thread')
  registry.delete('s2')
})
