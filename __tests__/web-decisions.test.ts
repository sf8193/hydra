import { describe, expect, test } from 'bun:test'
import { decisionsFrom } from '../app/web-decisions.js'
import { codexChatFrom } from '../engines/codex-chat.js'
import type { Entry } from '../infra/decision-log.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import type { ProgressEntry } from '../shared/progress-log.js'

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 10, minute)).toISOString()
const said = (minute: number, who: 'operator' | 'session', text: string): ChatMessage => ({ id: text, at: at(minute), from: { who }, text, files: [] })
/** The line written when a message at `to` ended a turn that asked `question` at `since`. */
const answered = (since: number, to: number, question: string): ProgressEntry =>
  ({ ts: at(to), session: 'otter', session_id: 's1', thread_id: 't1', key: 'otter', turn: true, answered: true, asks: [question], since: Date.parse(at(since)) })

describe('decisions', () => {
  // Guards against showing a later follow-up, words typed before the question, or the session's own.
  test('each question carries the message that answered it', async () => {
    const chat = [said(0, 'operator', 'start'), said(3, 'operator', 'Merge it'), said(4, 'session', 'ok'), said(6, 'operator', 'also rename it')]
    const { calls } = await decisionsFrom([answered(1, 5, 'Merge?'), answered(7, 8, 'Which clock?')], [], () => chat)
    expect(calls.map(c => [c.question, c.answer])).toEqual([['Merge?', 'Merge it']])
  })
  // Guards against an answer not yet in the log being remembered as none.
  test('words the log writes late still show', async () => {
    const found = new Map(), lines = [answered(1, 5, 'Merge?')]
    expect((await decisionsFrom(lines, [], () => [], found)).calls).toEqual([])
    expect((await decisionsFrom(lines, [], () => [said(4, 'operator', 'Merge it')], found)).calls.map(c => c.answer)).toEqual(['Merge it'])
  })
  // Guards against every Codex answer going missing: its log times a message after hydra marked it.
  test('a Codex answer logged just after the mark shows', async () => {
    const line = JSON.stringify({ timestamp: new Date(Date.parse(at(5)) + 2000).toISOString(), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: 'Merge it' }] } } })
    const { calls } = await decisionsFrom([answered(1, 5, 'Merge?')], [], thread => codexChatFrom([line], thread).messages)
    expect(calls.map(c => c.answer)).toEqual(['Merge it'])
  })
  // Guards against whatever was typed next showing as a decision.
  test('a turn that asked nothing decides nothing', async () => {
    expect((await decisionsFrom([answered(1, 5, 'Awaiting further instructions')], [], () => [said(5, 'operator', 'What is 2+2?')])).calls).toEqual([])
  })
  // Guards against a card's answer showing twice, or without its guess and rule.
  test('a card says its own answer, guess and rule once', async () => {
    const cards: Entry[] = [
      { event: 'asked', id: 'd1', session: 'otter', thread: 't1', messageId: 'm', at: at(1), question: 'Merge?', options: ['Yes', 'No'], pick: 'a', rule: 'green', ruleLine: 'Merge when green' },
      { event: 'closed', id: 'd1', how: 'typed', choice: 'b', by: 'u', at: at(5), evidence: { operatorMessageId: 'no', text: 'no', at: at(5) } },
    ]
    const out = await decisionsFrom([answered(1, 5, 'Merge?')], cards, () => [said(5, 'operator', 'no')])
    expect(out.calls.map(c => [c.answer, c.hit])).toEqual([['No', false]])
    expect(out.rules).toEqual([{ text: 'Merge when green', uses: 1 }])
  })
})
