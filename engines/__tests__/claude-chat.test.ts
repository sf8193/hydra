import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { PROGRESS_IGNORED } from '../../shared/tool-args.js'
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
const read = (...lines: string[]) => chatFrom(lines, '9')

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
    expect(got.messages).toEqual([{ id: 'u1', at: AT, from: { who: 'other', name: 'otter', toSession: true }, text: 'hi', files: [] }])
  })

  // Guards: a failed or unfinished reply shown as sent.
  it('counts a reply, edit or delete only once it succeeded', () => {
    expect(read(call('a', 'reply', { text: 'sent' }), call('b', 'reply', { text: 'refused' })).messages).toEqual([])
    expect(read(call('a', 'reply', { text: 'sent' }), call('b', 'reply', { text: 'refused' }),
      result('a', 'sent 2 parts (ids: 5, 6)'), result('b', 'reply failed: no', true),
      call('c', 'edit_message', { message_id: '5', text: 'fixed' }), result('c', 'edited (id: 5)'),
      call('d', 'delete_message', { message_id: '4' }), result('d', 'deleted'),
      call('e', 'delete_message', { message_id: '5' }), result('e', 'delete_message failed: no', true))).toEqual({
      messages: [{ id: '5', at: AT, from: { who: 'session' }, text: 'sent', files: [] }],
      edits: [{ id: '5', text: 'fixed' }], deletes: ['4'],
    })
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
    expect(read(idle(operator, 'q'), say('n', 'let me look', 'tool_use'), say('a', 'the answer'), say('b', 'afterthought')).messages.slice(1))
      .toEqual([{ id: 'a', at: AT, from: { who: 'session' }, text: 'the answer', files: [], unsent: true, cut: 'b' }])
    expect(read(idle(operator, 'q'), stop, say('d', 'later turn')).messages).toHaveLength(1)
    expect(read(idle('message_id="2" user="bob" user_id="88"', 'q'), say('e', 'to a person')).messages).toHaveLength(2)
    expect(read(idle('message_id="" user="otter" user_id="session"', 'q'), say('f', 'to a session')).messages).toHaveLength(1)
    expect(read(idle(operator, 'q'), JSON.stringify({ ...JSON.parse(say('g', 'Login expired')), isApiErrorMessage: true })).messages).toHaveLength(1)
  })

  // Guards: what a turn says after its reply shown as an answer, or old status lines piling up; only a person's turn has one.
  it('keeps only the newest words said after a reply, as the latest status', () => {
    const say = (uuid: string) => JSON.stringify({ type: 'assistant', uuid, timestamp: AT, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: uuid }] } })
    const answered = (id: string, sent: string) => [idle(operator, 'q'), call(id, 'reply', { text: 'x' }), result(id, `sent (id: ${sent})`), say(`after-${sent}`)]
    expect(read(...answered('a', '5'), ...answered('b', '6')).messages.filter(m => m.latest).map(m => m.text)).toEqual(['after-6'])
    expect(read(...answered('a', '5'), idle(operator, 'next'), call('c', 'reply', { text: 'y' }), result('c', 'sent (id: 7)')).messages.filter(m => m.latest)).toEqual([])
    expect(read(call('d', 'reply', { text: 'x' }), result('d', 'sent (id: 8)'), say('unasked')).messages.filter(m => m.latest)).toEqual([])
  })

  // Guards: a later turn's text shown as the answer to a message an earlier turn left alone.
  it('stops owing an answer once a new turn starts', () => {
    const quiet = JSON.stringify({ type: 'assistant', uuid: 'q1', timestamp: AT, message: { stop_reason: 'end_turn', content: [{ type: 'thinking' }] } })
    const nudge = JSON.stringify({ type: 'user', message: { content: 'a timer fired' } })
    const say = JSON.stringify({ type: 'assistant', uuid: 'q2', timestamp: AT, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'timer report' }] } })
    expect(read(idle(operator, 'q'), quiet, nudge, say).messages.map(m => m.id)).toEqual(['1'])
  })

  // Guards: what main does for one chat listed as its work in another, progress hydra refused counted, or words that differ from the ones hydra keeps, which lists the step twice.
  it('takes progress only from the chat it was said in, and only what hydra took', () => {
    const progress = (in_flight: string) => ({ progress: { in_flight, next: '', needs_you: [], holder: 'me' } })
    const from = (chat: string, id: string) => idle(`message_id="${id}" user="ann" user_id="77" operator="true"`, 'go').replaceAll('chat_id=\\"9\\"', `chat_id=\\"${chat}\\"`)
    const lines = [
      from('9', '1'), call('a', 'set_progress', { chat_id: undefined, ...progress('mine, by the turn') }), result('a', 'ok'),
      call('b', 'reply', { text: 'x', ...progress('mine,\non two lines') }), result('b', 'sent (id: 5)'),
      call('c', 'reply', { text: 'x', ...progress('refused') }), result('c', 'no', true),
      call('g', 'reply', { text: 'x', ...progress('no holder') }), result('g', `sent (id: 8)\n${PROGRESS_IGNORED} holder is required`),
      call('d', 'reply', { text: 'x', progress: null }), result('d', 'sent (id: 6)'),
      from('8', '2'), call('e', 'set_progress', { chat_id: undefined, ...progress('theirs, by the turn') }), result('e', 'ok'),
      call('f', 'reply', { chat_id: '8', text: 'x', ...progress('theirs') }), result('f', 'sent (id: 7)'),
    ]
    for (const own of [true, false]) expect(chatFrom(lines, '9', own).said).toEqual([
      { at: Date.parse(AT), doing: 'mine, by the turn' }, { at: Date.parse(AT), doing: 'mine, on two lines' }])
  })

  // Guards: a half-written line read as a message, or the whole log dropped for it.
  it('reads the whole lines of a log', () => {
    const path = join(dir, 'log.jsonl')
    writeFileSync(path, idle(operator, 'é ☕') + '\n' + idle(operator, 'später').slice(0, 40))
    expect(readChat(path, '9')!.messages.map(m => m.text)).toEqual(['é ☕'])
    expect(readChat(join(dir, 'gone.jsonl'), '9')).toBeNull()
  })
})

// Guards: a turn that died on an API error left spinning, its reason never shown; or an old error outliving the turn after it.
it('a turn that ends on an API error says it stopped, until the session goes on', () => {
  const said = (text: string, isApiErrorMessage?: true) => JSON.stringify({ type: 'assistant', uuid: 'e', timestamp: AT, isApiErrorMessage, message: { content: [{ type: 'text', text }] } })
  expect(read(said('You\'ve hit your session limit · resets 3pm', true)).stopped).toEqual({ at: AT, error: { words: 'You\'ve hit your session limit · resets 3pm' } })
  expect(read(said('API Error', true), said('Back.')).stopped).toBeUndefined()
})

// Guards: main's chat quoting the error of a turn that was for another chat.
it('an API error belongs to the chat whose turn it ended', () => {
  const asked = (chat: string) => JSON.stringify({ type: 'user', uuid: chat, timestamp: AT, isMeta: true, origin, message: { content: tag(operator, 'hi').replace('chat_id="9"', `chat_id="${chat}"`) } })
  const failed = JSON.stringify({ type: 'assistant', uuid: 'e', timestamp: AT, isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'API Error' }] } })
  expect(read(asked('other'), failed).stopped).toBeUndefined()
  expect(read(asked('9'), failed).stopped).toBeDefined()
})

// Guards: an old error dated onto a later turn that left no line of its own.
it('a new message or an interrupt drops the error before it', () => {
  const failed = JSON.stringify({ type: 'assistant', uuid: 'e', timestamp: AT, isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'API Error' }] } })
  const interrupted = JSON.stringify({ type: 'user', uuid: 'i', timestamp: AT, message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } })
  expect(read(idle(operator, 'go'), failed).stopped).toBeDefined()
  expect(read(idle(operator, 'go'), failed, idle(operator, 'try again')).stopped).toBeUndefined()
  expect(read(idle(operator, 'go'), failed, interrupted).stopped).toBeUndefined()
})

// Guards: a woken session showing the last turn's error before its first line.
it('a wake-up drops the error before it', () => {
  const failed = JSON.stringify({ type: 'assistant', uuid: 'e', timestamp: AT, isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'API Error' }] } })
  const woken = JSON.stringify({ type: 'user', uuid: 'w', timestamp: AT, isMeta: true, message: { content: 'A task finished.' } })
  expect(read(idle(operator, 'go'), failed, woken).stopped).toBeUndefined()
})

// Guards: what a turn did on another session's or an event's news shown only as "Worked for"; a line for a timer's check, an interrupted or
// posted turn, or with the setting off; a timer's check taking away the line before it.
it('with [threads] latest_status, a woken turn that posted nothing leaves its closing words', () => {
  const peer = idle('message_id="" user="acorn" user_id="session"', '[progress from acorn] built')
  const event = JSON.stringify({ type: 'user', uuid: 'e1', isMeta: true, origin, message: { content: '<channel source="plugin:discord:discord" source="cli-deliver" initiator="sam">\nready\n</channel>' } })
  const say = (uuid: string) => JSON.stringify({ type: 'assistant', uuid, timestamp: AT, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: uuid }] } })
  const timer = JSON.stringify({ type: 'user', uuid: 't', timestamp: AT, isMeta: true, wakeupSource: 'schedule_wakeup', message: { content: 'check' } })
  const task = JSON.stringify({ type: 'user', uuid: 'k', timestamp: AT, origin: { kind: 'task-notification' }, message: { content: '<task-notification>done</task-notification>' } })
  const typed = JSON.stringify({ type: 'user', uuid: 'h', timestamp: AT, origin: { kind: 'human' }, message: { content: 'typed' } })
  const stop = JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } })
  const posted = [call('a', 'reply', { text: 'x' }), result('a', 'sent (id: 5)')]
  const latest = (lines: string[], wakes = true, own = true) => chatFrom(lines, '9', own, wakes).messages.filter(m => m.latest).map(m => m.text)
  for (const woke of [peer, event]) {
    expect(latest([woke, say('noted')])).toEqual(['noted'])
    expect(latest([woke, say('noted')], false)).toEqual([])
  }
  expect(latest([peer, say('one'), peer, say('two')])).toEqual(['two'])
  // Main talks in several chats: a delivery that names none is in no chat.
  expect(latest([event, say('noted')], true, false)).toEqual([])
  expect(latest([timer, say('checked')])).toEqual([])
  expect(latest([peer, say('built'), timer, say('checked')])).toEqual(['built'])
  expect(latest([peer, say('waiting'), task, say('green')])).toEqual(['green'])
  expect(latest([peer, say('built'), timer, say('checked'), task, say('still')])).toEqual(['built'])
  expect(latest([peer, say('built'), typed])).toEqual([])
  expect(latest([peer, call('v', 'advance', { content: 'x' }), result('v', 'advanced'), say('posted')])).toEqual([])
  expect(latest([peer, call('o', 'reply', { chat_id: '8', text: 'x' }), result('o', 'sent (id: 6)'), say('posted there')])).toEqual([])
  const reaction = midTurn('message_id="7" user="ann" user_id="77" reaction="x"', 'reacted')
  expect(latest([peer, say('built'), timer, reaction, say('checked')])).toEqual(['built'])
  const compact = JSON.stringify({ type: 'user', uuid: 'c', timestamp: AT, message: { content: '<command-name>/compact</command-name>' } })
  expect(latest([peer, say('built'), compact, task, say('green')])).toEqual(['green'])
  const failed = JSON.stringify({ ...JSON.parse(say('err')), isApiErrorMessage: true })
  expect(latest([peer, call('w', 'decision', {}), result('w', 'ok'), failed, peer, say('B')])).toEqual(['B'])
  expect(latest([peer, stop])).toEqual([])
  expect(latest([peer, ...posted, say('after')])).toEqual([])
  expect(latest([peer, say('old'), peer, ...posted])).toEqual([])
})
