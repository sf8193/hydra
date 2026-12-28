// The closing words of a turn, as each engine's log gives them, and what the one rule makes of them. Invented text in the line shapes of real logs.

import { afterAll, describe, expect, test } from 'bun:test'
import { agyChatFrom } from '../agy-chat.js'
import { chatFrom } from '../claude-chat.js'
import { codexChatFrom } from '../codex-chat.js'
import { markForCodex } from '../codex-mark.js'
import { ompClosingFrom } from '../omp-session.js'
import { formatNotification } from '../../shared/constants.js'
import { _setHydraConfigForTesting, currentHydraConfig } from '../../infra/hydra-config.js'
import { decideClosingStatus, type ClosingTurn } from '../../shared/closing-turn.js'
import { WAIT_SOURCE, wakeText } from '../../shared/waits.js'

// With the setting on, Codex's prompts carry who sent them, on any platform.
_setHydraConfigForTesting({ ...currentHydraConfig(), latestStatus: true })
afterAll(() => _setHydraConfigForTesting(undefined))

const open = { enabled: true, operatorOnly: true, ownSession: true, sentUntil: 0 }
let n = 0
const at = () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++n)).toISOString()
const row = (o: object) => JSON.stringify(o)
const peer = { user: 'acorn', user_id: 'session', chat_id: '9', message_id: '' }
const person = { user: 'ann', user_id: '7', operator: 'true', chat_id: '9', message_id: 'm' }

type Tool = 'reply' | 'decision' | 'act_and_report' | 'advance' | 'set_progress'
/** One engine's lines: what woke the session, a tool call of hydra's, its closing words, a cut turn. */
type Engine = { read: (lines: string[]) => ClosingTurn | null; turn: (lines: string[]) => string[]; wake: (meta: Record<string, string>, body?: string) => string; call: (tool: Tool) => string[]; say: (text: string) => string[]; cut: () => string[] }

const claudeOrigin = { kind: 'channel', server: 'plugin:discord:discord' }
const channel = (meta: Record<string, string>, body = 'news') => `<channel source="plugin:discord:discord" ${Object.entries(meta).map(([k, v]) => `${k}="${v}"`).join(' ')}>\n${body}\n</channel>`
const claude: Engine = {
  read: lines => chatFrom(lines, '9').closing ?? null,
  turn: lines => lines,
  wake: (meta, body) => row({ type: 'user', uuid: `u${n}`, timestamp: at(), isMeta: true, origin: claudeOrigin, message: { content: channel(meta, body) } }),
  call: tool => { const id = `t${++n}`; return [
    row({ type: 'assistant', timestamp: at(), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name: `mcp__plugin_discord_discord__${tool}`, input: { chat_id: '9', text: 'x' } }] } }),
    row({ type: 'user', timestamp: at(), message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'sent (id: 5)' }] } })] },
  say: text => [row({ type: 'assistant', uuid: `a${++n}`, timestamp: at(), message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] } })],
  cut: () => [row({ type: 'user', uuid: `c${++n}`, timestamp: at(), message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } })],
}

const codexEvent = (payload: object) => row({ timestamp: at(), type: 'event_msg', payload })
const item = (type: string, rest: object) => codexEvent({ type: 'item_completed', item: { type, id: `i${++n}`, ...rest } })
const codex: Engine = {
  read: lines => codexChatFrom(lines, '9').closing ?? null,
  turn: lines => [codexEvent({ type: 'task_started' }), ...lines, ...(lines.at(-1)!.includes('turn_aborted') ? [] : [codexEvent({ type: 'task_complete' })])],
  wake: (meta, body = 'news') => item('UserMessage', { content: [{ type: 'text', text: markForCodex(body, meta) }] }),
  call: tool => [item('McpToolCall', { server: 'hydra', tool, arguments: { chat_id: '9', text: 'x' }, status: 'completed', result: { content: [{ type: 'text', text: 'sent (id: 5)' }] } })],
  say: text => [item('AgentMessage', { content: [{ text }] })],
  cut: () => [codexEvent({ type: 'turn_aborted' })],
}

const step = (type: string, rest: object) => row({ step_index: ++n, type, status: 'DONE', created_at: at(), ...rest })
const agy: Engine = {
  read: lines => agyChatFrom(lines, 'c', '9').closing ?? null,
  turn: lines => lines,
  wake: (meta, body = 'news') => step('USER_INPUT', { content: `<USER_REQUEST>\n${formatNotification(body, meta)}\n</USER_REQUEST>` }),
  call: tool => [step('PLANNER_RESPONSE', { tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: 'hydra', ToolName: tool, Arguments: { chat_id: '9', text: 'x' } } }] }), step('GENERIC', { content: 'sent (id: 5)' })],
  say: text => [step('PLANNER_RESPONSE', { content: text })],
  cut: () => [step('PLANNER_RESPONSE', { tool_calls: [{ name: 'run_command', args: {} }] }), step('GENERIC', { status: 'CANCELED', content: 'Step was canceled' })],
}

const ompRow = (message: object) => row({ type: 'message', id: `o${++n}`, timestamp: at(), message })
const omp: Engine = {
  read: lines => ompClosingFrom(lines, '9'),
  turn: lines => lines,
  wake: (meta, body = 'news') => ompRow({ role: 'user', content: [{ type: 'text', text: formatNotification(body, meta) }] }),
  // omp reaches hydra's tools by writing to xd://<tool>.
  call: tool => { const id = `t${++n}`; return [
    ompRow({ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id, name: 'write', arguments: { path: `xd://${tool}`, content: '{"chat_id":"9","text":"x"}' } }] }),
    ompRow({ role: 'toolResult', toolCallId: id, content: [{ type: 'text', text: 'sent (id: 5)' }] })] },
  say: text => [ompRow({ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] })],
  cut: () => [ompRow({ role: 'assistant', stopReason: 'aborted', content: [{ type: 'text', text: 'half' }] })],
}

describe.each(Object.entries({ claude, codex, agy, omp }))('%s: a turn\'s closing words', (_name, e) => {
  const turn = (meta: Record<string, string>, ...rest: string[][]) => e.turn([e.wake(meta), ...rest.flat()])
  const shown = (...turns: string[][]) => decideClosingStatus(e.read(turns.flat()), open)?.text ?? null

  // Guards: an engine whose woken turns show nothing, or show another turn's words.
  test('a woken turn that posted nothing shows its last words', () => {
    expect(shown(turn(peer, e.call('set_progress'), e.say('one')), turn(peer, e.say('two')))).toBe('two')
  })

  // Guards: words shown twice, after the turn already put them in the chat.
  test.each(['reply', 'decision', 'act_and_report', 'advance'] as const)('a turn that posted with %s shows nothing', tool => {
    expect(shown(turn(peer, e.say('old')), turn(peer, e.call(tool), e.say('after')))).toBeNull()
  })

  // Guards: an interrupted, canceled or failed turn showing half a thought.
  test('a cut turn shows nothing', () => {
    const cut = e.turn([e.wake(peer), ...e.cut()])
    expect(e.read([...turn(peer, e.say('old')), ...cut])?.interrupted).toBe(true)
    expect(shown(turn(peer, e.say('old')), cut)).toBeNull()
  })

  // Guards: a "nothing changed" status from every wait, or a wait's turn taking away the words before it.
  test('a turn a wait started shows nothing and keeps the words before it; one a session started with the same words shows', () => {
    const wait = (i: number) => ({ id: `w-${i}`, at: 0, why: 'the build', setAt: 0, setBy: 'elm' })
    const system = { source: WAIT_SOURCE, initiator: 'wait' }
    for (const waits of [[wait(1)], [wait(1), wait(2)]]) {
      const woken = e.turn([e.wake(system, wakeText(waits, 0)), ...e.say('checked')])
      expect(shown(woken)).toBeNull()
      expect(e.read(woken)?.timer).toBe(true)
      expect(shown(turn(peer, e.say('built')), woken)).toBe('built')
      expect(shown(woken, turn(peer, e.say('news')))).toBe('news')
    }
    expect(shown(e.turn([e.wake(peer, wakeText([wait(1)], 0)), ...e.say('quoted')]))).toBe('quoted')
    expect(shown(e.turn([e.wake({ source: 'cli-deliver' }, '[hydra] A wait is not this'), ...e.say('other notice')]))).toBe('other notice')
  })
})

describe('a timer\'s check', () => {
  const prompt = (over: object) => row({ type: 'user', uuid: `p${++n}`, timestamp: at(), message: { content: 'check' }, ...over })
  const fire = (wakeupSource = 'schedule_wakeup') => prompt({ isMeta: true, wakeupSource })
  const queued = (attachment: object) => row({ type: 'attachment', timestamp: at(), attachment: { type: 'queued_command', prompt: 'x', ...attachment } })
  const rule = (...lines: string[]) => decideClosingStatus(chatFrom(lines, '9').closing, open)?.text ?? null
  const say = (text: string) => claude.say(text)[0]!
  const task = () => prompt({ origin: { kind: 'task-notification' } })

  // Guards: a "nothing changed" status from every tick of CronCreate, ScheduleWakeup or /loop.
  test('claude: a timer turn shows nothing; a finished task\'s turn is news', () => {
    for (const source of ['schedule_wakeup', 'loop_wakeup']) expect(rule(fire(source), say('checked'))).toBeNull()
    expect(chatFrom([fire(), say('checked')], '9').closing?.timer).toBe(true)
    expect(rule(fire(), say('started'), task(), say('tests passed'))).toBe('tests passed')
  })

  // Guards: a timer's check taking away the words before it.
  test('claude: the words before a timer check stay', () => {
    expect(rule(claude.wake(peer), say('built'), fire(), say('checked'))).toBe('built')
  })

  // Guards: what a person or news said mid-turn of a timer's check going unshown.
  test('claude: anything queued into a timer turn makes it news, but not its own hook notice', () => {
    for (const q of [{ origin: { kind: 'human' } }, { origin: { kind: 'peer' }, isMeta: true }, { commandMode: 'task-notification' }]) expect(rule(fire(), queued(q), say('checked'))).toBe('checked')
    expect(rule(fire(), queued({ commandMode: 'task-notification', isMeta: true }), say('checked'))).toBeNull()
  })

  // Guards: agy's `schedule` tick read as news, or a finished task read as the tick before.
  test('agy: a schedule\'s fire shows nothing and keeps the words before it', () => {
    const system = (sender: string) => step('SYSTEM_MESSAGE', { content: `<SYSTEM_MESSAGE>\n[Message] sender=${sender} content=check\n</SYSTEM_MESSAGE>` })
    const scheduled = () => [step('PLANNER_RESPONSE', { tool_calls: [{ name: 'schedule', args: {} }] }), step('GENERIC', { status: 'RUNNING', content: 'Tool is running as a background task with task id: c/task-1' })]
    const read = (...lines: string[]) => decideClosingStatus(agy.read(lines), open)?.text ?? null
    expect(read(...scheduled(), system('c/task-1'), ...agy.say('checked'))).toBeNull()
    expect(read(agy.wake(peer), ...scheduled(), ...agy.say('built'), system('c/task-1'), ...agy.say('checked'))).toBe('built')
    expect(read(agy.wake(peer), ...agy.say('waiting'), system('c/task-2'), ...agy.say('green'))).toBe('green')
  })
})

describe('a turn that failed or was canceled', () => {
  const shown = (read: typeof claude.read, ...lines: string[]) => decideClosingStatus(read(lines), open)?.text ?? null

  // Guards: an earlier reply hiding the words of the turn after an API error.
  test('claude: the next turn after an API error is its own', () => {
    const failed = row({ type: 'assistant', uuid: `e${++n}`, timestamp: at(), isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'API Error' }] } })
    expect(shown(claude.read, claude.wake(peer), ...claude.call('reply'), failed, claude.wake(peer), ...claude.say('done'))).toBe('done')
  })

  // Guards: a canceled planner line leaving the turn open, so its reply hides the next one; an ERROR line's words taken for the answer.
  test('agy: a canceled planner line ends the turn, and an errored one is no answer', () => {
    const planner = (status: string) => step('PLANNER_RESPONSE', { status, content: 'half' })
    expect(shown(agy.read, agy.wake(peer), ...agy.call('reply'), planner('CANCELED'), agy.wake(peer), ...agy.say('done'))).toBe('done')
    expect(shown(agy.read, agy.wake(peer), planner('ERROR'))).toBeNull()
    // agy gave up after the error: what that turn posted is not the next one's.
    expect(shown(agy.read, agy.wake(peer), ...agy.call('reply'), planner('ERROR'), agy.wake(peer), ...agy.say('again'))).toBe('again')
    const news = (sender: string) => step('SYSTEM_MESSAGE', { content: `<SYSTEM_MESSAGE>\n[Message] sender=${sender} content=x\n</SYSTEM_MESSAGE>` })
    expect(shown(agy.read, agy.wake(peer), ...agy.call('reply'), planner('ERROR'), news('c/task-2'), ...agy.say('green'))).toBe('green')
    const scheduled = [step('PLANNER_RESPONSE', { tool_calls: [{ name: 'schedule', args: {} }] }), step('GENERIC', { status: 'RUNNING', content: 'background task with task id: c/task-1' })]
    expect(shown(agy.read, agy.wake(peer), ...scheduled, planner('ERROR'), news('c/task-1'), ...agy.say('checked'))).toBeNull()
  })
})

describe('turns cut mid-way', () => {
  const read = (e: typeof claude, ...lines: string[]) => decideClosingStatus(e.read(lines), open)?.text ?? null
  const elsewhere = { ...peer, chat_id: 'other' }
  const scheduled = () => [step('PLANNER_RESPONSE', { tool_calls: [{ name: 'schedule', args: {} }] }), step('GENERIC', { status: 'RUNNING', content: 'background task with task id: c/task-1' })]
  const tick = () => step('SYSTEM_MESSAGE', { content: '<SYSTEM_MESSAGE>\n[Message] sender=c/task-1 content=x\n</SYSTEM_MESSAGE>' })

  // Guards: a canceled agy turn left running, so another chat's words are read as this chat's.
  test('agy: a canceled turn is over, and the next one is its own chat\'s', () => {
    for (const cut of [agy.cut(), [step('PLANNER_RESPONSE', { status: 'CANCELED', tool_calls: [{ name: 'run_command', args: {} }] })]]) {
      expect(read(agy, agy.wake(peer), ...cut, agy.wake(elsewhere), ...agy.say('theirs'))).toBeNull()
    }
  })

  // Guards: a new message, delivered or typed at the terminal, taken for a timer's check.
  test('agy: what is said to it is never a timer\'s turn', () => {
    expect(read(agy, agy.wake(peer), ...scheduled(), step('PLANNER_RESPONSE', { status: 'ERROR', content: 'x' }), agy.wake(peer), tick(), ...agy.say('reply'))).toBe('reply')
    expect(read(agy, agy.wake(peer), ...scheduled(), ...agy.say('built'), tick(), step('USER_INPUT', { content: 'hi' }), ...agy.say('typed answer'))).toBe('typed answer')
  })

  // Guards: an earlier reply hiding the words of a turn that a queued message started after an API error.
  test('claude: a message queued after an API error starts a turn of its own', () => {
    const failed = row({ type: 'assistant', uuid: `e${++n}`, timestamp: at(), isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'API Error' }] } })
    const queued = row({ type: 'attachment', uuid: `q${++n}`, timestamp: at(), attachment: { type: 'queued_command', origin: claudeOrigin, prompt: channel(peer) } })
    expect(read(claude, claude.wake(peer), ...claude.call('reply'), failed, queued, ...claude.say('after'))).toBe('after')
  })
})

describe('the one rule', () => {
  const turn: ClosingTurn = { id: 'a', at: '2026-01-01T00:00:00.000Z', text: 'done' }
  // Guards: any one condition dropped, which shows words to the wrong people or shows noise.
  test.each([
    ['on, operator-only, own session', turn, {}, true],
    ['the setting off', turn, { enabled: false }, false],
    ['others are heard there', turn, { operatorOnly: false }, false],
    ['a visitor or guest', turn, { ownSession: false }, false],
    ['a timer turn', { ...turn, timer: true as const }, {}, false],
    ['an interrupted turn', { ...turn, interrupted: true as const }, {}, false],
    ['already posted', { ...turn, posted: true as const }, {}, false],
    ['relayed, or about to be', turn, { sentUntil: Infinity }, false],
    ['said after the last relay', turn, { sentUntil: Date.parse(turn.at) - 1 }, true],
    ['no words', { ...turn, text: ' \n' }, {}, false],
  ])('%s', (_what, t, over, show) => {
    expect(!!decideClosingStatus(t, { ...open, ...over })).toBe(show)
  })
})
