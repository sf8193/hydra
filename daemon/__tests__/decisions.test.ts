// A decision is answered once, only by the operator's click, and the log alone says whether it is open (it survives a restart).
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DECISIONS_LOG, decideDecisionClick, openDecisions, type Asked, type Answered } from '../../app/decisions.js'

const asked: Asked = { event: 'asked', id: '0123456789', session: 'sloth', thread: 't1', question: 'Start where?', options: ['decisions first', 'outcomes first'], pick: 'a', at: '2026-12-13T00:00:00Z' }
const answered: Answered = { event: 'answered', id: '0123456789', choice: 'b', by: '100', at: '2026-12-13T00:01:00Z' }

test('the operator answers an open decision; anyone else, a second click, an unknown id or another feature\'s button does not', () => {
  expect(decideDecisionClick('decision:0123456789:b', '100', ['100'], [asked])).toEqual({ kind: 'answer', asked, choice: 'b' })
  expect(decideDecisionClick('decision:0123456789:b', '300', ['100'], [asked]).kind).toBe('refuse')
  expect(decideDecisionClick('decision:0123456789:a', '100', ['100'], [asked, answered]).kind).toBe('refuse')
  expect(decideDecisionClick('decision:ffffffffff:a', '100', ['100'], [asked]).kind).toBe('refuse')
  expect(decideDecisionClick('cfgprop:approve:0123456789', '100', ['100'], [asked]).kind).toBe('not-ours')
})

test('the open list leaves out answered and unposted decisions, and a line cut short by a crash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'))
  const b = { ...asked, id: 'bbbbbbbbbb' }, c = { ...asked, id: 'cccccccccc' }
  writeFileSync(join(dir, DECISIONS_LOG), [asked, b, c, answered, { event: 'unposted', id: c.id }].map(e => JSON.stringify(e)).join('\n') + '\n{"event":"answ')
  expect(openDecisions(dir)).toEqual([b])
  rmSync(dir, { recursive: true })
})
