import { describe, expect, test } from 'bun:test'
import { decisionsFrom } from '../app/web-decisions.js'
import type { Entry } from '../infra/decision-log.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import type { ProgressEntry } from '../shared/progress-log.js'

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 10, minute)).toISOString()
const turn = (minute: number, change: Partial<ProgressEntry>): ProgressEntry =>
  ({ ts: at(minute), session: 'otter', session_id: 's1', thread_id: 't1', key: 'otter', turn: true, ...change })
const said = (minute: number, who: 'operator' | 'session', text: string): ChatMessage => ({ id: text, at: at(minute), from: { who }, text, files: [] })
const asks = (minute: number, question: string) => turn(minute, { holder: { from: 'me', to: 'you' }, move: { to: question } })
const answers = (minute: number) => turn(minute, { answered: true, holder: { from: 'you' } })

describe('decisions', () => {
  // Guards against a question being paired with words typed before it was asked, or with the session's own.
  test('each answered question carries what the operator typed for it', () => {
    const chat = [said(0, 'operator', 'start'), said(2, 'session', 'reply'), said(5, 'operator', 'Merge it'), said(9, 'operator', 'Fake clock')]
    const { calls } = decisionsFrom([asks(1, 'Merge?'), answers(5), asks(8, 'Which clock?'), answers(9)], [], () => chat)
    expect(calls.map(c => [c.question, c.answer, c.hit])).toEqual([['Which clock?', 'Fake clock', undefined], ['Merge?', 'Merge it', undefined]])
  })
  // Guards against an invented answer when the chat no longer holds the words.
  test('a question whose answer cannot be read is left out', () => {
    expect(decisionsFrom([asks(1, 'Merge?'), answers(5)], [], () => [said(0, 'operator', 'start')]).calls).toEqual([])
  })
  // Guards against whatever was typed next showing as a decision.
  test('a turn that asked nothing decides nothing', () => {
    expect(decisionsFrom([asks(1, 'Awaiting further instructions'), answers(5)], [], () => [said(5, 'operator', 'What is 2+2?')]).calls).toEqual([])
  })
  // Guards against a card's answer showing twice, or without its guess and rule.
  test('a card says its own answer, guess and rule once', () => {
    const cards: Entry[] = [
      { event: 'asked', id: 'd1', session: 'otter', thread: 't1', messageId: 'm', at: at(1), question: 'Merge?', options: ['Yes', 'No'], pick: 'a', rule: 'Merge when green' },
      { event: 'closed', id: 'd1', how: 'typed', choice: 'b', by: 'u', at: at(5), evidence: { operatorMessageId: 'o', text: 'no', at: at(5) } },
    ]
    const out = decisionsFrom([asks(1, 'Merge?'), answers(5)], cards, () => [said(5, 'operator', 'no')])
    expect(out.calls.map(c => [c.answer, c.hit])).toEqual([['No', false]])
    expect(out.rules).toEqual([{ text: 'Merge when green', uses: 1 }])
  })
})
