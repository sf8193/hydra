import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { PROGRESS_IGNORED } from '../../shared/tool-args.js'
import { readTail } from '../../infra/usage.js'
import { chatFrom, CLOSING_TAIL_MAX_BYTES, readChat, readClosing } from '../claude-chat.js'
import { ClaudeEngine } from '../claude-engine.js'
import { wakeText } from '../../shared/waits.js'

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

  // Guards: the chat's live step going blank for a session that says what it is doing with `now` and no progress.
  it('takes what a session is doing from `now`', () => {
    const lines = [idle('message_id="1" user="ann" user_id="77" operator="true"', 'go'), call('a', 'reply', { text: 'x', now: 'running the specs', items: [] }), result('a', 'sent (id: 5)'), call('b', 'set_progress', { chat_id: undefined, now: null, items: [] }), result('b', 'ok')]
    expect(chatFrom(lines, '9').said).toEqual([{ at: Date.parse(AT), doing: 'running the specs' }])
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

// Guards: a chat moved here losing what was said under its old id, or an id that is neither getting in.
describe('a thread with former chat ids', () => {
  const line = (s: number, o: object) => JSON.stringify({ timestamp: `2026-01-02T03:04:0${s}.000Z`, ...o })
  const asked = (s: number, chat: string) => line(s, { type: 'user', uuid: `u${s}`, origin, message: { content: `<channel source="plugin:discord:discord" chat_id="${chat}" message_id="${chat}-q" ${operator.slice(15)} ts="2026-01-02T03:04:0${s}.000Z">\nq ${chat}\n</channel>` } })
  const does = (s: number, chat: string) => [
    line(s, { type: 'assistant', message: { content: [{ type: 'tool_use', id: `b${s}`, name: 'Bash', input: { description: `work ${chat}` } }] } }),
    line(s, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `b${s}`, content: '' }] } }),
    line(s, { type: 'assistant', message: { content: [{ type: 'tool_use', id: `p${s}`, name: 'mcp__plugin_discord_discord__set_progress', input: { progress: { in_flight: `on ${chat}` } } }] } }),
    line(s, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `p${s}`, content: 'ok' }] } }),
    line(s, { type: 'assistant', message: { content: [{ type: 'tool_use', id: `r${s}`, name: 'mcp__plugin_discord_discord__reply', input: { chat_id: chat, text: `a ${chat}` } }] } }),
    line(s, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `r${s}`, content: `sent (id: ${chat}-a)` }] } }),
  ]
  const chats = ['100', 'web-1', '200']
  const got = chatFrom(chats.flatMap((c, i) => [asked(i + 1, c), ...does(i + 1, c)]), new Set(['web-1', '100']))

  it('reads deliveries, replies, work and progress under each of its ids, in order', () => {
    expect(got.messages.map(m => m.text)).toEqual(['q 100', 'a 100', 'q web-1', 'a web-1'])
    expect(got.activity!.flatMap(a => a.did)).toEqual(['work 100', 'work web-1'])
    expect(got.said!.map(s => s.doing)).toEqual(['on 100', 'on web-1'])
  })

  // A message under one of its ids arriving mid-turn moves the work to this chat.
  it('takes the work of a turn a former id\'s message reaches', () => {
    const queued = line(2, { type: 'attachment', attachment: { type: 'queued_command', origin, prompt: `<channel source="plugin:discord:discord" chat_id="100" message_id="m" ${operator.slice(15)} ts="2026-01-02T03:04:02.000Z">\nand this\n</channel>` } })
    const moved = chatFrom([asked(1, '200'), queued, ...does(3, '100')], new Set(['web-1', '100']))
    // Said before the reply, so only the moved message can have made the turn this chat's.
    expect(moved.said!.map(s => s.doing)).toEqual(['on 100'])
  })
})

describe('the closing words, from the end of a log', () => {
  const KB = 1024
  const LONG = 'x'.repeat(64 * KB)
  const chat9 = 'message_id="7" user="acorn" user_id="session"'
  let k = 0
  const say = (text: string) => JSON.stringify({ type: 'assistant', uuid: `s${++k}`, timestamp: AT, message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] } })
  const work = (bytes: number, fill = 'x') => JSON.stringify({ type: 'assistant', timestamp: AT, message: { stop_reason: 'tool_use', content: [{ type: 'text', text: fill.repeat(bytes / Buffer.byteLength(fill)) }] } })
  const stamped = (line: string) => JSON.stringify({ ...JSON.parse(line), timestamp: AT })
  const wake = (attrs = chat9) => stamped(idle(attrs, 'news'))
  const fire = () => JSON.stringify({ type: 'user', uuid: `f${++k}`, timestamp: AT, isMeta: true, wakeupSource: 'loop_wakeup', message: { content: 'check' } })
  const replied = () => [call(`r${++k}`, 'reply', { text: 'x' }), result(`r${k}`, 'sent (id: 5)')]
  /** What the end of the log gives, what the whole of it gives, and how much was read. */
  const both = (lines: string[], cut = '') => {
    const path = join(dir, `end-${++k}.jsonl`), reads: number[] = []
    writeFileSync(path, `${lines.join('\n')}\n${cut}`)
    const end = readClosing(path, '9', true, (p, bytes) => { reads.push(bytes / KB); return readTail(p, bytes) })
    return { end, whole: chatFrom(lines, '9').closing ?? null, reads }
  }
  const same = (lines: string[], cut?: string) => { const r = both(lines, cut); expect(r.end).toEqual(r.whole); return r }

  // Guards: words said after a reply posted again, because the read began after the reply, at a message that came mid-turn.
  it('knows the turn had replied when a message reached it later', () => {
    const { end, reads } = same([say('old'), wake(), ...replied(), work(80 * KB), stamped(midTurn(chat9, 'more')), work(10 * KB), say('after')])
    expect(end).toMatchObject({ text: 'after', posted: true })
    expect(reads).toEqual([64, 128])
  })

  it('reads one short end of a long log, and doubles it for a turn longer than that', () => {
    const before = [wake(), work(900 * KB), say('old')]
    expect(same([...before, wake(), work(10 * KB), say('new')])).toMatchObject({ end: { text: 'new' }, reads: [64] })
    expect(same([...before, wake(), work(200 * KB), say('new')])).toMatchObject({ end: { text: 'new' }, reads: [64, 128, 256] })
  })

  // Guards: a guess about a turn whose start was never read.
  it('gives nothing when more than the cap was logged since a message started a turn, in one turn or in many, and reads no more than the cap', () => {
    const task = () => JSON.stringify({ type: 'user', uuid: `t${++k}`, timestamp: AT, origin: { kind: 'task-notification' }, message: { content: 'done' } })
    const quarter = CLOSING_TAIL_MAX_BYTES / 4
    for (const since of [[work(CLOSING_TAIL_MAX_BYTES)], Array.from({ length: 4 }, () => [work(quarter), say('so far'), task()]).flat()]) {
      const { end, whole, reads } = both([say('old'), wake(), ...since, say('new')])
      expect(whole).toMatchObject({ text: 'new' })
      expect(end).toBeNull()
      expect(Math.max(...reads) * KB).toBe(CLOSING_TAIL_MAX_BYTES)
    }
  })

  // Guards: a new thing that chatFrom remembers from turn to turn, which `known` in it does not know of: the end of a log then gives other words than the whole.
  it('gives what the whole log gives, wherever a generated log is cut', () => {
    let seed = 1469
    const rand = (n: number) => { seed = (seed * 1664525 + 1013904223) >>> 0; return Math.floor(seed / 2 ** 32 * n) }
    const pick = <T>(of: readonly T[]): T => of[rand(of.length)]!
    const line = (o: object) => JSON.stringify({ uuid: `g${++k}`, timestamp: new Date(Date.UTC(2026, 0, 1) + ++k * 1000).toISOString(), ...o })
    const system = 'user="system" user_id="system"'
    const to = (chat: string, attrs: string, body = 'news') => tag(attrs, body).replace('chat_id="9"', `chat_id="${chat}"`)
    const deliveries = [() => to('9', operator), () => to('9', chat9), () => to('8', chat9), () => to('9', system), () => to('8', system), () => to('9', `${operator} reaction="x"`),
      () => to('9', 'source="wait"', wakeText([{ id: 'w-1', at: 0, why: 'x', setAt: 0, setBy: 'elm' }], 0)), () => tag(system, 'names no chat').replace(' chat_id="9"', '')]
    const user = (content: string, over: object = {}) => line({ type: 'user', message: { content }, ...over })
    const queued = (attachment: object) => line({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'x', ...attachment } })
    const says = (text: string, over: object = {}) => line({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] }, ...over })
    const starts = [...deliveries.map(d => () => user(d(), { isMeta: true, origin })), () => user('typed'), () => user('<command-name>/compact</command-name>'),
      () => user('check', { isMeta: true, wakeupSource: 'loop_wakeup' }), () => user('go on', { isMeta: true }), () => user('done', { origin: { kind: 'task-notification' } }), () => user('summary', { isCompactSummary: true })]
    const arrivals = [...deliveries.map(d => () => queued({ origin, prompt: d() })), () => queued({ origin: { kind: 'human' } }), () => queued({ commandMode: 'task-notification' }), () => queued({ commandMode: 'task-notification', isMeta: true })]
    /** A call and its result, which Claude's API wants before the next turn; a message can arrive between them. */
    const called = () => {
      const id = `c${++k}`, tool = pick(['reply', 'reply', 'decision', 'advance', 'set_progress', 'Bash'])
      return [line({ type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name: tool === 'Bash' ? tool : `mcp__plugin_discord_discord__${tool}`, input: { chat_id: pick(['9', '9', '8']), text: 'x' } }] } }),
        ...(rand(6) ? [] : [pick(arrivals)()]), line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'sent (id: 5)', ...(!rand(6) && { is_error: true }) }] } })]
    }
    const during = [called, called, () => [pick(arrivals)()], () => [says('let me look', { message: { stop_reason: 'tool_use', content: [{ type: 'text', text: 'let me look' }] } })]]
    const ends = [() => [says(`words ${k}`)], () => [says(`words ${k}`)], () => [says(`words ${k}`)], () => [says('')], () => [says('API Error', { isApiErrorMessage: true })], () => [user('[Request interrupted by user]')], () => []]
    let settled = 0
    for (let log = 0; log < 1200; log++) {
      const lines = Array.from({ length: 2 + rand(6) }, () => [...(rand(12) ? [pick(starts)()] : []), ...Array.from({ length: rand(4) }, () => pick(during)()).flat(), ...pick(ends)()]).flat()
      const whole = chatFrom(lines, '9').closing ?? null
      for (let cut = 1; cut < lines.length; cut++) {
        // The first read, made to begin inside a long line, holds the lines after the cut. Asked for more, this end did not settle it.
        let more = false
        const end = readClosing('', '9', true, (_, bytes) => { if (bytes > 64 * KB) { more = true; return null } return `${LONG}\n${lines.slice(cut).join('\n')}\n` })
        if (more) continue
        settled++
        if (JSON.stringify(end) !== JSON.stringify(whole)) expect({ log, cut, end }).toEqual({ log, cut, end: whole })
      }
    }
    expect(settled).toBeGreaterThan(5000)
  })

  it('drops the line, or the character, a read begins inside, and a last line still being written', () => {
    for (let pad = 0; pad < 4; pad++) expect(same([say('old'), work(70 * KB, '☕'), wake(), say('é ☕' + 'x'.repeat(pad))]).end?.text).toStartWith('é ☕')
    expect(same([say('old'), work(70 * KB), wake(), say('done')], say('half').slice(0, -9)).end?.text).toBe('done')
    // Whole but for its newline: the whole read leaves it for the next one too.
    expect(same([say('old'), work(70 * KB), wake(), say('done')], say('no newline yet')).end?.text).toBe('done')
  })

  // Guards: a timer's check, or a turn that said nothing, hiding the words before it that the whole log still has.
  it('reads back past turns that keep the words before them', () => {
    expect(same([say('old'), wake(), say('built'), work(70 * KB), fire(), say('checked')]).end?.text).toBe('built')
    expect(same([say('old'), wake(), say('built'), work(70 * KB), wake('user="system" user_id="system"'), say('')]).end?.text).toBe('built')
    const wait = stamped(JSON.stringify({ type: 'user', uuid: 'w', isMeta: true, origin, message: { content: tag('source="wait"', wakeText([{ id: 'w-1', at: 0, why: 'x', setAt: 0, setBy: 'elm' }], 0)) } }))
    expect(same([say('old'), wake(), say('built'), work(70 * KB), fire(), say('checked'), wait, say('checked again')]).end?.text).toBe('built')
  })

  it('does not read back for words that a message or a reply since has made old', () => {
    expect(same([work(900 * KB), say('old'), wake(), ...replied(), say('')])).toMatchObject({ end: null, reads: [64] })
  })

  // Guards: a line that looks like a start while the turn before it, whose beginning was not read, still counts.
  it('is not misled by a prompt that comes before the turn under way has ended', () => {
    const replying = [say('a'), wake(), ...replied(), work(70 * KB)]
    expect(same([...replying, wake(), say('new')]).end?.posted).toBe(true)
    expect(same([...replying, stamped(midTurn(chat9, 'more')), fire(), say('checked')]).end).toMatchObject({ posted: true, timer: true })
    const bash = JSON.stringify({ type: 'assistant', timestamp: AT, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'ls' } }] } })
    expect(same([wake(), say('built'), fire(), work(70 * KB), say('checked'), bash, wake('user="system" user_id="system"'), say('still the timer')]).end?.text).toBe('built')
  })

  // Guards: a notice nobody wrote going on with the turn before it, or needing a read back to the last message.
  it('takes a turn that hydra\'s own notice started from there, unless one was still under way', () => {
    const notice = wake('user="system" user_id="system"')
    expect(same([wake(), ...replied(), say('old'), work(70 * KB), say('older'), notice, say('new')])).toMatchObject({ end: { text: 'new' }, reads: [64] })
    expect(same([say('a'), wake(), ...replied(), work(70 * KB), notice, say('still that turn')]).end?.posted).toBe(true)
  })

  it('starts after a turn that failed or was stopped, and not at a line that only goes on with one', () => {
    const failed = JSON.stringify({ ...JSON.parse(say('API Error')), isApiErrorMessage: true })
    const stopped = JSON.stringify({ type: 'user', uuid: 'c', timestamp: AT, message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } })
    for (const cut of [failed, stopped]) expect(same([wake(), ...replied(), work(70 * KB), cut, wake(), say('new')])).toMatchObject({ end: { text: 'new' }, reads: [64] })
    expect(same([say('a'), wake(), ...replied(), work(70 * KB), failed]).end).toMatchObject({ interrupted: true, posted: true })
    const nudge = JSON.stringify({ type: 'user', uuid: 'n', timestamp: AT, isMeta: true, message: { content: 'go on' } })
    same([say('a'), wake(), say('b'), work(70 * KB), say('c'), nudge, say('d')])
  })

  it('is what the engine reads, while the page still reads the whole log', () => {
    const was = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      mkdirSync(join(dir, 'projects', 'p'), { recursive: true })
      writeFileSync(join(dir, 'projects', 'p', 'long.jsonl'), `${[wake(), work(CLOSING_TAIL_MAX_BYTES), say('new')].join('\n')}\n`)
      const engine = new ClaudeEngine(undefined as never), record = { sessionId: 's', tmuxName: 't', claudeSessionId: 'long' }
      expect(engine.closingTurn(record, '9')).toBeNull()
      expect(engine.chat(record, '9')?.closing?.text).toBe('new')
      expect(engine.closingTurn({ ...record, claudeSessionId: 'gone' }, '9')).toBeNull()
    } finally { if (was === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = was }
  })
})
