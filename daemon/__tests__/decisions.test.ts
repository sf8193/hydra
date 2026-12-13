// A decision is answered once, only by the operator's click, and the log alone says whether it is open (it survives a restart).
import { expect, test } from 'bun:test'
import { decideDecisionClick, type Asked, type Answered } from '../../app/decisions.js'

const asked: Asked = { event: 'asked', id: '0123456789', session: 'sloth', thread: 't1', question: 'Start where?', options: ['decisions first', 'outcomes first'], pick: 'a', at: '2026-12-13T00:00:00Z' }
const answered: Answered = { event: 'answered', id: '0123456789', choice: 'b', by: '100', at: '2026-12-13T00:01:00Z' }

test('the operator answers an open decision; anyone else, a second click, an unknown id or another feature\'s button does not', () => {
  expect(decideDecisionClick('decision:0123456789:b', '100', ['100'], [asked])).toEqual({ kind: 'answer', asked, choice: 'b' })
  expect(decideDecisionClick('decision:0123456789:b', '300', ['100'], [asked]).kind).toBe('refuse')
  expect(decideDecisionClick('decision:0123456789:a', '100', ['100'], [asked, answered]).kind).toBe('refuse')
  expect(decideDecisionClick('decision:ffffffffff:a', '100', ['100'], [asked]).kind).toBe('refuse')
  expect(decideDecisionClick('cfgprop:approve:0123456789', '100', ['100'], [asked]).kind).toBe('not-ours')
})
