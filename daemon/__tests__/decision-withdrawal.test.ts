// A thread's destroy (or the switch turned off) withdraws what hangs on it: its questions waiting on the operator and its standing acts. The log
// records each withdrawal and the card loses its buttons; a withdrawal is hydra's close, so an answer the operator gave outranks it. A kill of the
// session withdraws nothing: the cards stay open for the session that next takes the thread.
// (kill-decisions.test.ts: what holds a destroy, and what the killer is told.)
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { answerDecision, bindDecisionWithdrawals, decideDecisionClick, voidDecision, withdrawThread } from '../../app/decisions.js'
import { emit } from '../../infra/event-bus.js'
import { DECISIONS_LOG, closedLine, guessHeld, unreviewedMisses } from '../../infra/decision-log.js'
import { STATE_DIR, gateway } from '../../infra/config.js'
import { registry } from '../../sessions/registry.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import type { HydraConfig } from '../../config/types.js'
import { NOW, asked, closed, logOf, operatorConfig } from './decision-fixtures.js'

const orig = { send: gateway.send, edit: gateway.edit, isThreadId: gateway.isThreadId, maxMessageLength: gateway.maxMessageLength, fetchMessageById: gateway.fetchMessageById }
afterEach(() => { Object.assign(gateway, orig); for (const s of ['s1', 's2', 's3']) registry.delete(s); for (const t of ['t1', 't2', 't3']) registry.deleteThread(t); _setHydraConfigForTesting(undefined) })

// Regression: a killed session's cards kept live buttons, and a withdrawal counted as a guess the operator answered.
test('a withdrawal closes only its thread\'s open decisions, clears their buttons, and is not counted as an answer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const done = { ...asked, id: 'dddddddddd' }, elsewhere = { ...asked, id: 'eeeeeeeeee', thread: 't2' }
  writeFileSync(join(dir, DECISIONS_LOG), [asked, done, { ...closed, id: done.id }, elsewhere].map(e => '\n' + JSON.stringify(e)).join(''))
  const edits: Array<[string, string, unknown]> = []
  ;(gateway as any).edit = async (thread: string, id: string, _t: string, opts: unknown) => { edits.push([thread, id, opts]); return id }
  withdrawThread('t1', dir, NOW, 'off')
  const log = readFileSync(join(dir, DECISIONS_LOG), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  expect(log.filter(e => e.how === 'withdrawn').map(e => e.id)).toEqual([asked.id])
  expect(edits).toEqual([['t1', 'm1', { clearButtons: true, card: true }]])
  // One rule for tap and typed: an answer outranks a withdrawal. A cleared card reads as edited and is refused.
  expect(decideDecisionClick('decision:0123456789:a', '100', ['100'], log, false, NOW).kind).toBe('answer')
  expect(decideDecisionClick('decision:0123456789:a', '100', ['100'], log, true, NOW).kind).toBe('refuse')
})
// A kill, a handoff, a respawn or a crash ends a session and leaves its thread's decisions open (main kills a session to revive it); only the thread's destroy withdraws.
test('no end of a session withdraws, only the thread\'s destroy; an answer the operator gave before still counts after it', async () => {
  operatorConfig()
  writeFileSync(join(STATE_DIR, DECISIONS_LOG), '\n' + JSON.stringify(asked))
  ;(gateway as any).edit = async (_c: string, id: string) => id
  const off = bindDecisionWithdrawals()
  const death = (deliberate: boolean) => emit('session:death', { deliberate, sessionId: 's1', threadId: 't1', wasOwner: true, tmuxName: 'sloth' })
  death(false)
  expect(readFileSync(join(STATE_DIR, DECISIONS_LOG), 'utf8')).not.toContain('withdrawn')
  death(true)
  expect(readFileSync(join(STATE_DIR, DECISIONS_LOG), 'utf8')).not.toContain('withdrawn')   // a kill of the session: the card stays open
  emit('thread:destroyed', { threadId: 't1' })
  off()
  const log = () => readFileSync(join(STATE_DIR, DECISIONS_LOG), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  expect(closedLine(log(), asked.id)?.how).toBe('withdrawn')
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  operatorConfig()
  ;(gateway as any).fetchMessageById = async (_t: string, id: string) => ({ id, authorId: '100', authorUsername: 'x', content: 'b', attachmentCount: 0, createdAt: new Date('2026-12-13T00:00:30Z') })
  expect(await answerDecision('s1', { id: asked.id, choice: 'b', message_id: 'before-destroy' })).toContain('recorded')
  expect(closedLine(log(), asked.id)).toMatchObject({ how: 'typed', choice: 'b' })
  rmSync(join(STATE_DIR, DECISIONS_LOG))
})
// A withdrawal takes an act's Override off for good: no later session did the act, so none is told to reverse it. A breach stays a miss:
// it is a fact about what the session did, and the withdrawal does not undo it.
test('a withdrawn act takes no Override, even on a card whose edit failed; withdrawn, it is in no rate unless it was outside its rule', () => {
  const act = (id: string, extra = {}) => ({ event: 'acted', id, session: 'sloth', thread: 't1', messageId: 'c', did: 'x', rule: 'refund under $50', at: asked.at, ...extra }) as any
  const withdrawn = (id: string) => ({ event: 'closed', id, how: 'withdrawn', by: 'hydra', at: asked.at }) as any
  const log = [act('a000000001'), withdrawn('a000000001'), act('a000000002', { breach: 'no' }), withdrawn('a000000002')]
  expect(decideDecisionClick('decision:a000000001:override', '100', ['100'], log, false, NOW)).toMatchObject({ kind: 'refuse', text: expect.stringContaining('Override is off') })
  expect(guessHeld(log, log[0])).toBeUndefined()
  expect(guessHeld(log, log[2])).toBe(false)
})
test('a session cannot void an act; a withdrawn act loses its Override, stands, and is in no rate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'))
  const act = { event: 'acted', id: 'aaaaaaaaaa', session: 'sloth', thread: 't1', messageId: 'card-1', did: 'Refunded $20', rule: 'refund under $50', at: asked.at }
  writeFileSync(join(dir, DECISIONS_LOG), '\n' + JSON.stringify(act))
  registry.set('s1', { sessionId: 's1', tmuxName: 'sloth', threadId: 't1' } as any)
  expect(() => voidDecision('s1', { id: act.id, reason: 'moved on' }, dir)).toThrow('it stands until the operator overrides it')
  const edits: string[] = []
  ;(gateway as any).edit = async (_c: string, id: string, text: string) => { edits.push(text.split('\n').at(-1)!); return id }
  withdrawThread('t1', dir, NOW, 'off')
  expect(edits).toEqual([expect.stringContaining('Override is off')])
  expect(closedLine(logOf(dir), act.id)).toMatchObject({ how: 'withdrawn' })
  expect(unreviewedMisses(dir)).toEqual([])
})

test('a withdrawal returns what it withdrew and names it in the thread; with nothing left to withdraw it returns and posts nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const act = { event: 'acted', id: 'aaaaaaaaaa', session: 'sloth', thread: 't1', messageId: 'card-1', did: 'Refunded $20', rule: 'r', at: asked.at }
  writeFileSync(join(dir, DECISIONS_LOG), [asked, act].map(e => '\n' + JSON.stringify(e)).join(''))
  const posted: string[] = []
  ;(gateway as any).isThreadId = () => true
  ;(gateway as any).edit = async (_c: string, id: string) => id
  ;(gateway as any).send = async (c: string, t: string) => { posted.push(`${c}: ${t}`); return { id: 'n', channelId: c } }
  expect(withdrawThread('t1', dir, NOW, 'off').map(d => d.id)).toEqual([asked.id, act.id])
  expect(withdrawThread('t1', dir, NOW, 'off')).toEqual([])
  await new Promise(r => setTimeout(r, 5))
  expect(posted).toEqual(['t1: Withdrawn, decisions are turned off: decision 0123456789 "Start where?"; act aaaaaaaaaa "Refunded $20".'])
})
