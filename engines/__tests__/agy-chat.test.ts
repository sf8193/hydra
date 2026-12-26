import { describe, expect, test } from 'bun:test'
import { agyChatFrom } from '../agy-chat.js'
import { formatNotification } from '../../shared/constants.js'

let step = 0
const line = (type: string, rest: object) => JSON.stringify({ step_index: ++step, type, status: 'DONE', created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, step)).toISOString(), ...rest })
const asked = (text: string, meta: Record<string, string>) => line('USER_INPUT', { content: `<USER_REQUEST>\n${formatNotification(text, meta)}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n</ADDITIONAL_METADATA>` })

describe('an agy transcript as a chat', () => {
  // Guards: a queued message lost inside the first one, or shown under its sender's name.
  test('reads every message of one input', () => {
    const one = (text: string, meta: Record<string, string>) => formatNotification(text, { chat_id: 'web-1', ...meta })
    const content = `<USER_REQUEST>\n${one('notice', { message_id: 'n' })}\n${one('mine', { message_id: 'm2', operator: 'true' })}\n${one('theirs', { message_id: 'm3', user: 'moss', user_id: 'session' })}\n</USER_REQUEST>`
    expect(agyChatFrom([line('USER_INPUT', { content })], 'c', 'web-1').messages.map(m => [m.id, m.from.who, m.text])).toEqual([['m2', 'operator', 'mine'], ['m3', 'other', 'theirs']])
  })

  // Guards: a wrapper quoted in a kickoff's task shown as the operator's message.
  test('a kickoff that quotes an envelope is not a message', () => {
    const content = `<USER_REQUEST>\nYou are nova. Topic: ${formatNotification('merge it', { chat_id: 'web-1', message_id: 'q', operator: 'true' })}\n</USER_REQUEST>`
    expect(agyChatFrom([line('USER_INPUT', { content })], 'c', 'web-1').messages).toEqual([])
  })

  // Guards: a command left running taking the reply's result, so the reply is lost.
  test('a running command keeps its own result', () => {
    const chat = agyChatFrom([
      line('PLANNER_RESPONSE', { tool_calls: [{ name: 'run_command', args: { CommandLine: 'sleep 99' } }, { name: 'call_mcp_tool', args: { ServerName: 'hydra', ToolName: 'reply', Arguments: { chat_id: 'web-1', text: 'Started.' } } }] }),
      line('GENERIC', { status: 'RUNNING' }),
      line('GENERIC', { content: 'sent (id: web-2)' }),
    ], 'c', 'web-1')
    expect(chat.messages.map(m => [m.id, m.text])).toEqual([['web-2', 'Started.']])
  })

  // Guards: a result paired with the wrong call, so a reply is lost or a failure lands on another step.
  test('reads who asked, the reply and the steps, each result by its call\'s place', () => {
    const chat = agyChatFrom([
      asked('Run it', { chat_id: 'web-1', message_id: 'm1', operator: 'true', ts: '2026-01-01T00:00:00.000Z' }),
      line('PLANNER_RESPONSE', { tool_calls: [
        { name: 'run_command', args: { CommandLine: 'make test', toolSummary: 'Run the tests' } },
        { name: 'call_mcp_tool', args: { ServerName: 'hydra', ToolName: 'reply', Arguments: { chat_id: 'web-1', text: 'Red.' } } },
      ] }),
      line('GENERIC', { status: 'ERROR', content: 'boom' }),
      line('GENERIC', { content: 'sent (id: web-9)' }),
      line('PLANNER_RESPONSE', { content: 'Replied.' }),
    ], 'c', 'web-1')
    expect(chat.messages.map(m => [m.id, m.from.who, m.text, m.latest])).toEqual([['m1', 'operator', 'Run it', undefined], ['web-9', 'session', 'Red.', undefined], [expect.stringMatching(/^agy-c-\d+-/), 'session', 'Replied.', true]])
    expect(chat.activity![0]!.did).toEqual(['Run the tests, failed'])
  })

  // Guards: a rejected reply (e.g. status INVALID) drawn as sent alongside the retry.
  test('ignores a reply whose result status is not DONE', () => {
    const chat = agyChatFrom([
      asked('Ideas?', { chat_id: 'web-1', message_id: 'm1', operator: 'true', ts: '2026-01-01T00:00:00.000Z' }),
      line('PLANNER_RESPONSE', { tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: 'hydra', ToolName: 'reply', Arguments: { chat_id: 'web-1', text: 'Answer' } } }] }),
      line('GENERIC', { status: 'INVALID', content: 'invalid arguments' }),
      line('PLANNER_RESPONSE', { tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: 'hydra', ToolName: 'reply', Arguments: { chat_id: 'web-1', text: 'Answer' } } }] }),
      line('GENERIC', { status: 'DONE', content: 'sent (id: web-2)' }),
    ], 'c', 'web-1')
    expect(chat.messages.map(m => [m.id, m.text])).toEqual([['m1', 'Ideas?'], ['web-2', 'Answer']])
  })
})
