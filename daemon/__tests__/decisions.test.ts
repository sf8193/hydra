// A decision is answered only by the operator, only while open, and its record alone says its state (it survives a restart).
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { decideDecisionClick, decisionMessage } from '../../app/decisions.js'
import { DECISIONS_FILE, openDecisions, pickHits, readDecisions, writeDecisions, type Decision } from '../../infra/decision-store.js'

const d: Decision = { id: '0123456789', session: 'sloth', thread: 't1', question: 'Start where?', options: ['decisions first', 'outcomes first'], pick: 'a', askedAt: '2026-12-13T00:00:00Z', state: 'open', answers: [] }

test('only the operator answers, and only an open decision', () => {
  expect(decideDecisionClick('b', '100', ['100'], d)).toEqual({ kind: 'answer', decision: d, choice: 'b' })
  expect(decideDecisionClick('b', '300', ['100'], d).kind).toBe('refuse')
  expect(decideDecisionClick('b', '100', ['100'], { ...d, state: 'answered' })).toEqual({ kind: 'refuse', text: 'This decision is already answered. To change it, say so in the thread.' })
  expect(decideDecisionClick('b', '100', ['100'], undefined).kind).toBe('refuse')
})

test('the open list is the open records oldest first, and the hit rate counts each decision\'s latest answer, split by tap and typed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const at = '2026-12-13T00:01:00Z'
  writeDecisions(dir, {
    late: { ...d, id: 'late', askedAt: '2026-12-13T02:00:00Z' },
    early: { ...d, id: 'early', askedAt: '2026-12-13T01:00:00Z' },
    hit: { ...d, id: 'hit', state: 'answered', answers: [{ choice: 'a', by: 'tap', userId: '100', at }] },
    revised: { ...d, id: 'revised', state: 'answered', answers: [{ choice: 'a', by: 'tap', userId: '100', at }, { choice: 'b', by: 'typed', userId: '100', at }] },
  })
  expect(openDecisions(dir).map(x => x.id)).toEqual(['early', 'late'])
  expect(pickHits(dir)).toEqual({ tap: { hits: 1, answered: 1 }, typed: { hits: 0, answered: 1 } })
  rmSync(dir, { recursive: true })
})

test('the card carries no id and lists the options above the buttons only when one is too long for its button', () => {
  expect(decisionMessage(d)).toBe('🧭 Start where?')
  expect(decisionMessage({ ...d, options: ['x'.repeat(200), 'short'] })).toContain(`(a) ${'x'.repeat(200)}\n(b) short`)
})

test('a decisions file that cannot be parsed throws instead of reading as empty, so no write can erase it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  writeFileSync(join(dir, DECISIONS_FILE), '{"cut short')
  expect(() => readDecisions(dir)).toThrow()
  expect(readDecisions(join(dir, 'missing'))).toEqual({})
  rmSync(dir, { recursive: true })
})
