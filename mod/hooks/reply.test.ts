import { expect, test } from 'claude-code/testing'

const msg = (chat: string, { userId = '1', messageId = '9' } = {}) =>
  `<channel source="plugin:discord:discord" chat_id="${chat}" message_id="${messageId}" user="sf8193" user_id="${userId}" ts="t">\nhi\n</channel>`
const CH = { kind: 'channel', server: 'plugin:discord:discord' }

// Stubs Claude Code beneath the mod and records what reached it and every bridge call the mod made.
function stubs(on: any, tool: object = { result: 'ok', text: 'ok' }) {
  const seen = { sent: [] as string[], submits: 0, stops: 0 }
  on('prompt.submit', ($: any, e: any) => { seen.submits++; return { text: e.text } })
  on('tool.call', () => tool)
  on('classic.Stop', () => { seen.stops++; return {} })
  on('mcp.call', ($: any, e: any) => {
    seen.sent.push(`${e.server} ${e.tool} ${e.args.chat_id} ${e.args.text}`)
    return { value: e.args.text === 'FAILS' ? { content: [], isError: true } : { content: [] } }
  })
  return seen
}
const stop = (last: string, extra: object = {}) =>
  ({ hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: last, background_tasks: [], session_crons: [], ...extra })
const R = (chat: string, text: string) => `plugin:discord:discord reply ${chat} ${text}`

test('a Discord turn that ends without reply sends its answer to that chat; the events still reach Claude Code', async ($, on) => {
  const seen = stubs(on)
  await $.prompt.submit({ text: msg('111'), wait: false, origin: CH })
  await $.classic.Stop(stop('the answer'))
  expect(seen.sent).toEqual([R('111', 'the answer')])
  expect([seen.submits, seen.stops]).toEqual([1, 1])
})

test('a turn that called reply sends nothing more', async ($, on) => {
  const seen = stubs(on)
  await $.prompt.submit({ text: msg('111'), wait: false, origin: CH })
  await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '111', text: 'x' })
  await $.classic.Stop(stop('the answer'))
  expect(seen.sent).toEqual([])
})

test('a react to the message counts as answered', async ($, on) => {
  const seen = stubs(on)
  await $.prompt.submit({ text: msg('111'), wait: false, origin: CH })
  await $.tool.call({ tool: 'mcp__plugin_discord_discord__react', chat_id: '111', message_id: '9', emoji: '👍' })
  await $.classic.Stop(stop('done'))
  expect(seen.sent).toEqual([])
})

test('editing a message or replying to another chat does not answer this one', async ($, on) => {
  const seen = stubs(on)
  await $.prompt.submit({ text: msg('111'), wait: false, origin: CH })
  await $.tool.call({ tool: 'mcp__plugin_discord_discord__edit_message', chat_id: '111', message_id: '5', text: 'x' })
  await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '222', text: 'x' })
  await $.classic.Stop(stop('the answer'))
  expect(seen.sent).toEqual([R('111', 'the answer')])
})

test('a failed reply call leaves the chat unanswered', async ($, on) => {
  const seen = stubs(on, { result: 'Error: 404', text: 'Error: 404', isError: true })
  await $.prompt.submit({ text: msg('111'), wait: false, origin: CH })
  await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '111', text: 'x' })
  await $.classic.Stop(stop('the answer'))
  expect(seen.sent).toEqual([R('111', 'the answer')])
})

test('a refused reply call leaves the chat unanswered', async ($, on) => {
  const seen = stubs(on, { deny: 'refused' })
  await $.prompt.submit({ text: msg('111'), wait: false, origin: CH })
  await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '111', text: 'x' })
  await $.classic.Stop(stop('the answer'))
  expect(seen.sent).toEqual([R('111', 'the answer')])
})

test('two chats waiting: the target is unknown, so nothing is sent, even after one is answered', async ($, on) => {
  const seen = stubs(on)
  await $.prompt.submit({ text: msg('111') + '\n' + msg('222'), wait: false, origin: CH })
  await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '111', text: 'x' })
  await $.classic.Stop(stop('Replied to 111.'))
  await $.prompt.submit({ text: 'typed', wait: false, origin: { kind: 'composer' } })
  await $.classic.Stop(stop('later'))
  expect(seen.sent).toEqual([])
})

test('after an ambiguous turn, the next single-chat message is guarded again', async ($, on) => {
  const seen = stubs(on)
  await $.prompt.submit({ text: msg('111') + '\n' + msg('222'), wait: false, origin: CH })
  await $.classic.Stop(stop('first'))
  await $.prompt.submit({ text: msg('333'), wait: false, origin: CH })
  await $.classic.Stop(stop('second'))
  expect(seen.sent).toEqual([R('333', 'second')])
})

test('an interrupted turn leaves its message to the daemon: a later answer is not sent for it', async ($, on) => {
  const seen = stubs(on)
  on('turn.complete', () => ({ text: '' }))
  await $.prompt.submit({ text: msg('111'), wait: false, origin: CH })
  await $.turn.complete({ turnId: 't', answer: '', durationMs: 1, isAborted: true, reason: 'aborted', usage: null })
  await $.prompt.submit({ text: 'typed', wait: false, origin: { kind: 'composer' } })
  await $.classic.Stop(stop('PINEAPPLE'))
  expect(seen.sent).toEqual([])
})

test('still waiting on background work or a scheduled wakeup: nothing is sent yet', async ($, on) => {
  const seen = stubs(on)
  await $.prompt.submit({ text: msg('111'), wait: false, origin: CH })
  await $.classic.Stop(stop('Agent launched. Waiting...', { background_tasks: [{ id: 'a', type: 'subagent', status: 'running', description: 'x' }] }))
  await $.classic.Stop(stop('Will check back.', { session_crons: [{ id: 'c' }] }))
  await $.classic.Stop(stop('SUBDONE'))
  expect(seen.sent).toEqual([R('111', 'SUBDONE')])
})

test('daemon notices, other sessions, other channels and typed prompts need no reply', async ($, on) => {
  const seen = stubs(on)
  await $.prompt.submit({ text: msg('111', { userId: 'system', messageId: '' }), wait: false, origin: CH })
  await $.prompt.submit({ text: msg('111', { userId: 'session', messageId: '' }), wait: false, origin: CH })
  await $.prompt.submit({ text: msg('111').replace('plugin:discord:discord', 'plugin:telegram:telegram'), wait: false, origin: CH })
  await $.prompt.submit({ text: 'typed at the terminal', wait: false, origin: { kind: 'composer' } })
  await $.classic.Stop(stop('Noted, waiting for review.'))
  expect(seen.sent).toEqual([])
})

test('an empty answer sends nothing', async ($, on) => {
  const seen = stubs(on)
  await $.prompt.submit({ text: msg('111'), wait: false, origin: CH })
  await $.classic.Stop(stop(''))
  expect(seen.sent).toEqual([])
})

test('a failed send is retried at the next stop; a sent one is not repeated', async ($, on) => {
  const seen = stubs(on)
  await $.prompt.submit({ text: msg('111'), wait: false, origin: CH })
  await $.classic.Stop(stop('FAILS'))
  await $.classic.Stop(stop('second'))
  await $.classic.Stop(stop('third'))
  expect(seen.sent).toEqual([R('111', 'FAILS'), R('111', 'second')])
})

test('the guard sends the answer as written: the gateway shapes tables and box art', async ($, on) => {
  const seen = stubs(on)
  await $.prompt.submit({ text: msg('111'), wait: false, origin: CH })
  await $.classic.Stop(stop('| a | b |\n|---|---|'))
  expect(seen.sent).toEqual([R('111', '| a | b |\n|---|---|')])
})

const complete = (answer: string, extra: object = {}) =>
  ({ turnId: 't1', answer, durationMs: 1, isAborted: false, reason: 'answer' as const, ...extra })

test('a turn that posted nothing reports its text on turn.complete while the tool is offered; one that replied does not', async ($, on) => {
  const seen = stubs(on)
  on('turn.start', ($: any, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', ($: any, e: any) => ({ text: e.answer }))
  on('tool.list', () => ({ value: [{ name: 'mcp__plugin_discord_discord__report_unposted' }] }))
  await $.prompt.submit({ text: 'a worker finished', wait: false, origin: CH })
  // Stop alone no longer reports unposted text.
  await $.classic.Stop(stop('dev is waiting on #83'))
  expect(seen.sent).toEqual([])
  await $.turn.complete(complete('dev is waiting on #83'))
  expect(seen.sent).toEqual(['plugin:discord:discord report_unposted undefined dev is waiting on #83'])
  await $.turn.start({ turnId: 't2', text: 'another' })
  await $.prompt.submit({ text: 'another', wait: false, origin: CH })
  await $.tool.call({ tool: 'mcp__plugin_discord_discord__reply', chat_id: '111', text: 'x' })
  await $.turn.complete(complete('posted already', { turnId: 't2' }))
  expect(seen.sent).toHaveLength(1)
  // Guards: one reply silencing every later turn's status.
  await $.turn.start({ turnId: 't3', text: 'again' })
  await $.turn.complete(complete('a later silent turn', { turnId: 't3' }))
  expect(seen.sent).toHaveLength(2)
  // Guards: a 👍 puts no text in the chat, and hid what the turn then said.
  await $.turn.start({ turnId: 't4', text: 'do x' })
  await $.tool.call({ tool: 'mcp__plugin_discord_discord__react', chat_id: '111', message_id: '9', emoji: '👍' })
  await $.turn.complete(complete('done, waiting on CI', { turnId: 't4' }))
  expect(seen.sent).toHaveLength(3)
})

test('aborted, error, refusal, empty and subagent turns do not report unposted text', async ($, on) => {
  const seen = stubs(on)
  on('turn.complete', ($: any, e: any) => ({ text: e.answer }))
  on('tool.list', () => ({ value: [{ name: 'mcp__plugin_discord_discord__report_unposted' }] }))
  await $.turn.complete(complete('partial', { isAborted: true, reason: 'aborted' }))
  await $.turn.complete(complete('api failed', { reason: 'error' }))
  await $.turn.complete(complete('cannot do that', { reason: 'refusal', refusal: { message: 'policy' } }))
  await $.turn.complete(complete(''))
  await $.turn.complete(complete('   \n'))
  await $.turn.complete(complete('subagent output', { agentId: 'sub-1' }))
  expect(seen.sent).toEqual([])
})

test('when a reply is owed, or Stop already relayed or deferred it, turn.complete does not report unposted text', async ($, on) => {
  const seen = stubs(on)
  on('turn.start', ($: any, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', ($: any, e: any) => ({ text: e.answer }))
  on('tool.list', () => ({ value: [{ name: 'mcp__plugin_discord_discord__report_unposted' }] }))
  // Reply owed and Stop bypassed (never ran): turn.complete stays quiet so the daemon guard handles it,
  // and clears unanswered so a later non-chat turn still reports.
  await $.turn.start({ turnId: 't1', text: 'hi' })
  await $.prompt.submit({ text: msg('111'), wait: false, origin: CH })
  await $.turn.complete(complete('owed answer'))
  expect(seen.sent).toEqual([])
  await $.turn.start({ turnId: 't2', text: 'worker' })
  await $.turn.complete(complete('later status', { turnId: 't2' }))
  expect(seen.sent).toEqual(['plugin:discord:discord report_unposted undefined later status'])
  // Stop ran and relayed the owed reply (clearing unanswered): turn.complete must not double-post it.
  await $.turn.start({ turnId: 't3', text: 'hi' })
  await $.prompt.submit({ text: msg('111'), wait: false, origin: CH })
  await $.classic.Stop(stop('owed answer'))
  await $.turn.complete(complete('owed answer', { turnId: 't3' }))
  expect(seen.sent).toEqual(['plugin:discord:discord report_unposted undefined later status', R('111', 'owed answer')])
  // Stop saw a failed relay: unanswered stays armed for retry, and turn.complete stays quiet.
  await $.turn.start({ turnId: 't4', text: 'hi' })
  await $.prompt.submit({ text: msg('111'), wait: false, origin: CH })
  await $.classic.Stop(stop('FAILS'))
  await $.turn.complete(complete('FAILS', { turnId: 't4' }))
  await $.classic.Stop(stop('retried'))
  expect(seen.sent).toEqual([
    'plugin:discord:discord report_unposted undefined later status',
    R('111', 'owed answer'),
    R('111', 'FAILS'),
    R('111', 'retried'),
  ])
  // Stop saw an ambiguous turn (two chats waiting) and cleared unanswered: turn.complete must not post it either.
  await $.turn.start({ turnId: 't5', text: 'two' })
  await $.prompt.submit({ text: msg('111') + '\n' + msg('222'), wait: false, origin: CH })
  await $.classic.Stop(stop('ambiguous answer'))
  await $.turn.complete(complete('ambiguous answer', { turnId: 't5' }))
  expect(seen.sent).toHaveLength(4)
  // Ambiguous turn where every chat was acknowledged via react: Stop clears ambiguity without suppressing latest_status.
  await $.turn.start({ turnId: 't6', text: 'two-react' })
  await $.prompt.submit({ text: msg('111') + '\n' + msg('222'), wait: false, origin: CH })
  await $.tool.call({ tool: 'mcp__plugin_discord_discord__react', chat_id: '111', message_id: '9', emoji: '👍' })
  await $.tool.call({ tool: 'mcp__plugin_discord_discord__react', chat_id: '222', message_id: '9', emoji: '👍' })
  await $.classic.Stop(stop('acked both'))
  await $.turn.complete(complete('acked both', { turnId: 't6' }))
  expect(seen.sent).toHaveLength(5)
  expect(seen.sent[4]).toBe('plugin:discord:discord report_unposted undefined acked both')
})

test('session.end clears unanswered and posted state for the next conversation', async ($, on) => {
  const seen = stubs(on)
  on('ui.status', () => ({ value: undefined }))
  on('session.end', () => ({ sessionId: 's1' }))
  on('turn.complete', ($: any, e: any) => ({ text: e.answer }))
  on('tool.list', () => ({ value: [{ name: 'mcp__plugin_discord_discord__report_unposted' }] }))
  await $.prompt.submit({ text: msg('111'), wait: false, origin: CH })
  await $.session.end({ sessionId: 's1', reason: 'clear' })
  await $.turn.complete(complete('fresh conversation status'))
  expect(seen.sent).toEqual(['plugin:discord:discord report_unposted undefined fresh conversation status'])
})
