import { describe, expect, test } from 'bun:test'
import { decisionsFrom } from '../app/web-decisions.js'
import { codexChatFrom } from '../engines/codex-chat.js'
import { markForCodex } from '../engines/codex-mark.js'
import type { Entry } from '../infra/decision-log.js'
import { on } from '../infra/event-bus.js'
import { markOperatorWrote } from '../infra/home-status.js'
import type { ChatMessage } from '../shared/chat-entry.js'
import type { ProgressEntry } from '../shared/progress-log.js'
import { discord } from '../shared/gateways/discord.js'

discord.drawsChats = true   // as web's entry: what only a page reads is kept

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 10, minute)).toISOString()
const said = (minute: number, who: 'operator' | 'session', text: string): ChatMessage => ({ id: text, at: at(minute), from: { who }, text, files: [] })
/** The line written when a message at `to` ended a turn that asked `question`. */
const answered = (to: number, question: string, message?: string): ProgressEntry =>
  ({ ts: at(to), session: 'otter', session_id: 's1', thread_id: 't1', key: 'otter', turn: true, answered: true, asks: [question], message })

describe('decisions', () => {
  // Guards against the answered line losing what was asked or which message answered, which empties the tab.
  test('marking an answer says what was asked and by which message', () => {
    const heard: unknown[] = []
    const off = on('session:operator-answered', e => { heard.push([e.asks, e.message]) }, 'test')
    markOperatorWrote({ sessionId: 's1', tmuxName: 'otter', threadId: 't1', progress: { next: 'Merge?', needsYou: [], holder: 'you', at: 1 } }, 2, { id: 'm1', sentAt: 2 })
    off()
    expect(heard).toEqual([[['Merge?'], 'm1']])
  })
  // Guards against showing a follow-up, or anything picked by time, in place of the message that answered.
  test('each question carries the message with its id, or nothing', async () => {
    const chat = [said(3, 'operator', 'Merge it'), said(4, 'operator', 'also rename it')]
    const { calls } = await decisionsFrom([answered(5, 'Merge?', 'Merge it'), answered(8, 'Which clock?', 'not logged yet'), answered(9, 'Ship?')], [], () => chat)
    expect(calls.map(c => [c.question, c.answer])).toEqual([['Merge?', 'Merge it']])
  })
  // Guards against an answer not yet in the log being remembered as none.
  test('words the log writes late still show', async () => {
    const found = new Map(), lines = [answered(5, 'Merge?', 'Merge it')]
    expect((await decisionsFrom(lines, [], () => [], found)).calls).toEqual([])
    expect((await decisionsFrom(lines, [], () => [said(4, 'operator', 'Merge it')], found)).calls.map(c => c.answer)).toEqual(['Merge it'])
  })
  // Guards against every Codex answer going missing: its rollout has ids of its own, so hydra's must come through the mark.
  test('a Codex answer is found by the id hydra delivered it with', async () => {
    const text = markForCodex('Merge it', { operator: 'true', message_id: 'm7', chat_id: 't1', ts: at(5) })
    const line = JSON.stringify({ timestamp: at(6), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text }] } } })
    const { calls } = await decisionsFrom([answered(5, 'Merge?', 'm7')], [], thread => codexChatFrom([line], thread).messages)
    expect(calls.map(c => c.answer)).toEqual(['Merge it'])
  })
  // Guards against whatever was typed next showing as a decision.
  test('a turn that asked nothing decides nothing', async () => {
    expect((await decisionsFrom([answered(5, 'Awaiting further instructions', 'What is 2+2?')], [], () => [said(5, 'operator', 'What is 2+2?')])).calls).toEqual([])
  })
  // Guards against a card's answer showing twice, or without its guess and rule.
  test('a card says its own answer, guess and rule once', async () => {
    const cards: Entry[] = [
      { event: 'asked', id: 'd1', session: 'otter', thread: 't1', messageId: 'm', at: at(1), question: 'Merge?', options: ['Yes', 'No'], pick: 'a', rule: 'green', ruleLine: 'Merge when green' },
      { event: 'closed', id: 'd1', how: 'typed', choice: 'b', by: 'u', at: at(5), evidence: { operatorMessageId: 'no', text: 'no', at: at(5) } },
    ]
    const out = await decisionsFrom([answered(5, 'Merge?', 'no')], cards, () => [said(5, 'operator', 'no')])
    expect(out.calls.map(c => [c.answer, c.hit])).toEqual([['no', false]])
    // Declined, so nothing was done on the rule.
    expect(out.rules).toEqual([])
    const agreed = cards.map(e => e.event === 'closed' ? { ...e, choice: 'a' } as Entry : e)
    expect((await decisionsFrom([], agreed, () => [])).rules).toEqual([{ text: 'Merge when green', uses: 1 }])
  })
})
