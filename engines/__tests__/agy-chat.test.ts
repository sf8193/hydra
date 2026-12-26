import { describe, expect, test } from 'bun:test'
import { agyChatFrom } from '../agy-chat.js'
import { formatNotification } from '../../shared/constants.js'

let step = 0
const line = (type: string, rest: object) => JSON.stringify({ step_index: ++step, type, status: 'DONE', created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, step)).toISOString(), ...rest })
const asked = (text: string, meta: Record<string, string>) => line('USER_INPUT', { content: `<USER_REQUEST>\n${formatNotification(text, meta)}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n</ADDITIONAL_METADATA>` })

describe('an agy transcript as a chat', () => {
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
    expect(chat.messages.map(m => [m.id, m.from.who, m.text, m.latest])).toEqual([['m1', 'operator', 'Run it', undefined], ['web-9', 'session', 'Red.', undefined], ['agy-c-5', 'session', 'Replied.', true]])
    expect(chat.activity![0]!.did).toEqual(['Run the tests, failed'])
  })
})
