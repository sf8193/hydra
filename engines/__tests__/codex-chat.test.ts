import { describe, expect, test } from 'bun:test'
import { codexChatFrom } from '../codex-chat.js'
import { chatOf } from '../../app/web-chat.js'

let second = 0
const event = (payload: object) => JSON.stringify({ timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, ++second)).toISOString(), type: 'event_msg', payload })
const item = (type: string, id: string, rest: object) => event({ type: 'item_completed', item: { type, id, ...rest } })
const sent = (id: string, text: string) => item('UserMessage', id, { content: [{ type: 'text', text }] })
const hydra = (id: string, tool: string, args: object, result = 'ok') => item('McpToolCall', id, { server: 'hydra', tool, arguments: args, status: 'completed', result: { content: [{ type: 'text', text: result }] } })
const turn = (...lines: string[]) => [event({ type: 'task_started' }), ...lines, event({ type: 'task_complete' })]

describe('a Codex rollout as a chat', () => {
  // Guards: hydra's own wording read as the operator's words, or the operator's words dropped with it.
  test('tells the operator, another session and hydra apart by how hydra wraps them', () => {
    const chat = codexChatFrom([
      sent('k', '<hydra-prompt>\nYou are nova, a spawned session. Topic: <request>x</request>\n</hydra-prompt>'),
      sent('s', '[system] ⚠️ Reply check: you did not reply'),
      sent('p', '[PR Feedback] **o/r#1** red\n\n---\n\nPull latest main'),
      sent('o', 'Look at this\n\n[attachments: /tmp/a.jpg]'),
      sent('m', '[question from moss · your thread shows: "x"] Ready?\nRespond via send_to_thread(target="moss", type="result", text="...").'),
    ], 'web-1')
    expect(chat.messages.map(m => [m.id, m.from, m.text, m.files])).toEqual([
      ['p', { who: 'operator' }, 'Pull latest main', []],
      ['o', { who: 'operator' }, 'Look at this', ['/tmp/a.jpg']],
      ['m', { who: 'other', name: 'moss' }, 'Ready?', []],
    ])
  })

  // Guards: the kickoff shown as the operator's words, or an unsent answer to its task lost.
  test('a kickoff is not a message, and the answer to its task is shown', () => {
    const chat = codexChatFrom(turn(sent('k', '<hydra-prompt>\nTopic: <request>date</request>\n</hydra-prompt>'), item('AgentMessage', 'z', { content: [{ text: 'CODEX-OK' }] })), 'web-1')
    expect(chat.messages.map(m => [m.id, m.unsent])).toEqual([['z', true]])
  })

  // Guards: a reply lost, an answer with no reply lost, or work shown without its steps.
  test('shows the reply, the steps before it, and a last answer that was never sent', () => {
    const chat = codexChatFrom([
      ...turn(
        sent('a', 'Run it'),
        item('CommandExecution', 'c', { command: ['/bin/zsh', '-lc', 'TOKEN=abc123 make test'], status: 'failed' }),
        hydra('r', 'reply', { chat_id: 'web-1', text: 'Red.', progress: { in_flight: 'fixing' } }, 'sent (id: web-9)'),
      ),
      ...turn(sent('b', 'And now?'), item('AgentMessage', 'z', { content: [{ type: 'Text', text: 'Green.' }] })),
    ], 'web-1')
    expect(chat.messages.map(m => [m.id, m.text, m.unsent])).toEqual([['a', 'Run it', undefined], ['web-9', 'Red.', undefined], ['b', 'And now?', undefined], ['z', 'Green.', true]])
    expect(chat.activity![0]!.did).toEqual(['TOKEN=… make test, failed'])
    expect(chat.said!.map(s => s.doing)).toEqual(['fixing'])
  })

  // Guards: a sent message shown twice, since the log knows it by another id.
  test('a sent message the log holds is shown once, under the id the page knows', () => {
    const lines = turn(sent('codex-id', 'hello'))
    const pending = new Map([['web-5', { id: 'web-5', at: '2026-01-01T00:00:00.000Z', from: { who: 'operator' as const }, text: 'hello', files: [] }]])
    const records = [{ sessionId: 's', tmuxName: 'nova', engine: 'codex' as const, codexThreadId: 't', startedAt: 0 }]
    const read = () => chatOf('web-1', records, () => ({ chat: () => codexChatFrom(lines, 'web-1') }), undefined, pending).messages.map(m => m.id)
    expect(read()).toEqual(['web-5'])
    expect(read()).toEqual(['web-5'])
  })
})
