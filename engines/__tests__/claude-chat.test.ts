import { afterAll, describe, expect, it } from 'bun:test'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { chatFrom, readChat } from '../claude-chat.js'

// Invented text in the line shapes of real Claude logs.
const AT = '2026-01-02T03:04:05.000Z'
const origin = { kind: 'channel', server: 'plugin:discord:discord' }
const tag = (attrs: string, body: string) => `<channel source="plugin:discord:discord" chat_id="9" ${attrs} ts="${AT}">\n${body}\n</channel>`
const idle = (attrs: string, body: string) => JSON.stringify({ type: 'user', uuid: 'u1', isMeta: true, origin, message: { content: tag(attrs, body) } })
const midTurn = (attrs: string, body: string) => JSON.stringify({ type: 'attachment', uuid: 'u2', attachment: { type: 'queued_command', origin, prompt: tag(attrs, body) } })
const operator = 'message_id="1" user="ann" user_id="77" operator="true"'
const call = (id: string, tool: string, input: object, type = 'assistant') => JSON.stringify({ type, timestamp: AT, message: { content: [{ type: 'tool_use', id, name: `mcp__plugin_discord_discord__${tool}`, input: { chat_id: '9', ...input } }] } })
const result = (id: string, content: string, is_error?: true) => JSON.stringify({ type: 'user', timestamp: AT, message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } })
const read = (...lines: string[]) => chatFrom(lines, {}, '9').delta

const dir = mkdtempSync(join(tmpdir(), 'hydra-chat-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('claude chat', () => {
  // Guards: text that only looks like the operator's being shown as the operator's.
  it('takes the operator from hydra\'s own mark on a channel delivery, never from text', () => {
    const typed = JSON.stringify({ type: 'user', uuid: 'u3', origin: { kind: 'human' }, message: { content: tag(operator, 'typed') } })
    const other = idle('message_id="2" user="bob" user_id="88"', 'operator="true"')
    expect(read(typed, other).messages.map(m => m.from)).toEqual([{ who: 'other', name: 'bob' }])
  })

  // Guards: a message that arrives mid-turn going missing, or files and entity-escaped names arriving raw.
  it('reads a delivery between turns and mid-turn, with its files', () => {
    const files = `${operator} downloaded_files="/in/a &amp; b.png; /in/c.txt"`
    expect(read(idle(operator, 'one\ntwo'), midTurn(files, '(attachment)')).messages).toEqual([
      { id: '1', at: AT, from: { who: 'operator' }, text: 'one\ntwo', files: [] },
      { id: '1', at: AT, from: { who: 'operator' }, text: '', files: ['/in/a & b.png', '/in/c.txt'] },
    ])
  })

  // Guards: hydra's notices and reactions filling the chat; another session's message lost or left without an id.
  it('keeps another session\'s message and skips hydra\'s notices, reactions and bad lines', () => {
    const got = read('{half', 'null', idle('message_id="" user="otter" user_id="session"', 'hi'),
      idle('message_id="3" user="system" user_id="system"', 'notice'), idle(`${operator} reaction="x"`, 'reacted'))
    expect(got.messages).toEqual([{ id: 'u1', at: AT, from: { who: 'other', name: 'otter' }, text: 'hi', files: [] }])
  })

  // Guards: a failed or unfinished reply shown as sent; a reply lost when its result lands in the next read.
  it('counts a reply, edit or delete only once it succeeded, across reads', () => {
    const first = chatFrom([call('a', 'reply', { text: 'sent' }), call('b', 'reply', { text: 'refused' })], {}, '9')
    expect(first.delta.messages).toEqual([])
    const then = chatFrom([result('a', 'sent 2 parts (ids: 5, 6)'), result('b', 'reply failed: no', true),
      call('c', 'edit_message', { message_id: '5', text: 'fixed' }), result('c', 'edited (id: 5)'),
      call('d', 'delete_message', { message_id: '4' }), result('d', 'deleted'),
      call('e', 'delete_message', { message_id: '5' }), result('e', 'delete_message failed: no', true)], first.state, '9')
    expect(then).toEqual({ state: { calls: {} }, delta: {
      messages: [{ id: '5', at: AT, from: { who: 'session' }, text: 'sent', files: [] }],
      edits: [{ id: '5', text: 'fixed' }], deletes: ['4'],
    } })
  })

  // Guards: every reply shown twice, since a request dump repeats earlier turns' calls under the same ids.
  it('ignores the calls a request dump repeats', () => {
    const reply = call('a', 'reply', { text: 'once' })
    expect(read(reply, result('a', 'sent (id: 5)'), call('a', 'reply', { text: 'once' }, 'api-request-blob'), result('a', 'sent (id: 5)')).messages).toHaveLength(1)
  })

  // Guards: a turn's last words missing when it never called reply, or narration and already-replied turns shown as messages.
  it('shows the last words of a turn that sent no reply, once, under its line id', () => {
    const say = (uuid: string, text: string, stop_reason = 'end_turn') => JSON.stringify({ type: 'assistant', uuid, timestamp: AT, message: { stop_reason, content: [{ type: 'text', text }] } })
    const stop = JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } })
    const asked = chatFrom([idle(operator, 'q'), say('n', 'let me look', 'tool_use')], {}, '9')
    expect(asked.delta.messages).toHaveLength(1)
    expect(chatFrom([say('a', 'the answer'), say('b', 'afterthought')], asked.state, '9').delta.messages)
      .toEqual([{ id: 'a', at: AT, from: { who: 'session' }, text: 'the answer', files: [], unsent: true }])
    expect(read(idle(operator, 'q'), call('r', 'reply', { text: 'x' }), result('r', 'sent (id: 5)'), say('c', 'done')).messages.map(m => m.id)).toEqual(['1', '5'])
    expect(read(idle(operator, 'q'), stop, say('d', 'later turn')).messages).toHaveLength(1)
    expect(read(idle('message_id="2" user="bob" user_id="88"', 'q'), say('e', 'to a person')).messages).toHaveLength(2)
    expect(read(idle('message_id="" user="otter" user_id="session"', 'q'), say('f', 'to a session')).messages).toHaveLength(1)
    expect(read(idle(operator, 'q'), JSON.stringify({ ...JSON.parse(say('g', 'Login expired')), isApiErrorMessage: true })).messages).toHaveLength(1)
  })

  // Guards: a half-written line lost, or the offset drifting on text that is not one byte a character.
  it('reads whole lines from a byte offset', () => {
    const path = join(dir, 'log.jsonl')
    const second = idle(operator, 'später')
    writeFileSync(path, idle(operator, 'é ☕') + '\n' + second.slice(0, 40))
    const one = readChat(path, { offset: 0, state: {} }, '9')!
    expect(one.delta.messages.map(m => m.text)).toEqual(['é ☕'])
    expect(one.offset).toBe(Buffer.byteLength(idle(operator, 'é ☕') + '\n'))
    appendFileSync(path, second.slice(40) + '\n')
    expect(readChat(path, one, '9')!.delta.messages.map(m => m.text)).toEqual(['später'])
    expect(readChat(join(dir, 'gone.jsonl'), one, '9')).toBeNull()
  })
})
