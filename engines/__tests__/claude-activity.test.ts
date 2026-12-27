import { describe, expect, it } from 'bun:test'
import { chatOf } from '../../app/web-chat.js'
import { chatFrom } from '../claude-chat.js'

// Invented text in the line shapes of real Claude logs.
const at = (min: number, sec = 0) => new Date(Date.UTC(2026, 0, 2, 3, min, sec)).toISOString()
const origin = { kind: 'channel', server: 'plugin:discord:discord' }
const said = (min: number, chat = '9', id = `m${min}`) => JSON.stringify({ type: 'user', uuid: id, timestamp: at(min), isMeta: true, origin,
  message: { content: `<channel source="plugin:discord:discord" chat_id="${chat}" message_id="${id}" user="ann" user_id="77" operator="true" ts="${at(min)}">\nhi\n</channel>` } })
const prompt = (min: number, kind = 'human') => JSON.stringify({ type: 'user', timestamp: at(min), origin: { kind }, message: { content: 'go' } })
const use = (min: number, id: string, name: string, input: object) => JSON.stringify({ type: 'assistant', timestamp: at(min), message: { content: [{ type: 'tool_use', id, name, input }] } })
const done = (min: number, id: string, content = 'ok', is_error?: true) => JSON.stringify({ type: 'user', timestamp: at(min), message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } })
const over = (min: number) => JSON.stringify({ type: 'assistant', uuid: `end${min}`, timestamp: at(min), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '' }] } })
const bash = (min: number, id: string, command: string, description?: string) => use(min, id, 'Bash', { command, description })
const reply = (min: number, chat = '9') => [use(min, `r${min}`, 'mcp__plugin_discord_discord__reply', { chat_id: chat, text: 'done' }), done(min, `r${min}`, `sent (id: s${min})`)]
const read = (lines: string[], own = true) => chatFrom(lines, '9', own).activity ?? []

describe('claude activity', () => {
  // Guards: the hours between turns counted as work, or one stretch split in two with nothing said between.
  it('is one line between two messages, its time the sum of the turns and never the wait', () => {
    const lines = [said(0), bash(1, 'a', 'x', 'Ran a'), done(2, 'a'), over(2), prompt(30, 'task-notification'), bash(31, 'b', 'y', 'Ran b'), done(33, 'b'), ...reply(34), bash(35, 'c', 'z', 'Ran c'), over(36)]
    expect(read(lines)).toEqual([
      { id: 'a', from: at(0), to: at(34), ms: (2 + 4) * 60_000, did: ['Ran a', 'Ran b'] },
      { id: 'c', from: at(34), to: at(36), ms: 2 * 60_000, did: ['Ran c'] },
    ])
  })

  // Guards: steps worded from unsafe fields, runs not folded, a failure unmarked, or the chat's own tools listed as work.
  it('words and folds the steps', () => {
    const file = (id: string, tool: string, path: string) => use(1, id, tool, { file_path: path, content: 'not this' })
    const lines = [said(0), file('1', 'Read', '/a/x.ts'), file('2', 'Read', '/b/x.ts'), bash(1, '3', 'bun test', 'Ran the test'), bash(1, '4', 'bun test', 'Ran the test'), file('5', 'Edit', '/a/x.ts'), done(1, '5', 'no', true),
      use(1, '6', 'mcp__plugin_discord_discord__send_to_thread', { type: 'question', target: 'birch', text: 'not this' }),
      use(1, '7', 'mcp__plugin_discord_discord__spawn_session', { topic: 'not this' }), done(1, '7', 'session spawned (name: otter, session_id: s1)'),
      use(1, '8', 'mcp__claude_ai_Gmail__reply', { body: 'not this' }), use(1, '9', 'ToolSearch', {}), use(1, '10', 'mcp__plugin_discord_discord__set_progress', {}), ...reply(2)]
    expect(read(lines)[0]!.did).toEqual(['Read 2 files', 'Ran the test (2 times)', 'Changed x.ts, failed', 'Asked birch', 'Started otter', 'Used reply (claude_ai_Gmail)'])
    expect(read([said(0), ...Array.from({ length: 45 }, (_, i) => bash(1, `n${i}`, `echo ${i}`))])[0]).toMatchObject({ more: 5, did: expect.arrayContaining(['echo 0']) })
  })

  // Guards: a secret in a command or its description reaching the page.
  it('hides what looks like a secret, and keeps its name', () => {
    const lines = [said(0), bash(1, '1', 'API_TOKEN=abc123 gh x\nsecond line'), bash(1, '2', 'curl -H "Authorization: Bearer sk-9" u'),
      bash(1, '3', 'x --password hunter2 --token=t0p'), bash(1, '4', 'x', 'Set secret="two words" for the run'), bash(1, '5', `echo ${'a'.repeat(66)} KEY=abcdefghij`)]
    const more = ['curl -d \'{"password":"abc"}\' u', 'curl -H "Authorization: ApiKey abc" redis://:pw@host https://abc@github.com', 'curl -H "PRIVATE-TOKEN: abc" u', '# only a comment']
    expect(read([said(0), ...more.map((c, i) => bash(1, `m${i}`, c))])[0]!.did).toEqual(['curl -d \'{"password":…}\' u', 'curl -H "Authorization: ApiKey …" redis://…@host https://…@github.com', 'curl -H "PRIVATE-TOKEN: …" u', 'Ran a command'])
    expect(read([said(0), bash(1, 't', 'x', 'Check token: expiry')])[0]!.did).toEqual(['Check token: expiry'])
    const long = `TOKEN="abc ${'x'.repeat(3000)}" Bearer${' '.repeat(200_000)}`
    for (const step of [bash(1, 'big', long), bash(1, 'big', 'x', long)]) {
      const started = performance.now()
      const line = read([said(0), step])[0]!.did[0]!
      expect(performance.now() - started).toBeLessThan(50)   // a pattern over the whole text blocked the daemon for seconds
      expect(line).toStartWith('TOKEN=…')
    }
    expect(read([said(0), bash(1, 'long', 'x', 'y'.repeat(300))])[0]!.did[0]).toHaveLength(200)
    const bare = ['curl -H "x-api-key: abc" -u me:pw postgres://u:pw@host', 'gh auth login --with-token <<< ghp_abcdefgh1', 'echo sk-abcdefgh123 github_pat_1 xoxb-1 AKIAABCDEFGHIJKL', '# the key\n\ncurl u \\\n  -s']
    expect(read([said(0), ...bare.map((c, i) => bash(1, `b${i}`, c))])[0]!.did).toEqual(['curl -H "x-api-key: …" -u … postgres://…@host', 'gh auth login --with-token <<< …', 'echo … … … …', 'curl u'])
    const did = read(lines)[0]!.did
    expect(did.slice(0, 4)).toEqual(['API_TOKEN=… gh x', 'curl -H "Authorization: Bearer …" u', 'x --password … --token=…', 'Set secret=… for the run'])
    expect(did[4]).not.toContain('abc')
  })

  // Guards: a half-finished turn not saying it runs, or a second read giving new ids.
  it('says a turn still going is running, with the same id each read', () => {
    const lines = [said(0), bash(1, 'a', 'x', 'Ran a'), done(3, 'a')]
    expect(read(lines)).toEqual([{ id: 'a', from: at(0), to: at(3), ms: 3 * 60_000, did: ['Ran a'], running: true, now: 'Ran a' }])
    expect(read([...lines, ...reply(4)]).map(a => [a.id, a.running])).toEqual([['a', undefined]])
  })

  // Guards: work after a wake-up or a retried API error dropped; the wait after an error or on a question counted as work.
  // Guards: a long run naming its 40th step for good, as the one under way.
  it('names the newest step of a running turn, past the ones it lists', () => {
    const [a] = read([said(0), ...Array.from({ length: 45 }, (_, i) => bash(1, `n${i}`, `echo ${i}`))])
    expect([a!.more, a!.now, a!.did.includes('echo 44')]).toEqual([5, 'echo 44', false])
  })

  it('goes on after a wake-up or a retry, and counts no wait on an error or a question', () => {
    const wake = JSON.stringify({ type: 'user', timestamp: at(10), isMeta: true, message: { content: 'wake' } })
    const error = JSON.stringify({ type: 'assistant', timestamp: at(12), isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'overloaded' }] } })
    const lines = [said(0), bash(1, 'a', 'x', 'Ran a'), over(2), wake, bash(11, 'b', 'y', 'Ran b'), error]
    expect(read(lines, false)).toEqual([{ id: 'a', from: at(0), to: at(12), ms: 4 * 60_000, did: ['Ran a', 'Ran b'] }])
    expect(read([...lines, bash(40, 'c', 'z', 'Ran c'), done(41, 'c'), use(42, 'q', 'AskUserQuestion', {}), done(90, 'q'), over(91)])[0]).toMatchObject({ ms: (4 + 3) * 60_000, did: ['Ran a', 'Ran b', 'Ran c', 'Used AskUserQuestion'] })
  })

  // Guards: main's work for another chat shown under this one; a session's first turn, which names no chat, hidden.
  it('gives a turn to the chat its delivery names, and one that names none to the session\'s own unless it replies elsewhere', () => {
    const other = [said(0, '5'), bash(1, 'a', 'x', 'Theirs'), over(2)]
    const unnamed = [prompt(3), bash(4, 'b', 'y', 'Unnamed'), over(5)]
    expect(read([...other, ...unnamed]).map(a => a.did)).toEqual([['Unnamed']])
    expect(read([...other, ...unnamed], false)).toEqual([])
    expect(read([prompt(3), bash(4, 'b', 'y', 'Unnamed'), ...reply(5)], false).map(a => a.did)).toEqual([['Unnamed']])
    expect(read([prompt(3), bash(4, 'b', 'y', 'Unnamed'), ...reply(5, '5')])).toEqual([])
  })

  // Guards: work for a message from another chat, arriving mid-turn, shown under the chat the turn started in.
  it('moves the rest of a turn away when a message from another chat arrives in it', () => {
    const queued = JSON.stringify({ type: 'attachment', timestamp: at(2), uuid: 'q', attachment: { type: 'queued_command', origin, prompt: '<channel source="x" chat_id="5" message_id="q" user="ann" user_id="77">\nand this\n</channel>' } })
    const lines = [said(0), bash(1, 'a', 'x', 'Mine'), queued, bash(3, 'b', 'y', 'Theirs')]
    expect(read(lines).map(a => a.did)).toEqual([['Mine']])
    expect(chatFrom([...lines, ...reply(4, '5')], '5').activity!.map(a => a.did)).toEqual([['Theirs']])
  })

  // Guards: a task's notice taking the turn to the session's own chat; a delivery queued between turns joining the last chat; a wake-up after an unfinished turn counting the gap.
  it('keeps a turn\'s chat through a task notice, gives a queued delivery its own, and counts no gap before a wake-up', () => {
    const queued = (min: number, chat: string) => JSON.stringify({ type: 'attachment', timestamp: at(min), uuid: `q${min}`, attachment: { type: 'queued_command', origin, prompt: `<channel source="x" chat_id="${chat}" message_id="q${min}" user="ann" user_id="77">\nmore\n</channel>` } })
    const wake = JSON.stringify({ type: 'user', timestamp: at(30), isMeta: true, message: { content: 'wake' } })
    expect(read([said(0, '5'), bash(1, 'a', 'x', 'Theirs'), prompt(2, 'task-notification'), bash(3, 'b', 'y', 'Still theirs'), over(4)])).toEqual([])
    expect(read([said(0), bash(1, 'a', 'x', 'Mine'), over(2), queued(3, '5'), bash(4, 'b', 'y', 'Theirs'), over(5)]).map(a => a.did)).toEqual([['Mine']])
    expect(read([said(0), bash(1, 'a', 'x', 'Ran a'), done(2, 'a'), wake, bash(31, 'b', 'y', 'Ran b'), done(32, 'b')])[0]!.ms).toBe((2 + 2) * 60_000)
  })

  // Guards: a fork's added work lost to its parent's shorter copy of the same stretch.
  it('keeps the longer of two copies of a stretch', () => {
    const record = { tmuxName: 's', engine: 'claude' as const, startedAt: 0, endedAt: 5 }
    const short = [said(0), bash(1, 'a', 'x', 'Ran a')], long = [...short, bash(2, 'b', 'y', 'Ran b')]
    const chat = chatOf('9', [{ ...record, sessionId: 'p', claudeSessionId: 'p' }, { ...record, sessionId: 'f', claudeSessionId: 'f' }], () => ({ closingTurn: () => null, turnEndedAt: () => undefined, chat: r => chatFrom(r.claudeSessionId === 'p' ? short : long, '9') }))
    expect(chat.activity.map(a => a.did)).toEqual([['Ran a', 'Ran b']])
  })

  // Guards: a crashed or left conversation shown as still working for good, or a visitor's work read as the session's.
  it('lets only a conversation a session is in now be running, and leaves visitors\' work out', () => {
    const record = { sessionId: 's', tmuxName: 's', engine: 'claude' as const, claudeSessionId: 'c', startedAt: 0 }
    const engine = () => ({ closingTurn: () => null, turnEndedAt: () => undefined, chat: () => chatFrom([said(0), bash(1, 'a', 'x', 'Ran a')], '9') })
    const running = (over: object) => chatOf('9', [{ ...record, ...over }], engine).activity.map(a => a.running)
    expect([running({}), running({ endedAt: 5 }), running({ past: true }), running({ visitor: true })]).toEqual([[true], [undefined], [undefined], []])
  })
})
