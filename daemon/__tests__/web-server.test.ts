// The server behind the web page, over real HTTP on a free port.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { executeTool } from '../../app/bridge-dispatch.js'
import { replyAuthor } from '../../app/party.js'
import { chatOf, pageChatBefore, sliceChat, stepsOf } from '../../app/web-chat.js'
import type { SessionChat } from '../../engines/engine-adapter.js'
import { runHomeSpawnAction, runHomeStatusAction } from '../../app/home-actions.js'
import * as lifecycle from '../../app/session-lifecycle.js'
import { filesOf } from '../../infra/web-files.js'
import { appendLog, DECISIONS_LOG } from '../../infra/decision-log.js'
import { _setHydraConfigForTesting, currentHydraConfig } from '../../infra/hydra-config.js'
import { needsOperator, openNeed, standingProgress } from '../../infra/home-status.js'
import { parseProgress } from '../../app/progress.js'
import { answeredLater, changeQuiet, readQuiet } from '../../infra/web-quiet.js'
import { webSends } from '../../app/web-sends.js'
import { buildPage } from '../../web/build.js'
import { compressed, liveDeps, startWebServer, TURN_END_MS, withRealButtons } from '../../app/web-server.js'
import { liveSettings } from '../../app/web-settings.js'
import { boardThreads, endedTurns, grownLogs, sessionsOf, ownThreads, startingSessions, taskOf } from '../../app/web-sessions.js'
import { claudeConfigDir } from '../../shared/constants.js'
import { itemsOf, onYouOf, youKeys } from '../../shared/home-board.js'
import { mainTmux } from '../../sessions/main.js'
import type { InboundMessage } from '../../gateways/gateway.js'
import { WebGateway } from '../../gateways/web.js'
import { DEFAULT_SESSION_CHANNEL, gateway, STATE_DIR } from '../../infra/config.js'
import { projectsRoot } from '../../infra/usage.js'
import { emit, on } from '../../infra/event-bus.js'
import { answeredChange } from '../../shared/progress-log.js'
import * as access from '../../sessions/access.js'
import { registry, ThreadRegistry, threadRegistry } from '../../sessions/registry.js'
import { removeWaits, storeWaits } from '../../sessions/waits.js'
import { hosts } from '../../infra/host/pool.js'
import { resolveEngine } from '../../sessions/engine-instances.js'
import type { ChatMessage } from '../../shared/chat-entry.js'
import { progressDayFile } from '../../shared/progress-log.js'
import type { BoardResponse, ChatDelta, ChatResponse, PageEvent } from '../../shared/web-api.js'

/** An engine stub that says no closing words and no turn end. */
const quiet = { closingTurn: () => null, turnEndedAt: () => undefined }

const thread = 'web-00000000-0000-4000-8000-000000000001'
const stops: (() => void)[] = []
afterEach(() => { for (const stop of stops.splice(0)) stop() })

/** What the served page is told is still starting. */
const stillStarting = new Set<string>()
let mainDown: number | undefined
function serve(spawned: { threadId: string } | { error: string } = { threadId: thread }, off = false, onSpawn = () => {}, spawn?: typeof runHomeSpawnAction, deps: Partial<typeof liveDeps> = {}) {
  const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
  const heard: InboundMessage[] = []
  web.onMessage(async msg => { heard.push(msg) })
  const server = startWebServer(web.page, 0, '<!doctype html>the page', {
    board: async () => { throw new Error('not asked') },
    spawn: spawn ?? (async () => { onSpawn(); return spawned }),
    isThreadId: id => web.isThreadId(id),
    chat: (_thread, pending) => ({ messages: [...pending.values()], notices: [], activity: [] }),
    takes: user => user === 'sam' && !off,
    decisions: async () => ({ calls: [], rules: [] }),
    forkFrom: async () => ({ error: 'not asked' }),
    act: async () => undefined,
    setGroup: liveDeps.setGroup,
    endedTurns: () => [],
    grownLogs: () => [],
    logTargets: () => [],
    folders: () => [],
    alertsFile: '/unused',
    look: liveDeps.look,
    sentFile: '/unused',
    settled: () => true,
    conversationOf: () => undefined,
    lastIn: () => undefined,
    starting: () => [...stillStarting],
  running: () => [],
    mainDownSince: () => mainDown,
    fix: async (id, shown) => id === 'stuck-1' && shown === 'plan_mode' ? undefined : 'that screen is gone',
    ended: q => ({ sessions: q === 'notes' ? [{ name: 'acorn', emoji: '🌰', description: 'notes', thread, endedAt: '2026-01-01T00:00:00.000Z' }] : [] }),
    revive: async () => undefined,
    transcribe: async () => ({ ok: false, kind: 'unconfigured', error: 'unconfigured' }),
    ...deps,
  })
  stops.push(server.stop)
  const base = `http://127.0.0.1:${server.port}`
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
  return { web, heard, base, post }
}

test('a send reaches the inbound handler as the operator, once for two sends of one key', async () => {
  const { heard, post } = serve()
  const path = `/api/chats/${thread}/messages`
  const first = await (await post(path, { key: 'k1', text: 'hello' })).json()
  const again = await (await post(path, { key: 'k1', text: 'hello' })).json()
  expect(again).toEqual(first)
  expect(heard).toHaveLength(1)
  expect(heard[0]).toMatchObject({ id: (first as { id: string }).id, channelId: thread, effectiveThreadId: thread, authorId: 'sam', content: 'hello', isThread: true, isDM: true })
})

test('another website cannot write or read', async () => {
  const { heard, base, post } = serve()
  const path = `/api/chats/${thread}/messages`
  const say = { key: 'k', text: 'hi' }
  expect((await fetch(`${base}/api/events`, { headers: { host: 'evil.example' } })).status).toBe(403)
  expect((await post(path, say, { origin: 'https://evil.example' })).status).toBe(403)
  expect((await post(path, say, { 'content-type': 'text/plain' })).status).toBe(403)
  expect(heard).toHaveLength(0)
  expect((await fetch(base)).headers.get('content-security-policy')).toBe(`frame-ancestors 'none'; frame-src ${base}/preview/`)
  // What a page shut off in a frame sends.
  expect((await post(path, say, { origin: 'null' })).status).toBe(403)
  expect((await post(path, say, { origin: base })).status).toBe(200)
  // A network name comes in by the second door only (web-doors.test.ts).
  expect((await post(path, { key: 'k2', text: 'hi' }, { host: 'box.tail1.ts.net', origin: 'https://box.tail1.ts.net' })).status).toBe(403)
})

test('a send hydra would drop is refused, not answered as sent', async () => {
  const { heard, post } = serve(undefined, true)
  expect((await post(`/api/chats/${thread}/messages`, { key: 'k', text: 'hi' })).status).toBe(409)
  expect(heard).toHaveLength(0)
})

const at = (day: number) => Date.parse(`2026-01-0${day}T00:00:00Z`)
const said = (id: string, day: number, text = id) => ({ id, at: new Date(at(day)).toISOString(), text, from: { who: 'session' as const }, files: [] })
const record = (sessionId: string, engine: 'claude' | 'codex' = 'claude') => ({ sessionId, tmuxName: sessionId, startedAt: at(1), engine, claudeSessionId: sessionId })

test('a chat merges its sessions: each message once, oldest first, with later edits and deletes', () => {
  const chats: Record<string, SessionChat> = {
    first: { messages: [said('2', 2), said('3', 3)], edits: [], deletes: [] },
    second: { messages: [said('2', 2, 'repeated'), said('1', 1)], edits: [{ id: '2', text: 'fixed' }], deletes: ['3'] },
  }
  const chat = chatOf(thread, [record('first'), record('second')], () => ({ ...quiet, chat: (r: { claudeSessionId?: string }) => chats[r.claudeSessionId!]! }))
  expect(chat.messages.map(x => [x.id, x.text, x.edited])).toEqual([['1', '1', undefined], ['2', 'fixed', true]])
})

// Invented text in the line shapes of real Claude logs.
test('a Claude session\'s chat is read from its log: what was asked, the reply, and a turn that ended without one', () => {
  const id = 'web-chat-adapter-spec'
  const origin = { kind: 'channel', server: 'plugin:discord:discord' }
  const stamp = (day: number) => new Date(at(day)).toISOString()
  const asked = (msg: string, day: number, text: string) => ({ type: 'user', uuid: `u${msg}`, origin, message: { content: `<channel source="plugin:discord:discord" chat_id="${thread}" message_id="${msg}" user="sam" user_id="sam" operator="true" ts="${stamp(day)}">\n${text}\n</channel>` } })
  const lines = [
    asked('1', 1, 'first question'),
    { type: 'assistant', uuid: 'a1', timestamp: stamp(2), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'mcp__plugin_discord_discord__reply', input: { chat_id: thread, text: 'the reply' } }] } },
    { type: 'user', uuid: 'r1', timestamp: stamp(2), message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'sent (id: 2)' }] } },
    asked('3', 3, 'second question'),
    { type: 'assistant', uuid: 'a2', timestamp: stamp(4), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'said but never posted' }] } },
  ]
  const dir = join(projectsRoot(), 'web-chat-spec')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${id}.jsonl`), lines.map(l => JSON.stringify(l) + '\n').join(''))
  // Resumed once: the same conversation listed twice.
  const chat = chatOf(thread, [{ ...record('acorn'), claudeSessionId: id }, { ...record('acorn-again'), claudeSessionId: id }], resolveEngine)
  expect(chat.notices).toEqual([])
  expect(chat.messages.map(m => [m.from.who, m.text, m.unsent])).toEqual([
    ['operator', 'first question', undefined], ['session', 'the reply', undefined], ['operator', 'second question', undefined], ['session', 'said but never posted', true],
  ])
})
test('a thread\'s chat reads every conversation of its sessions and main, and opens with the task', () => {
  const thread = 'web-00000000-0000-4000-8000-000000000009'
  const operators = spyOn(access, 'operatorIds').mockImplementation(() => ['sam'])
  const record = { topic: 'tidy the notes', respawnCount: 0, sessionId: 'hist-1', tmuxName: 'acorn', originType: 'spawn' as const, engine: 'claude' as const, label: undefined, initiator: 'sam' }
  try {
    threadRegistry.recordSpawn(thread, { ...record, claudeSessionId: 'first-conversation' })
    sessionsOf(thread)
    // A /clear: the record now holds the new id only.
    threadRegistry.get(thread)!.sessionHistory[0]!.claudeSessionId = 'second-conversation'
    expect(sessionsOf(thread).map(r => [r.sessionId, r.claudeSessionId, r.visitor])).toEqual([['hist-1', 'first-conversation', undefined], ['hist-1', 'second-conversation', undefined], ['main', undefined, true]])
    expect(taskOf(thread)).toMatchObject({ id: 'task-hist-1', from: { who: 'operator' }, text: 'tidy the notes' })
    threadRegistry.get(thread)!.sessionHistory[0]!.initiator = 'birch'
    expect(taskOf(thread)!.from).toEqual({ who: 'other', name: 'birch' })
  } finally {
    operators.mockRestore()
    threadRegistry.delete(thread)
  }
})

// Guards: a moved chat showing none of its history, a made-up first message stamped at the move, or its old ids lost on a restart.
test('a thread with former ids reads them on the page, with no task, and keeps them across a restart', () => {
  const thread = 'web-00000000-0000-4000-8000-00000000000a', id = 'web-chat-moved-spec'
  const origin = { kind: 'channel', server: 'plugin:discord:discord' }
  const stamp = new Date(at(1)).toISOString()
  const lines = [{ type: 'user', uuid: 'u1', origin, message: { content: `<channel source="plugin:discord:discord" chat_id="1560" message_id="1" user="sam" user_id="sam" operator="true" ts="${stamp}">\nasked on discord\n</channel>` } }]
  const dir = join(projectsRoot(), 'web-chat-spec')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${id}.jsonl`), lines.map(l => JSON.stringify(l) + '\n').join(''))
  try {
    threadRegistry.recordSpawn(thread, { topic: 'moved', respawnCount: 0, sessionId: 'moved-1', tmuxName: 'moved', originType: 'spawn', engine: 'claude', label: undefined, initiator: 'sam', claudeSessionId: id })
    expect(taskOf(thread)).toBeDefined()
    threadRegistry.get(thread)!.formerThreadIds = ['1560']
    expect(taskOf(thread)).toBeUndefined()
    expect(liveDeps.chat(thread, new Map()).messages.map(m => m.text)).toEqual(['asked on discord'])
    threadRegistry.persist()
    const restarted = new ThreadRegistry()
    restarted.boot(registry)
    expect(restarted.get(thread)!.formerThreadIds).toEqual(['1560'])
  } finally {
    threadRegistry.delete(thread)
  }
})

test('the steps a session said are read under a thread\'s former ids too', () => {
  const asked: unknown[] = []
  stepsOf(thread, [record('a')], () => ({ chat: (_r: unknown, _c: string, aliases?: readonly string[]) => { asked.push(aliases); return null } }), undefined, ['1560'])
  expect(asked).toEqual([['1560']])
})

test('main answers in more than one chat, and each chat shows only its own', () => {
  const id = 'web-chat-main-spec'
  const origin = { kind: 'channel', server: 'plugin:discord:discord' }
  const own = 'web-00000000-0000-0000-8000-000000000002'
  const stamp = (day: number) => new Date(at(day)).toISOString()
  const delivery = (msg: string, chatId: string, day: number, text: string, who = 'user="sam" user_id="sam" operator="true"') => ({ type: 'user', uuid: `u${day}`, origin, message: { content: `<channel source="plugin:discord:discord" chat_id="${chatId}" message_id="${msg}" ${who} ts="${stamp(day)}">\n${text}\n</channel>` } })
  const reply = (msg: string, chatId: string, day: number, text: string) => [
    { type: 'assistant', uuid: `a${day}`, timestamp: stamp(day), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `t${day}`, name: 'mcp__plugin_discord_discord__reply', input: { chat_id: chatId, text } }] } },
    { type: 'user', uuid: `r${day}`, timestamp: stamp(day), message: { content: [{ type: 'tool_result', tool_use_id: `t${day}`, content: `sent (id: ${msg})` }] } },
  ]
  const unsent = (day: number, text: string) => ({ type: 'assistant', uuid: `a${day}`, timestamp: stamp(day), message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] } })
  const lines = [
    // The Home spawn note: hydra's, in no chat.
    delivery('', 'home', 1, '[system] Spawned pixel', 'user="system" user_id="sam"'),
    delivery('1', own, 2, 'asked main'),
    unsent(3, 'left unsent for main\'s chat'),
    delivery('2', thread, 4, 'asked a thread with nobody in it'),
    ...reply('3', thread, 5, 'answered there'),
    delivery('4', thread, 6, 'asked there again'),
    unsent(7, 'left unsent there'),
  ]
  const dir = join(projectsRoot(), 'web-chat-spec')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${id}.jsonl`), lines.map(l => JSON.stringify(l) + '\n').join(''))
  const texts = (chatId: string) => chatOf(chatId, [{ ...record('main'), claudeSessionId: id }], resolveEngine).messages.map(m => m.text)
  expect(texts(own)).toEqual(['asked main', 'left unsent for main\'s chat'])
  expect(texts(thread)).toEqual(['asked a thread with nobody in it', 'answered there', 'asked there again', 'left unsent there'])
})


test('a chat says which history it cannot show, and how its sessions ended', () => {
  const chat = chatOf(thread, [{ ...record('acorn'), endedAt: at(2), endedAs: 'handed off' }, record('new'), record('birch', 'codex'), { ...record('main'), visitor: true }], engine => engine === 'codex' ? quiet : { ...quiet, chat: () => null })
  expect(chat.notices.map(n => n.text)).toEqual(['the history of acorn is gone', 'acorn handed off', "the history of birch can't be shown: hydra can't read codex chats"])
  // Guards: an ended session whose log was read called gone.
  const read = chatOf(thread, [{ ...record('acorn'), endedAt: at(2), endedAs: 'handed off' }, record('new')], () => ({ ...quiet, chat: () => ({ messages: [], edits: [], deletes: [] }) }))
  expect(read.notices.map(n => n.text)).toEqual(['acorn handed off'])
  // And whose end it was, by which the page tells its words from the next session's.
  expect(read.notices.map(n => n.ended)).toEqual([record('acorn').sessionId])
  // Not where a restart took up its conversation: those words are still the session's.
  const endedBefore = (conversation: string | undefined, next: object) => chatOf(thread, [{ ...record('acorn'), claudeSessionId: conversation, endedAt: at(2) }, { ...record('new'), claudeSessionId: conversation, ...next }], () => ({ ...quiet, chat: () => ({ messages: [], edits: [], deletes: [] }) })).notices.map(n => n.ended)
  // A visitor in that conversation took nothing up, and two with none known share none.
  expect([endedBefore('c', {}), endedBefore('c', { visitor: true }), endedBefore(undefined, {})]).toEqual([[undefined], [record('acorn').sessionId], [record('acorn').sessionId]])
  // Guards: "killed by hydra" shown to a person, or a session that was only restarted said to have ended.
  const hydras = { ...record('acorn'), endedAt: at(2), endedAs: 'killed by hydra' as const }
  const ends = (...after: Parameters<typeof chatOf>[1][number][]) => chatOf(thread, [hydras, ...after], () => ({ ...quiet, chat: () => ({ messages: [], edits: [], deletes: [] }) })).notices.map(n => n.text)
  expect(ends({ ...record('acorn'), sessionId: 'again', startedAt: at(2) })).toEqual(['acorn restarted'])
  expect(ends({ ...record('acorn'), sessionId: 'days later', startedAt: at(2) + 86_400_000 })).toEqual(['hydra ended acorn'])
  expect(ends()).toEqual(['hydra ended acorn'])
  // A new launch that never connected, and was recorded as a crash.
  expect(ends({ ...record('acorn'), sessionId: 'dud', startedAt: at(2), endedAt: at(2) + 1000, endedAs: 'died from crash' as const })[0]).toBe('hydra ended acorn')
  // Guards: an interrupted or unanswered turn left saying it works, because only its engine knows it ended.
  const ended = chatOf(thread, [record('a', 'codex')], () => ({ ...quiet, chat: () => null, turnEndedAt: () => at(5) }))
  expect(ended.stopped).toEqual({ at: new Date(at(5)).toISOString() })
  // Guards: main's chat asked about a terminal session named `main`, which does not exist.
  let asked = ''
  chatOf(thread, [{ ...record('main'), main: true }], () => ({ ...quiet, chat: () => null, turnEndedAt: s => { asked = s.tmuxName; return undefined } }))
  expect(asked).toBe(mainTmux())
  // Guards: a resumed session never asked, its conversation already read under the record that ended.
  const resumed = chatOf(thread, [{ ...record('a'), claudeSessionId: 'c', endedAt: at(1), endedAs: 'handed off' }, { ...record('b'), claudeSessionId: 'c' }], () => ({ ...quiet, chat: () => ({ messages: [], edits: [], deletes: [], stopped: { at: new Date(at(3)).toISOString(), error: { words: 'x' } } }), turnEndedAt: () => at(5) }))
  expect(resumed.stopped).toEqual({ at: new Date(at(5)).toISOString(), error: { words: 'x' }, errorAt: new Date(at(3)).toISOString() })
})

test('the operator\'s DM alert and a relayed answer show up live', async () => {
  const web = new WebGateway('/unused')
  const events: PageEvent[] = []
  web.page.listen(e => events.push(e))
  await web.sendDM('sam', 'look')
  await web.send(thread, 'the answer again', { author: 'in-log' })
  expect(events).toMatchObject([{ type: 'notice', thread: await web.openDMChannel('sam'), text: 'look' }, { type: 'reread', thread }])
  expect(events[1]).not.toHaveProperty('text')
})

test('a key belongs to its chat, and a session starts once for one key, never while hydra is not listening', async () => {
  const { heard, post } = serve()
  const other = 'web-00000000-0000-4000-8000-000000000002'
  await post(`/api/chats/${thread}/messages`, { key: 'k', text: 'here' })
  await post(`/api/chats/${other}/messages`, { key: 'k', text: 'there' })
  expect(heard.map(m => m.content)).toEqual(['here', 'there'])
  let started = 0
  const counted = serve({ threadId: thread }, false, () => { started++ })
  await Promise.all([counted.post('/api/sessions', { key: 's', topic: 'x' }), counted.post('/api/sessions', { key: 's', topic: 'x' })])
  expect(started).toBe(1)
})

test('a session that could not start may be tried again with the same key', async () => {
  let started = 0
  const { post } = serve({ error: 'no room' }, false, () => { started++ })
  await post('/api/sessions', { key: 's', topic: 'x' })
  await post('/api/sessions', { key: 's', topic: 'x' })
  expect(started).toBe(2)
})

// Guards: a merge tapped on two devices told to the session twice, one the session never heard of shown as done, and a failed tap that no retry mends.
test('what a tap tells the session goes once for two devices, and a tap it could not tell may be tried again', async () => {
  const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
  const heard: unknown[] = []
  web.onMessage(async msg => { heard.push([msg.content, msg.sentFrom, msg.tapped]) })
  let down: string | undefined = 'the session is still ending'
  const sends = webSends(web.page, {
    sentFile: join(mkdtempSync(join(tmpdir(), 'web-sends-')), 'sent.json'),
    board: async () => { throw new Error('not asked') },
    takes: () => true, settled: () => true, conversationOf: () => undefined, lastIn: () => undefined,
    revive: async () => down,
    act: async (to, _act, _user, { say }) => { try { await say(to, 'merge 1', 'Merged') } catch (err) { return (err as Error).message } return undefined },
  })
  const tap = (key: 'phone' | 'computer') => sends.act(thread, key, { kind: 'answer', id: 'q', choice: 'a' }, key)
  expect(await tap('phone')).toBe('the session is still ending')
  down = undefined
  expect(await Promise.all([tap('phone'), tap('computer')])).toEqual([undefined, undefined])
  expect(heard).toEqual([['Merged', 'phone', true]])   // and not as the operator's own words, which would answer its open questions
})

// Guards: a merge from Home counted as told because it was posted, when no session took it.
test('what a tap says reports whether the session took it, not that it was posted', async () => {
  const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
  const told: boolean[] = []
  const sends = webSends(web.page, {
    sentFile: join(mkdtempSync(join(tmpdir(), 'web-sends-')), 'sent.json'),
    board: async () => { throw new Error('not asked') },
    takes: () => true, settled: () => true, conversationOf: () => undefined, lastIn: () => undefined, revive: async () => undefined,
    act: async (to, act, _user, { say }) => { told.push(await say(to, (act as { id: string }).id, 'Merged')); return undefined },
  })
  const outcomes = [{ took: Promise.resolve(true) }, { took: Promise.resolve(false) }, undefined]
  for (const [i, outcome] of outcomes.entries()) {
    web.onMessage(async () => outcome)
    await sends.act(thread, `k${i}`, { kind: 'answer', id: `q${i}`, choice: 'a' }, 'phone')
  }
  web.onMessage(async () => { throw new Error('down') })
  await sends.act(thread, 'k3', { kind: 'answer', id: 'q3', choice: 'a' }, 'phone')
  // Asked for again after it was not taken: still not told, though it is in the chat.
  await sends.act(thread, 'again', { kind: 'answer', id: 'q1', choice: 'a' }, 'phone')
  expect(told).toEqual([true, false, false, false, false])
})

test('the page hears its key back, deletes, and that main got a message', async () => {
  const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
  web.onMessage(async () => {})
  const events: PageEvent[] = []
  web.page.listen(e => events.push(e))
  web.page.post(thread, 'hi', 'my-key', 'computer')
  await web.delete(thread, '7')
  web.noSessionFor(thread)
  expect(events).toMatchObject([{ type: 'message', key: 'my-key' }, { type: 'delete', thread, id: '7' }, { type: 'notice', thread }])
})

test('a sent message is in the chat before any log holds it', async () => {
  const { base, post } = serve()
  await post(`/api/chats/${thread}/messages`, { key: 'k', text: 'waiting for a session' })
  const chat = await (await fetch(`${base}/api/chats/${thread}`)).json() as { messages: { text: string; key?: string }[] }
  expect(chat.messages.map(m => [m.text, m.key])).toEqual([['waiting for a session', 'k']])
  // Once a log holds it, the kept copy goes.
  const pending = new Map([['1', said('1', 1)], ['2', said('2', 2)]])
  const logged = () => ({ ...quiet, chat: () => ({ messages: [said('1', 1)], edits: [], deletes: [] }) })
  expect(chatOf(thread, [record('a')], logged, undefined, pending).messages.map(m => m.id)).toEqual(['1', '2'])
  expect([...pending.keys()]).toEqual(['2'])
})

// Guards: an answer that reaches the session with nothing to say which of its questions it is for, and a command typed there no longer run.
test('names the question an answer is for, but not over a command', async () => {
  const { base, post } = serve()
  for (const [key, text] of [['k1', 'the blue one'], ['k2', 'kill']]) await post(`/api/chats/${thread}/messages`, { key, text, about: 'Which?' })
  const chat = await (await fetch(`${base}/api/chats/${thread}`)).json() as { messages: { text: string }[] }
  expect(chat.messages.map(m => m.text)).toEqual(['You asked "Which?" I say: the blue one', 'kill'])
})

// Guards: an unchanged chat sent whole again; a changed one answered 304; the cursor not reaching the route.
test('a read that says what it holds is answered 304, or with what is new', async () => {
  const { base, post } = serve()
  const path = `${base}/api/chats/${thread}`
  const say = (key: string) => post(`/api/chats/${thread}/messages`, { key, text: key })
  await say('one')
  const first = await (await fetch(path)).json() as ChatResponse
  const next = `${path}?${new URLSearchParams(first.cursor)}`
  expect((await fetch(next)).status).toBe(304)
  await say('two')
  const delta = await (await fetch(next)).json() as ChatDelta
  expect([delta.incremental, delta.messages.map(m => m.text)]).toEqual([true, ['two']])
})

// Guards: a delta over history that changed underneath; a stretch that can still grow left out of later reads.
test('a delta is sent only while everything before its cursor is as it was', () => {
  const stretch = (id: string, at: number, running?: true) => ({ id, from: said(id, at).at, to: said(id, at).at, ms: 0, did: [id], ...(running && { running }) })
  const held: ChatResponse = { messages: [said('1', 1), said('2', 3)], activity: [stretch('a', 2), stretch('b', 4)], notices: [] }
  const { cursor } = sliceChat(held, new URLSearchParams())!
  expect([cursor!.after, cursor!.afterAct]).toEqual(['2', 'a'])
  // A running stretch is not left out, wherever it began.
  expect(sliceChat({ ...held, activity: [stretch('a', 2, true)] }, new URLSearchParams())!.cursor!.afterAct).toBe('')
  const read = (full: ChatResponse) => sliceChat(full, new URLSearchParams(cursor))
  expect(read(held)).toBeUndefined()
  const more = read({ ...held, messages: [...held.messages, said('3', 5)], working: 'a' })!
  expect([more.incremental, more.working, more.messages.map(m => m.id), more.activity.map(a => a.id)]).toEqual([true, 'a', ['3'], ['b']])
  for (const changed of [
    { ...held, messages: [{ ...said('1', 1), text: 'edited' }, said('2', 3)] },
    { ...held, messages: [said('2', 3)] },
    { ...held, activity: [{ ...stretch('a', 2), ms: 9 }, stretch('b', 4)] },
  ]) {
    const whole = read(changed)!
    expect([whole.incremental, whole.messages, whole.activity]).toEqual([undefined, changed.messages, changed.activity])
  }
})

// Guards: cold open downloading whole long chats; gaps/duplicates/split timestamp ties across `?before=` pages;
// losing windowing or corrupting deltas on `?from=` polls; crashing when `from` is deleted; breaking callers omitting `limit`.
test('sliceChat windows tails, partitions older pages cleanly across timestamp ties, and keeps cursors/304', () => {
  const mk = (id: string, sec: number) => ({ id, at: new Date(Date.UTC(2026, 0, 1) + sec * 1000).toISOString(), text: id, from: { who: 'session' as const }, files: [] })
  const act = (id: string, sec: number) => ({ id, from: mk(id, sec).at, to: mk(id, sec).at, ms: 1, did: [id] })
  const note = (id: string, sec: number) => ({ id, at: mk(id, sec).at, text: id })
  // Deliberately include a 3-way timestamp tie around the tail cut (sec=10) and another tie inside an older page (sec=5).
  const full: ChatResponse = {
    messages: [
      mk('m1', 1), mk('m2', 2), mk('m3', 3),
      mk('m4', 5), mk('m5', 5), mk('m6', 5),
      mk('m7', 7), mk('m8', 8), mk('m9', 9),
      mk('m10', 10), mk('m11', 10), mk('m12', 10),
      mk('m13', 11),
    ],
    activity: [act('a0', 0), act('a1', 5), act('a2', 9), act('a3', 10), act('a4', 12)],
    notices: [note('n0', 0), note('n1', 5), note('n2', 10), note('n3', 13)],
  }
  const totalItems = full.messages.length + full.activity.length + full.notices.length

  // Omitting limit returns the full chat with no `from` or `more`.
  const whole = sliceChat(full, new URLSearchParams())!
  expect([whole.messages.length, whole.more, whole.cursor?.from]).toEqual([full.messages.length, undefined, undefined])

  // Tail window of 2 walks back past the tie at sec=10 -> m10..m13 (4 messages).
  const tail = sliceChat(full, new URLSearchParams({ limit: '2' }))!
  expect(tail.messages.map(m => m.id)).toEqual(['m10', 'm11', 'm12', 'm13'])
  expect(tail.activity.map(a => a.id)).toEqual(['a3', 'a4'])
  expect(tail.notices.map(n => n.id)).toEqual(['n2', 'n3'])
  expect(tail.cursor?.from).toBe('m10')
  expect(tail.more).toBe(totalItems - (tail.messages.length + tail.activity.length + tail.notices.length))

  // Repeated `?before=` pages with limit=2 partition all messages, activity, and notices with zero gaps and zero duplicates.
  const gotMsg = [...tail.messages.map(m => m.id)]
  const gotAct = [...tail.activity.map(a => a.id)]
  const gotNote = [...tail.notices.map(n => n.id)]
  let before = tail.cursor!.from!
  let prevMore = tail.more!
  for (let i = 0; i < 10 && prevMore > 0; i++) {
    const page = pageChatBefore(full, before, '2')!
    expect(page.messages.length).toBeGreaterThan(0)
    gotMsg.unshift(...page.messages.map(m => m.id))
    gotAct.unshift(...page.activity.map(a => a.id))
    gotNote.unshift(...page.notices.map(n => n.id))
    expect(page.more).toBe(prevMore - (page.messages.length + page.activity.length + page.notices.length))
    prevMore = page.more
    before = page.messages[0]!.id
  }
  expect(prevMore).toBe(0)
  expect(gotMsg).toEqual(full.messages.map(m => m.id))
  expect(gotAct).toEqual(full.activity.map(a => a.id))
  expect(gotNote).toEqual(full.notices.map(n => n.id))
  // Start of chat returns empty page with more: 0; missing anchor returns undefined (HTTP 410).
  expect(pageChatBefore(full, 'm1', '2')).toEqual({ messages: [], notices: [], activity: [], more: 0 })
  expect(pageChatBefore(full, 'missing', '2')).toBeUndefined()

  // Incremental / 304 poll using `cursor` (with `from`) stays windowed.
  const pollParams = new URLSearchParams({ ...tail.cursor!, limit: '2' })
  expect(sliceChat(full, pollParams)).toBeUndefined()
  const grown: ChatResponse = { ...full, messages: [...full.messages, mk('m14', 14)] }
  const delta = sliceChat(grown, pollParams)!
  expect([delta.incremental, delta.messages.map(m => m.id), delta.cursor?.from, delta.more]).toEqual([true, ['m14'], 'm10', tail.more])

  // Deleted `from` degrades safely to a fresh tail slice (not a corrupt delta).
  const withoutFrom: ChatResponse = { ...full, messages: full.messages.filter(m => m.id !== 'm10') }
  const recovered = sliceChat(withoutFrom, pollParams)!
  expect([recovered.incremental, recovered.cursor?.from]).toEqual([undefined, 'm11'])

  // Poll on an unwindowed chat (no `from`, `prefix` set) never shrinks even if `limit` is passed.
  const unwindowedPoll = new URLSearchParams({ ...whole.cursor!, limit: '2' })
  expect(sliceChat(full, unwindowedPoll)).toBeUndefined()
  const unwindowedDelta = sliceChat(grown, unwindowedPoll)!
  expect([unwindowedDelta.incremental, unwindowedDelta.cursor?.from]).toEqual([true, undefined])

  // Limit clamping: non-positive/invalid falls back to default (60), huge clamps to 500.
  const tiny = sliceChat(full, new URLSearchParams({ limit: '0' }))!
  expect(tiny.messages.length).toBe(full.messages.length)
  const huge: ChatResponse = { messages: Array.from({ length: 510 }, (_, i) => mk(`h${i}`, i)), activity: [], notices: [] }
  expect(sliceChat(huge, new URLSearchParams({ limit: '9999' }))!.messages.length).toBe(500)
})

test('a session replying in another chat is named, live and in that chat\'s history', async () => {
  const theirs = 'web-00000000-0000-4000-8000-000000000010'
  const mine = 'web-00000000-0000-4000-8000-000000000011'
  // A guest: it has a record while it runs and no history entry ever.
  registry.set('visitor-1', { sessionId: 'visitor-1', tmuxName: 'birch', engine: 'claude', claudeSessionId: 'visitor-conversation', threadId: theirs, sessionType: 'thread_guest' } as never)
  const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
  Object.assign(gateway, { page: web.page })
  try {
    expect(replyAuthor('visitor-1', theirs, 'a byline')).toEqual({ author: { who: 'other', name: 'birch' } })
    registry.delete('visitor-1')
    expect(replyAuthor('visitor-1', mine, undefined)).toEqual({ author: { who: 'session' } })
    expect(sessionsOf(theirs).at(-1)).toMatchObject({ sessionId: 'visitor-1', claudeSessionId: 'visitor-conversation', visitor: true })
    expect(sessionsOf(mine).filter(r => r.visitor).map(r => r.sessionId)).toEqual(['main'])
    const chat = chatOf(theirs, sessionsOf(theirs).slice(-1), () => ({ ...quiet, chat: () => ({ messages: [said('9', 1)], edits: [], deletes: [] }) }))
    expect(chat.messages[0]!.from).toEqual({ who: 'other', name: 'birch' })
    // An id the thread's own session already holds stays its own.
    const forked = chatOf(theirs, [record('own'), { ...record('birch'), visitor: true }], () => ({ ...quiet, chat: () => ({ messages: [said('9', 1)], edits: [], deletes: [] }) }))
    expect(forked.messages[0]!.from).toEqual({ who: 'session' })
  } finally {
    Object.assign(gateway, { page: undefined })
    registry.delete('visitor-1')
  }
})

test('nobody rewrites the operator\'s words, live or in history', async () => {
  const mine = { ...said('1', 1), from: { who: 'operator' as const } }
  const chat = chatOf(thread, [record('a')], () => ({ ...quiet, chat: () => ({ messages: [mine, said('2', 2)], edits: [{ id: '1', text: 'forged' }], deletes: ['1'] }) }))
  expect(chat.messages.map(m => m.text)).toEqual(['1', '2'])
  const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
  web.onMessage(async () => {})
  const id = web.page.post(thread, 'mine', 'k', 'computer')
  await expect(web.edit(thread, id, 'forged')).rejects.toThrow('operator')
  await expect(web.delete(thread, id)).rejects.toThrow('operator')
})

test('a chat is told to read again when its session ends a turn', () => {
  const dir = join(claudeConfigDir(), 'sessions'), file = join(dir, 'web-turn.json')
  mkdirSync(dir, { recursive: true })
  const now = (status: string, statusUpdatedAt: number) => writeFileSync(file, JSON.stringify({ sessionId: 'c', status, statusUpdatedAt, pid: process.pid, tmux: `${mainTmux()}:@1.%1` }))
  const seen = new Map<string, number>()
  try {
    now('idle', 1)
    expect(endedTurns(seen)).toEqual([])
    now('busy', 2)
    expect(endedTurns(seen)).toEqual([])
    now('idle', 3)
    expect(endedTurns(seen)).toEqual([DEFAULT_SESSION_CHANNEL])
    expect(endedTurns(seen)).toEqual([])
    // First seen in its first turn, whose work would otherwise read as running until the next one ends.
    const fresh = new Map<string, number>()
    now('busy', 4)
    expect(endedTurns(fresh)).toEqual([])
    now('idle', 5)
    expect(endedTurns(fresh)).toEqual([DEFAULT_SESSION_CHANNEL])
  } finally { rmSync(file, { force: true }) }
})

test('a left conversation whose log is gone is said, though the session still runs', () => {
  const chat = chatOf(thread, [{ ...record('acorn'), past: true }, record('acorn')], () => ({ ...quiet, chat: () => null }))
  expect(chat.notices.map(n => n.text)).toEqual(['part of the history of acorn is gone'])
})

test('a need says which session it is from, though two share a name', () => {
  const row = (sessionId: string, ask: string) => ({ sessionId, name: 'acorn', url: '', openLines: true, progress: { needsYou: [ask], at: at(1) } })
  const needs = onYouOf([row('first', 'one'), row('second', 'two')], () => true, at(2)).onYou!.needs
  expect(needs.map(n => [n.text, n.session!.sessionId])).toEqual([['one', 'first'], ['two', 'second']])
})

test('a crashed session on the board still has its chat', () => {
  const crashed = 'web-00000000-0000-4000-8000-000000000012'
  threadRegistry.recordSpawn(crashed, { topic: 't', respawnCount: 0, sessionId: 'gone-1', tmuxName: 'elm', originType: 'spawn', engine: 'claude', label: undefined })
  try {
    threadRegistry.closeHistoryEntry(crashed, { sessionId: 'gone-1', threadId: crashed, tmuxName: 'elm', engine: 'claude' } as never, 'died from crash')
    expect(boardThreads()['gone-1']).toBe(crashed)
  } finally { threadRegistry.delete(crashed) }
})

test('fetch_messages on web reads the chat the page shows: the newest, oldest first, sessions as the bot, notices among them', async () => {
  const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
  const by = (id: string, day: number, from: ChatMessage['from']) => ({ ...said(id, day), from })
  web.page.setChatReader(() => ({
    messages: [by('1', 1, { who: 'operator' }), by('2', 2, { who: 'session' }), by('4', 4, { who: 'other', name: 'birch' })],
    notices: [{ id: 'unread-x', at: new Date(at(3)).toISOString(), text: 'the history of acorn is gone' }],
    activity: [],
  }))
  const read = await web.fetchMessages(thread, 3)
  expect(read.map(m => [m.authorId, m.content])).toEqual([[web.botId, '2'], ['hydra', 'the history of acorn is gone'], ['birch', '4']])
  await expect(web.fetchMessages('C0123:1.2', 1)).rejects.toThrow('not a web thread')
})

test('the server\'s chat is the one the gateway reads, sends no log holds yet included', async () => {
  const { web, post } = serve()
  await post(`/api/chats/${thread}/messages`, { key: 'k', text: 'just sent' })
  expect((await web.fetchMessages(thread, 10)).map(m => [m.authorId, m.content])).toEqual([['sam', 'just sent']])
})

test('fix and ended answer the page: started, or why not; and the sessions that match', async () => {
  const { base, post } = serve()
  expect((await post('/api/sessions/stuck-1/fix', { shown: 'plan_mode' })).status).toBe(200)
  const refused = await post('/api/sessions/stuck-2/fix', { shown: 'plan_mode' })
  expect([refused.status, await refused.json()]).toEqual([409, { error: 'that screen is gone' }])
  expect(((await (await fetch(`${base}/api/ended?q=notes`)).json()) as { sessions: unknown[] }).sessions).toHaveLength(1)
})

test('a search finds an ended session behind more than fifty newer ones, up to 30 days back', () => {
  const now = Date.now()
  const ids = Array.from({ length: 52 }, (_, i) => `web-00000000-0000-4000-8000-${String(100 + i).padStart(12, '0')}`)
  const add = (threadId: string, topic: string, daysAgo: number) => threadRegistry.threads.set(threadId, { threadId, topic, respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0,
    sessionHistory: [{ sessionId: threadId, tmuxName: 'acorn', originType: 'spawn', startedAt: 1, endedAt: now - daysAgo * 86_400_000, messageCount: 0, engine: 'claude' }] } as never)
  try {
    ids.slice(0, 50).forEach((id, i) => add(id, 'newer work', 1 + i / 1000))
    add(ids[50]!, 'the Ledger fix', 20)
    add(ids[51]!, 'ledger, long ago', 31)
    expect(liveDeps.ended('ledger').sessions.map(s => s.thread)).toEqual([ids[50]!])
    expect(liveDeps.ended('').sessions).toHaveLength(50)
  } finally { for (const id of ids) threadRegistry.threads.delete(id) }
})

test('a Home action says why it did nothing', async () => {
  const deps = { session: () => ({ tmuxName: 'acorn', sessionType: 'thread_owner', threadId: thread }) as never, connected: () => true, stuck: () => null, daemonWarm: () => true,
    send: async () => ['1'], resume: async (): Promise<string | undefined> => undefined, resolveStuck: async () => 'that screen is gone', refresh: () => {} }
  expect(await runHomeStatusAction('s', 'disconnected', deps)).toBe('it is connected again')
  expect(await runHomeStatusAction('s', 'plan_mode', deps)).toBe('that screen is gone')
  expect(await runHomeStatusAction('s', 'working', deps)).toBe('there is nothing to restart while it shows working')
  expect(await runHomeStatusAction('s', 'disconnected', { ...deps, connected: () => false })).toBeUndefined()
  expect(await runHomeStatusAction('s', 'disconnected', { ...deps, connected: () => false, resume: async () => 'all recovery methods failed' })).toBe('all recovery methods failed')
})

test('a session that could not start says why', async () => {
  const { post } = serve({ error: 'no claude on PATH' })
  const r = await post('/api/sessions', { key: 's', topic: 'x' })
  expect([r.status, await r.json()]).toEqual([422, { error: 'no claude on PATH' }])
})

test('an event stream tells a session\'s words from hydra\'s', async () => {
  const { web, base } = serve()
  const reader = (await fetch(`${base}/api/events`)).body!.pipeThrough(new TextDecoderStream()).getReader()
  await reader.read() // the greeting
  await web.send(thread, 'from the session', { author: { who: 'session' } })
  await web.send(thread, 'handed off')
  let text = ''
  while (text.split('data: ').length < 3) text += (await reader.read()).value
  const events = text.split('\n\n').filter(Boolean).map(l => JSON.parse(l.slice('data: '.length)) as PageEvent)
  expect(events).toMatchObject([
    { type: 'message', thread, message: { from: { who: 'session' }, text: 'from the session' } },
    { type: 'notice', thread, text: 'handed off' },
  ])
  await reader.cancel()
})

describe('the reply tool', () => {
  test('marks what it sends as the session\'s', async () => {
    const authors: unknown[] = []
    const spies = [
      spyOn(access, 'channelPolicy').mockImplementation((() => ({ allowed: true })) as never),
      spyOn(gateway, 'fetchChannel').mockImplementation((async (id: string) => ({ id, isThread: true, isDM: false, parentId: 'p' })) as never),
      spyOn(gateway, 'send').mockImplementation((async (_c: string, _t: string, o?: { author?: unknown }) => { authors.push(o?.author); return { id: '1' } }) as never),
    ]
    Object.assign(gateway, { page: {} })
    try {
      await executeTool('reply', { chat_id: DEFAULT_SESSION_CHANNEL, text: 'done', progress: null }, 'main')
    } finally {
      Object.assign(gateway, { page: undefined })
      for (const s of spies) s.mockRestore()
    }
    expect(authors).toEqual([{ who: 'session' }])
  })
})

const until = async (ready: () => boolean) => { for (let i = 0; i < 300 && !ready(); i++) await Bun.sleep(10) }

/** Every event an open page is sent, as it comes. */
async function heardBy(base: string) {
  const reader = (await fetch(`${base}/api/events`)).body!.pipeThrough(new TextDecoderStream()).getReader()
  const events: PageEvent[] = []
  let rest = ''
  void (async () => {
    for (let got = await reader.read(); !got.done; got = await reader.read()) {
      const parts = (rest + got.value).split('\n\n')
      rest = parts.pop()!
      for (const part of parts) if (part.startsWith('data: ')) events.push(JSON.parse(part.slice('data: '.length)) as PageEvent)
    }
  })().catch(() => {})
  return { events, close: () => reader.cancel() }
}

// Guards: a push per change, a `page` mark on a pushed board (it differs by door, and the page reloads), and a failed read
// leaving the page untold.
test('pushes the board once for changes close together, without its page mark, and the bare event when it cannot be read', async () => {
  const board = { board: { sessions: [] } } as unknown as BoardResponse
  let broken = false
  const { base, post } = serve(undefined, false, () => {}, undefined, { board: async () => { if (broken) throw new Error('no'); return { ...board, page: 'mark' } as never } })
  const { events, close } = await heardBy(base)
  const change = () => post('/api/quiet', { kind: 'done', thread })
  await Promise.all([change(), change()])
  await until(() => events.length > 0)
  broken = true
  await change()
  await until(() => events.length > 1)
  expect(events).toEqual([{ type: 'board', data: board }, { type: 'board' }])
  await close()
})

// Guards: a stopped server still reading the board for a push nobody can get.
test('reads no board for a push once stopped', async () => {
  let reads = 0
  const { base, post } = serve(undefined, false, () => {}, undefined, { board: async () => { reads++; return {} as never } })
  const { close } = await heardBy(base)
  await post('/api/quiet', { kind: 'done', thread })
  const before = reads
  stops.splice(0).forEach(stop => stop())
  // A push asked for later, on another server, has come: the stopped one's time is past.
  const other = serve()
  const next = await heardBy(other.base)
  await other.post('/api/quiet', { kind: 'done', thread })
  await until(() => next.events.length > 0)
  expect(reads).toBe(before)
  await close().catch(() => {})
  await next.close()
})

// Guards: a step on an open page waiting for the 2 s look, or the look telling it a second time.
test('tells an open page of a log as it grows, and only once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hydra-watch-'))
  const path = join(dir, 'log.jsonl')
  writeFileSync(path, 'a\n')
  stops.push(() => rmSync(dir, { recursive: true, force: true }))
  const { base, tick } = serveWithTick({ logTargets: () => [{ key: 's', thread, path }], grownLogs })
  const { events, close } = await heardBy(base)
  // A watch just opened can miss a write.
  await Bun.sleep(50)
  appendFileSync(path, 'b\n')
  appendFileSync(path, 'c\n')
  await until(() => events.length > 0)
  await Bun.sleep(50)
  expect(events).toEqual([{ type: 'reread', thread }])
  tick()
  await Bun.sleep(50)
  expect(events).toHaveLength(1)
  await close()
})

/** Starts `serve()` while capturing its 2 s TURN_END_MS poll callback so tests can tick it without real sleeps. */
function serveWithTick(deps: Partial<typeof liveDeps> = {}) {
  const real = globalThis.setInterval
  let tick: (() => void) | undefined
  const spy = spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
    if (ms === TURN_END_MS) {
      tick = fn
      const dummy = { unref() {} } as unknown as ReturnType<typeof setInterval>
      return dummy
    }
    return real(fn, ms, ...(args as []))
  }) as typeof setInterval)
  try {
    const served = serve(undefined, false, () => {}, undefined, deps)
    expect(tick).toBeDefined()
    return { ...served, tick: tick! }
  } finally {
    spy.mockRestore()
  }
}

// Guards: a session that never connects reading as starting for good on an open page, since no board changes when the wait runs out.
test('tells an open page when a session stops starting', async () => {
  stillStarting.add('slow')
  const { base, tick } = serveWithTick()
  const reader = (await fetch(`${base}/api/events`)).body!.pipeThrough(new TextDecoderStream()).getReader()
  let text = ''
  const boards = async (n: number) => { while ((text.match(/"type":"board"/g)?.length ?? 0) < n) text += (await reader.read()).value }
  tick()
  await boards(1)
  stillStarting.clear()
  tick()
  await boards(2)
  await reader.cancel()
}, 10_000)

// Guards: main going or coming back with nobody told, since neither changes the board: no notice, and no alert on the phone.
test('tells of a board when main goes, once, and when it is back', async () => {
  const { base, tick } = serveWithTick()
  const reader = (await fetch(`${base}/api/events`)).body!.pipeThrough(new TextDecoderStream()).getReader()
  let text = ''
  void (async () => { for (;;) { const { value, done } = await reader.read(); if (done) return; text += value } })().catch(() => {})
  const boards = () => text.match(/"type":"board"/g)?.length ?? 0
  const waitBoards = async (n: number) => {
    for (let i = 0; i < 200 && boards() < n; i++) await Bun.sleep(10)
    expect(boards()).toBe(n)
  }
  try {
    mainDown = 1
    tick()
    tick()
    await waitBoards(1)
    emit('main:bridge-registered', {})
    await waitBoards(2)
    await Bun.sleep(50)
    expect(boards()).toBe(2)
  } finally { mainDown = undefined; await reader.cancel() }
}, 10_000)

// Guards: the page told a session is starting after hydra has given up on it, or never told while it waits.
test('calls a session starting until it is given up on', () => {
  registry.set('slow-1', { sessionId: 'slow-1', tmuxName: 'slow', engine: 'claude', threadId: thread, sessionType: 'thread_owner', createdAt: Date.now(), adapter: { liveness: () => 'alive', isConnected: () => false } } as never)
  try {
    expect(startingSessions()).toContain('slow-1')
    registry.get('slow-1')!.deadAt = Date.now()
    expect(startingSessions()).not.toContain('slow-1')
  } finally {
    registry.delete('slow-1')
  }
})

// Guards: an answer typed on a guest's row, or a threadless child's, reaching the session whose thread it shares.
test('offers a reply only to the session its chat reaches', () => {
  const shared = 'web-00000000-0000-4000-8000-000000000077'
  const add = (sessionId: string, threadId: string, sessionType: string) => registry.set(sessionId, { sessionId, tmuxName: sessionId, engine: 'claude', threadId, sessionType } as never)
  add('host-1', shared, 'thread_owner')
  add('guest-1', shared, 'thread_guest')
  registry.setThread(shared, 'host-1')
  try {
    expect(ownThreads()).toContain('host-1')
    expect(ownThreads()).not.toContain('guest-1')
  } finally { registry.delete('guest-1'); registry.delete('host-1'); registry.deleteThread(shared) }
})

// Guards: Done leaving the reminder up, waking the session it was only to quiet, or logging an answer nobody gave.
test('Done clears what waits on the operator in a chat and sends the session nothing', async () => {
  const mine = 'web-00000000-0000-4000-8000-000000000078'
  const info = { sessionId: 'done-1', tmuxName: 'done', engine: 'claude', threadId: mine, sessionType: 'thread_owner', attentionAt: 5, createdAt: 1, progress: { needsYou: ['Look at the logs'], holder: 'you' as const, next: 'Look', at: 5 } }
  registry.set('done-1', info as never)
  const persist = spyOn(registry, 'persist').mockImplementation(() => {})
  const ended: unknown[] = [], off = on('session:operator-answered', ev => { ended.push(ev.dismissed) }, 'test')
  try {
    const { heard, base, post } = serve()
    const reader = (await fetch(`${base}/api/events`)).body!.pipeThrough(new TextDecoderStream()).getReader()
    changeQuiet({ kind: 'later', thread: mine, asks: ['Look at the logs'], until: Date.now() + 60_000 })
    changeQuiet({ kind: 'clear', thread: mine, session: 'done-2', asks: ['Reply'] })
    expect((await post('/api/quiet', { kind: 'done', thread: 'D123' })).status).toBe(400)
    expect((await post('/api/quiet', { kind: 'done', thread: mine })).status).toBe(200)
    expect(needsOperator(info, [])).toBe(false)
    expect([readQuiet().later[mine], readQuiet().done?.[mine]]).toEqual([undefined, undefined])
    expect(persist).toHaveBeenCalled()
    expect(heard).toHaveLength(0)
    expect(ended).toEqual([true])
    expect(answeredChange('done', { dismissed: true }).answered).toBeUndefined()
    for (let text = ''; !text.includes('"type":"board"');) text += (await reader.read()).value
    await reader.cancel()
  } finally { off(); persist.mockRestore(); registry.delete('done-1') }
})

// Guards: Done on one reminder closing the session's whole turn, an empty list clearing every reminder, or a cleared one coming back with the file.
test('Done on named reminders keeps them cleared without closing the session\'s turn', async () => {
  const mine = 'web-00000000-0000-4000-8000-000000000079'
  const info = { sessionId: 'done-2', tmuxName: 'done2', engine: 'claude', threadId: mine, sessionType: 'thread_owner', attentionAt: 5, createdAt: 1, progress: { needsYou: ['Look at the logs', 'Reply'], holder: 'you' as const, next: 'Look', at: 5 } }
  registry.set('done-2', info as never)
  try {
    const { post } = serve()
    expect((await post('/api/quiet', { kind: 'clear', thread: mine, session: 'done-2', asks: [] })).status).toBe(400)
    expect((await post('/api/quiet', { kind: 'clear', thread: mine, session: 'done-2', asks: [1] })).status).toBe(400)
    expect((await post('/api/quiet', { kind: 'clear', thread: mine, session: 'done-2', asks: ['Reply'] })).status).toBe(200)
    expect(Object.keys(readQuiet().done![mine]!['done-2']!)).toEqual(['Reply'])
    expect(needsOperator(info, [])).toBe(true)
  } finally { registry.delete('done-2') }
})

// Guards: Done on one overview item closing another, one asked anew since, a builder's, or one a card or a child's own item has come to since the page was read; the last one leaving the session waiting; or a bad body taken.
test('Done on an overview item clears just that one, and the chat\'s Done the rest', async () => {
  const mine = 'web-00000000-0000-4000-8000-000000000085'
  const items = [{ key: 'PR-1', move: 'the fix', holder: 'you', seen: 1 }, { key: 'PR-2', move: 'the docs', holder: 'you', seen: 1 }, { key: 'PR-3', move: 'build it', builder: 'kid', seen: 1 }, { key: 'PR-4', move: 'pick', holder: 'you', seen: 1 }, { key: 'PR-5', move: 'sign', holder: 'you', builder: 'child5', seen: 1 }, { key: 'PR-6', move: 'send it', holder: 'you', seen: 1 }]
  const info = { sessionId: 'done-5', tmuxName: 'done5', engine: 'claude', threadId: mine, sessionType: 'thread_owner', createdAt: 1, parentId: 'over-5', progress: { inFlight: '', needsYou: [], holder: 'you' as const, next: 'Send it', at: 5, overview: { at: 5, items } } }
  registry.set('done-5', info as never)
  const persist = spyOn(registry, 'persist').mockImplementation(() => {})
  const drawn = () => itemsOf({ name: 'done5', url: '', openLines: false, progress: info.progress as never }).items.map(i => i.key)
  registry.set('child-5', { ...info, sessionId: 'child-5', tmuxName: 'child5', threadId: 'web-00000000-0000-4000-8000-000000000086', progress: { ...info.progress, overview: { at: 5, items: [{ key: 'PR-5', move: 'sign it', holder: 'you', seen: 1 }] } } } as never)
  // Its item PR-6 follows done5, whose turn is the operator's: done5's own PR-6 is listed under it.
  registry.set('over-5', { ...info, sessionId: 'over-5', tmuxName: 'over5', threadId: 'web-00000000-0000-4000-8000-000000000087', progress: { ...info.progress, overview: { at: 5, items: [{ key: 'PR-6', move: 'wait', builder: 'done5', seen: 1 }] } } } as never)
  _setHydraConfigForTesting({ ...currentHydraConfig(), decisions: { enabled: true } } as never)
  appendLog(STATE_DIR, { event: 'asked', kind: 'ask', id: 'done-card', session: 'done5', thread: mine, messageId: 'm1', question: 'Which?', options: ['x', 'y'], pick: 'a', case: 'PR-4', at: new Date().toISOString() } as never)
  const clear = (more: object) => ({ kind: 'clear-item', thread: mine, session: 'done-5', key: 'PR-1', ask: 'the fix', ...more })
  try {
    const { post } = serve()
    for (const bad of [{ session: '' }, { key: 7 }, { key: '' }, { ask: undefined }]) expect((await post('/api/quiet', clear(bad))).status).toBe(400)
    expect((await post('/api/quiet', clear({ ask: 'the old words' }))).status).toBe(200)
    expect(drawn()).toEqual(['PR-1', 'PR-2', 'PR-3', 'PR-4', 'PR-5', 'PR-6'])
    for (const held of [{ key: 'PR-4', ask: 'pick' }, { key: 'PR-5', ask: 'sign' }, { key: 'PR-6', ask: 'send it' }]) expect((await post('/api/quiet', clear(held))).status).toBe(200)
    expect((await post('/api/quiet', clear({}))).status).toBe(200)
    expect([drawn(), needsOperator(info as never, [])]).toEqual([['PR-2', 'PR-3', 'PR-4', 'PR-5', 'PR-6'], true])
    expect(persist).toHaveBeenCalled()
    const all = items.map(i => ({ session: 'done-5', key: i.key, ask: i.move }))
    expect((await post('/api/quiet', { kind: 'done', thread: mine, items: all })).status).toBe(200)
    expect(drawn()).toEqual(['PR-3', 'PR-4', 'PR-5', 'PR-6'])
  } finally { persist.mockRestore(); _setHydraConfigForTesting(undefined); rmSync(join(STATE_DIR, DECISIONS_LOG)); registry.delete('done-5'); registry.delete('child-5'); registry.delete('over-5') }
})

// Guards: Done taking an item its session added after the page was drawn, one the page did not name (an older page names none), or a bad list.
test.each([['done', {}], ['clear', { session: 'done-7', last: true, asks: ['the fix'] }]])('%s clears only the overview items the page showed', async (kind, more) => {
  const mine = 'web-00000000-0000-4000-8000-000000000089'
  const info = { sessionId: 'done-7', tmuxName: 'done7', engine: 'claude', threadId: mine, sessionType: 'thread_owner', createdAt: 1, progress: { inFlight: '', needsYou: [], holder: 'you' as const, next: 'Review it', at: 5, overview: { at: 5, items: [{ key: 'PR-1', move: 'the fix', holder: 'you' as const, seen: 1 }, { key: 'NEW', move: 'approve the wire', holder: 'you' as const, seen: 2 }] } } }
  registry.set('done-7', info as never)
  const persist = spyOn(registry, 'persist').mockImplementation(() => {})
  const drawn = () => itemsOf({ name: 'done7', url: '', openLines: false, progress: info.progress as never }).items.map(i => i.key)
  try {
    const { post } = serve(), press = async (list: object) => (await post('/api/quiet', { kind, thread: mine, ...more, ...list })).status
    for (const items of [null, 7, [{ session: 'done-7', key: 'PR-1' }]]) expect(await press({ items })).toBe(400)
    expect([await press({}), drawn()]).toEqual([200, ['PR-1', 'NEW']])
    expect([await press({ items: [{ session: 'done-7', key: 'PR-1', ask: 'The  fix' }] }), drawn()]).toEqual([200, ['NEW']])
    expect(needsOperator(info as never, [])).toBe(true)
  } finally { persist.mockRestore(); registry.delete('done-7') }
})

// Guards: Done on a session's last item closing its turn while a decision card still waits in its thread.
test('Done on an item leaves the turn open while a card waits', async () => {
  const mine = 'web-00000000-0000-4000-8000-00000000008c'
  const info = { sessionId: 'done-10', tmuxName: 'done10', engine: 'claude', threadId: mine, sessionType: 'thread_owner', createdAt: 1, progress: { inFlight: '', needsYou: [], holder: 'you' as const, next: 'Review it', at: 5, overview: { at: 5, items: [{ key: 'PR-1', move: 'the fix', holder: 'you' as const, seen: 1 }] } } }
  registry.set('done-10', info as never)
  const persist = spyOn(registry, 'persist').mockImplementation(() => {})
  _setHydraConfigForTesting({ ...currentHydraConfig(), decisions: { enabled: true } } as never)
  appendLog(STATE_DIR, { event: 'asked', kind: 'ask', id: 'done-card-2', session: 'done10', thread: mine, messageId: 'm2', question: 'Which?', options: ['x', 'y'], pick: 'a', at: new Date().toISOString() } as never)
  try {
    expect((await serve().post('/api/quiet', { kind: 'clear-item', thread: mine, session: 'done-10', key: 'PR-1', ask: 'the fix' })).status).toBe(200)
    expect([youKeys(info.progress.overview), standingProgress(info as never)?.holder]).toEqual([[], 'you'])
  } finally { persist.mockRestore(); _setHydraConfigForTesting(undefined); rmSync(join(STATE_DIR, DECISIONS_LOG)); registry.delete('done-10') }
})

// Guards: Done on one of two items of the same words, or a repeat of it, bringing the other back from Later; or the last leaving its words put off.
test('Done on an item leaves another of the same words put off', async () => {
  const mine = 'web-00000000-0000-4000-8000-00000000008d'
  registry.set('done-11', { sessionId: 'done-11', tmuxName: 'done11', engine: 'claude', threadId: mine, sessionType: 'thread_owner', createdAt: 1, progress: { inFlight: '', needsYou: [], holder: 'you', next: 'Review', at: 5, overview: { at: 5, items: ['PR-1', 'PR-2'].map(key => ({ key, move: 'the fix', holder: 'you', seen: 1 })) } } } as never)
  const persist = spyOn(registry, 'persist').mockImplementation(() => {})
  try {
    const { post } = serve()
    changeQuiet({ kind: 'later', thread: mine, asks: ['the fix'], until: Date.now() + 60_000 })
    const putOff = async (key: string) => { await post('/api/quiet', { kind: 'clear-item', thread: mine, session: 'done-11', key, ask: 'the fix' }); return !!readQuiet().later[mine] }
    expect([await putOff('PR-1'), await putOff('PR-1'), await putOff('PR-2')]).toEqual([true, true, false])
  } finally { persist.mockRestore(); registry.delete('done-11') }
})

// Guards: a second press on a cleared item closing its session's turn because another session has an item of the same key and words.
test('a repeat Done on an item leaves the turn alone when only another session has that item', async () => {
  const mine = 'web-00000000-0000-4000-8000-00000000008a'
  const progress = (items: object[]) => ({ inFlight: '', needsYou: [], holder: 'you' as const, next: 'Look', at: 5, overview: { at: 5, items } })
  const info = { sessionId: 'done-8', tmuxName: 'done8', engine: 'claude', threadId: mine, sessionType: 'thread_owner', createdAt: 1, progress: progress([]) }
  registry.set('done-8', info as never)
  registry.set('done-9', { ...info, sessionId: 'done-9', tmuxName: 'done9', threadId: 'web-00000000-0000-4000-8000-00000000008b', progress: progress([{ key: 'PR-1', move: 'the fix', holder: 'you', seen: 1 }]) } as never)
  try {
    expect((await serve().post('/api/quiet', { kind: 'clear-item', thread: mine, session: 'done-8', key: 'PR-1', ask: 'the fix' })).status).toBe(200)
    expect(standingProgress(info as never)?.holder).toBe('you')
  } finally { registry.delete('done-8'); registry.delete('done-9') }
})

// Guards: a session's last item cleared by a page that thought it had more, its turn still saying "On you"; or one dated ahead of the clock back on the next send.
test('Done on an item closes the turn when nothing else waits, and holds whatever the item\'s own date', async () => {
  const mine = 'web-00000000-0000-4000-8000-000000000088', since = Date.now() + 3600_000
  const info = { sessionId: 'done-6', tmuxName: 'done6', engine: 'claude', threadId: mine, sessionType: 'thread_owner', createdAt: 1, progress: { inFlight: '', needsYou: [], holder: 'you' as const, next: 'Review it', at: 5, overview: { at: 5, items: [{ key: 'PR-1', move: 'it', holder: 'you' as const, seen: 1, since }] } } }
  registry.set('done-6', info as never)
  const persist = spyOn(registry, 'persist').mockImplementation(() => {})
  try {
    const { post } = serve(), clear = (ask: string) => post('/api/quiet', { kind: 'clear-item', thread: mine, session: 'done-6', key: 'PR-1', ask })
    expect((await clear('it')).status).toBe(200)
    expect(standingProgress(info)?.holder).toBeUndefined()
    // Pressed again on a page behind: nothing matches, so its turn stays.
    Object.assign(info, { lastOperatorMessageAt: 1 })
    expect((await clear('it, as it was')).status).toBe(200)
    expect(standingProgress(info)?.holder).toBe('you')
    const again = parseProgress({ in_flight: '', next: 'Wait', needs_you: [], holder: 'me', overview: { items: [{ key: 'PR-1', move: 'it', holder: 'you', since: new Date(since).toISOString() }] } } as never, Date.now(), info.progress as never)
    expect(again.kind === 'set' && openNeed(again)).toBe(false)
  } finally { persist.mockRestore(); registry.delete('done-6') }
})

// Guards: Done for a session closing another session's turn in the same chat, or an empty session id clearing the chat.
test('Done for a session dismisses only that session', async () => {
  const mine = 'web-00000000-0000-4000-8000-000000000083'
  const make = (id: string) => ({ sessionId: id, tmuxName: id, engine: 'claude', threadId: mine, sessionType: 'thread_owner', attentionAt: 5, createdAt: 1, progress: { needsYou: ['Look'], holder: 'you' as const, next: 'Look', at: 5 } })
  const [a, b] = [make('done-3'), make('done-4')]
  registry.set('done-3', a as never); registry.set('done-4', b as never)
  const persist = spyOn(registry, 'persist').mockImplementation(() => {})
  try {
    const { post } = serve()
    changeQuiet({ kind: 'later', thread: mine, asks: ['Look', 'Other'], until: Date.now() + 60_000 })
    for (const bad of [{ session: '', asks: ['Look'] }, { session: 'done-3' }, { session: 7, asks: ['Look'] }, { asks: [] }, { asks: ['Look'] }, { session: 'done-3', asks: ['Look'], last: false }]) expect((await post('/api/quiet', { kind: 'clear', thread: mine, ...bad })).status).toBe(400)
    expect((await post('/api/quiet', { kind: 'clear', thread: mine, session: 'done-3', last: true, asks: ['Look'] })).status).toBe(200)
    expect([needsOperator(a, []), needsOperator(b, [])]).toEqual([false, true])
    expect([readQuiet().later[mine], readQuiet().done?.[mine]]).toEqual([{ Other: expect.any(Number) }, undefined])
  } finally { persist.mockRestore(); registry.delete('done-3'); registry.delete('done-4') }
})

// Guards: a cleared reminder coming back once it is old, while its idle session still lists it.
test('a cleared reminder stays cleared however long ago', () => {
  const thread = 'web-00000000-0000-4000-8000-000000000082'
  changeQuiet({ kind: 'clear', thread, session: 'done-2', asks: ['Look'] })
  expect(Object.keys(readQuiet(undefined, Date.now() + 365 * 24 * 3600_000).done![thread]!['done-2']!)).toEqual(['Look'])
})

// Guards: a chat-wide Done leaving the per-reminder clears, which would hide a reminder its session asks again with the same time; or a reply forgetting them, which brings a cleared reminder back at once.
test('only the chat-wide Done forgets a chat\'s per-reminder clears', () => {
  const thread = 'web-00000000-0000-4000-8000-000000000084'
  changeQuiet({ kind: 'clear', thread, session: 'done-2', asks: ['Look'] })
  answeredLater(thread)
  expect(Object.keys(readQuiet().done![thread]!['done-2']!)).toEqual(['Look'])
  answeredLater(thread, undefined, true)
  expect(readQuiet().done?.[thread]).toBeUndefined()
})

// Guards: a chat that ended keeping its cleared reminders for ever.
test('a chat that ended drops its cleared reminders', () => {
  const gone = 'web-00000000-0000-4000-8000-000000000080', kept = 'web-00000000-0000-4000-8000-000000000081'
  changeQuiet({ kind: 'clear', thread: gone, session: 'done-2', asks: ['Look'] })
  changeQuiet({ kind: 'clear', thread: kept, session: 'done-2', asks: ['Look'] })
  changeQuiet({ kind: 'mute', thread: kept, until: null }, thread => thread === gone)
  expect([gone in readQuiet().done!, Object.keys(readQuiet().done![kept]!['done-2']!)]).toEqual([false, ['Look']])
})

// Guards: a button on a Blocked row, which has no action and can only answer with a refusal.
test('offers a button only where one does something', () => {
  const row = (state: string) => ({ status: { state, actionable: true, url: '' } })
  const board = withRealButtons({ sessions: [{ ...row('blocked'), children: [row('plan_mode')] }] } as never)
  expect([board.sessions[0]!.status.actionable, board.sessions[0]!.children![0]!.status.actionable]).toEqual([false, true])
})

// Guards: an answer missing from Decisions until the agent writes it to its log, which a turn under way can hold up for minutes.
test('Decisions shows an answer the page sent before any log holds it', async () => {
  const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
  web.onMessage(async () => {})
  const server = startWebServer(web.page, 0, '', { ...liveDeps, takes: () => true, isThreadId: () => true, revive: async () => undefined })
  stops.push(server.stop)
  const base = `http://127.0.0.1:${server.port}`, theirs = 'web-00000000-0000-4000-8000-0000000000d1'
  const { id } = await (await fetch(`${base}/api/chats/${theirs}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'k', text: 'Use B' }) })).json() as { id: string }
  const file = progressDayFile(STATE_DIR, Date.now())
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), session: 'otter', session_id: 's1', thread_id: theirs, key: 'otter', turn: true, answered: true, asks: ['A or B?'], message: id })}\n`)
  try {
    const { calls } = await (await fetch(`${base}/api/decisions`)).json() as { calls: { question: string; answer: string }[] }
    expect(calls.map(c => [c.question, c.answer])).toEqual([['A or B?', 'Use B']])
  } finally { rmSync(file) }
})

// Guards: a write that forgets to ask, so hydra acts for the page while the web gateway is off.
test('with the web gateway off every write is refused but a restart and the phone\'s alert address', async () => {
  const { base, post } = serve(undefined, true)
  const said = async (path: string) => ((await (await post(path, {})).json()) as { error: string }).error
  const chat = `/api/chats/${thread}`
  for (const path of ['/api/sessions', '/api/sessions/s1/fix', `${chat}/messages`, `${chat}/act`, `${chat}/keys`, '/api/push/test', '/api/settings/model', '/api/settings/computers', '/api/anything-new'])
    expect([path, await said(path)]).toEqual([path, 'hydra is not taking messages: no web operator, or [gateways.web] is off'])
  const upload = await fetch(`${base}${chat}/files?name=a.txt`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'x' })
  // Reading goes on.
  expect([upload.status, (await fetch(`${base}${chat}`)).status]).toEqual([409, 200])
  // This door's own answer, not the gateway's.
  expect(await said('/api/push')).toBe('alerts are turned on from the phone')
  const refusal = spyOn(liveSettings, 'refusal').mockReturnValue('hydra.toml does not load' as never), restart = spyOn(liveSettings, 'restart').mockImplementation(() => {})
  try { expect(await said('/api/settings/restart')).toBe('hydra.toml does not load') } finally { refusal.mockRestore(); restart.mockRestore() }
})

// Guards: a message that was let in and then waited going out after the gateway was turned off, or bringing its session back for nothing.
test.each([['behind another', 1, 0], ['for its session', 2, 1]])('a message still waiting %s when the web gateway is turned off does not go', async (_, asked, revived) => {
  const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] }), heard: string[] = []
  web.onMessage(async msg => { heard.push(msg.content) })
  let left = asked, revives = 0
  const server = startWebServer(web.page, 0, '', { ...liveDeps, takes: () => left-- > 0, isThreadId: () => true, revive: async () => { revives++; return undefined } })
  stops.push(server.stop)
  const res = await fetch(`http://127.0.0.1:${server.port}/api/chats/${thread}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'k', text: 'too late' }) })
  expect([res.status, heard, revives]).toEqual([409, [], revived])
})

// Guards: the page told to wait on nothing for a message the session gets, or on a session for one hydra answers.
test('a posted message is marked a command only when hydra answers it', async () => {
  const { post, base } = serve()
  await post(`/api/chats/${thread}/messages`, { key: 'bang', text: '!retry' })
  await post(`/api/chats/${thread}/messages`, { key: 'list', text: 'list sessions' })
  const read = await (await fetch(`${base}/api/chats/${thread}`)).json() as { messages: { text: string; command?: true }[] }
  expect(['!retry', 'list sessions'].map(t => !!read.messages.find(m => m.text === t)!.command)).toEqual([false, true])
})

// Guards: a file sent at Start not reaching the first prompt or the topic's message, or a repeat of the start making a second session.
test('a start with a file puts it in the first prompt and under the topic, once for two of one key', async () => {
  const received: Array<{ promptPrefix?: string; attachments?: ReadonlyArray<{ name: string; data: Uint8Array }> }> = []
  let let_go = () => {}
  const held = new Promise<void>(done => { let_go = done })
  const spy = spyOn(lifecycle, 'doSpawnSession').mockImplementation((async (_topic: string, _chat: unknown, _message: unknown, opts: { promptPrefix?: string; attachments?: ReadonlyArray<{ name: string; data: Uint8Array }> }) => { received.push(opts); await held; return { threadId: thread, sessionId: 'first', name: 'sage', url: '' } }) as any)
  try {
    const { base, post } = serve(undefined, false, undefined, runHomeSpawnAction)
    const { id } = await (await fetch(`${base}/api/chats/new/files?name=a.txt`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'hello' })).json() as { id: string }
    const start = { key: 'with-file', topic: 'look at this', files: [id] }
    const first = post('/api/sessions', start)
    while (!received.length) await Bun.sleep(5)
    // Another start may not take the file while the first still runs.
    expect((await post('/api/sessions', { ...start, key: 'another' })).status).toBe(422)
    let_go()
    expect(await (await first).json()).toEqual({ threadId: thread })
    expect(await (await post('/api/sessions', start)).json()).toEqual({ threadId: thread })
    expect(received).toHaveLength(1)
    expect(received[0]!.attachments).toHaveLength(1)
    expect(received[0]!.attachments![0]!.name).toBe('a.txt')
    expect(Buffer.from(received[0]!.attachments![0]!.data).toString('utf8')).toBe('hello')
    expect(filesOf(thread, 'task-first').map(f => f.name)).toEqual(['a.txt'])
    expect((await post('/api/sessions', { key: 'gone', topic: 'x', files: ['not-there'] })).status).toBe(422)
    expect((await post('/api/sessions', { key: 'bad', topic: 'x', files: [1] })).status).toBe(400)
  } finally { spy.mockRestore() }
})

// Guards: a resumed session's model never asked about, its conversation read under the record that ended.
test('a resumed session is asked which model it runs, with the one it was launched with', () => {
  const asked: (string | undefined)[] = []
  const chat = chatOf(thread, [{ ...record('a'), claudeSessionId: 'c', endedAt: at(1) }, { ...record('b'), claudeSessionId: 'c', model: 'm' }], () => ({ ...quiet, chat: () => null, otherModel: r => { asked.push(r.model); return { asked: 'm', running: 'n' } } }))
  expect([asked, chat.otherModel]).toEqual([['m'], { asked: 'm', running: 'n' }])
})

// Guards: a browser left to make up the tab's icon, since the page names none in its own HTML.
test('names a tab icon in its HTML and serves it', async () => {
  const { base } = serve()
  // And the name a browser asks for unprompted.
  const [icon, unasked] = [await fetch(`${base}/favicon.png`), await fetch(`${base}/favicon.ico`)]
  expect([(await buildPage()).includes('<link rel="icon" href="/favicon.png?v='), icon.headers.get('content-type'), unasked.headers.get('content-type')]).toEqual([true, 'image/png', 'image/png'])
})

// Guards: a step that shows late or only at the next 15 s read, and a quiet log read over and over.
test('a chat is told to read again each time its log has grown', () => {
  const dir = join(claudeConfigDir(), 'sessions'), file = join(dir, 'web-grow.json')
  const logs = join(claudeConfigDir(), 'projects', 'web-grow'), log = join(logs, 'grow.jsonl')
  mkdirSync(dir, { recursive: true })
  mkdirSync(logs, { recursive: true })
  writeFileSync(file, JSON.stringify({ sessionId: 'grow', status: 'busy', statusUpdatedAt: 1, pid: process.pid, tmux: `${mainTmux()}:@1.%1` }))
  const seen = new Map<string, number>()
  try {
    writeFileSync(log, 'a\n')
    expect(grownLogs(seen)).toEqual([])
    for (const line of ['b\n', 'c\n']) {
      appendFileSync(log, line)
      expect(grownLogs(seen)).toEqual([DEFAULT_SESSION_CHANNEL])
      expect(grownLogs(seen)).toEqual([])
    }
  } finally { rmSync(file, { force: true }); rmSync(logs, { recursive: true, force: true }) }
})

// Guards: an event stream held back by compression, a file changed on its way down, or a browser that can't unzip being sent gzip.
test('only the page and JSON answers are compressed, for a browser that takes it', async () => {
  const big = 'x'.repeat(5000), takes = new Request('http://h/', { headers: { 'accept-encoding': 'gzip, br' } })
  const json = await compressed(takes, Response.json({ big }, { status: 409 }))
  expect([json.status, json.headers.get('content-encoding')]).toEqual([409, 'gzip'])
  const bytes = new Uint8Array(await json.arrayBuffer())
  expect(bytes.length).toBeLessThan(200)
  expect(JSON.parse(new TextDecoder().decode(Bun.gunzipSync(bytes)))).toEqual({ big })
  for (const [req, res] of [
    [new Request('http://h/'), Response.json({ big })],
    [takes, new Response(big, { headers: { 'content-type': 'text/event-stream' } })],
    [takes, new Response(big, { headers: { 'content-type': 'application/json', 'content-disposition': 'attachment' } })],
  ] as const) expect((await compressed(req, res)).headers.get('content-encoding')).toBeNull()
})

// Guards: one chat reading or typing into another's terminal, or into an ended one; a held guest not named; `session` ignored.
test('shows and types into a chat\'s own terminals only', async () => {
  const mine = 'web-00000000-0000-4000-8000-0000000000e1', other = 'web-00000000-0000-4000-8000-0000000000e2'
  const add = (sessionId: string, threadId: string, sessionType: string, live: string, dead = false) => registry.set(sessionId, { sessionId, tmuxName: sessionId, engine: 'claude', threadId, sessionType, createdAt: Date.now(),
    adapter: { liveness: () => dead ? 'dead' : 'alive', isConnected: () => false, turn: () => ({ live }) } } as never)
  add('t-owner', mine, 'thread_owner', 'idle')
  add('t-critic', mine, 'thread_guest', 'blocked')
  add('t-ended', mine, 'thread_guest', 'idle', true)
  add('t-foreign', other, 'thread_guest', 'idle')
  registry.setThread(mine, 't-owner')
  const screen = spyOn(hosts.local, 'screen').mockImplementation(async pane => `screen of ${pane.tmuxName}`)
  const interact = spyOn(hosts.local, 'interact').mockImplementation(async () => {})
  try {
    const { base, post } = serve()
    const read = (query = '') => fetch(`${base}/api/chats/${mine}/screen${query}`)
    expect(await (await read()).json()).toMatchObject({ session: 't-owner', text: 'screen of t-owner', terminals: [{ id: 't-owner', role: 'owner' }, { id: 't-critic', role: 'guest', blocked: true }] })
    const listed = (await (await read()).json() as { terminals: { blocked?: true }[] }).terminals
    expect([listed.length, listed[0]!.blocked]).toEqual([2, undefined])
    expect(await (await read('?session=t-critic')).json()).toMatchObject({ session: 't-critic', text: 'screen of t-critic' })
    for (const session of ['t-foreign', 't-ended', 'nobody']) {
      expect((await read(`?session=${session}`)).status).toBe(404)
      expect((await post(`/api/chats/${mine}/keys`, { session, text: 'y' })).status).toBe(409)
    }
    expect(interact).not.toHaveBeenCalled()
    expect((await post(`/api/chats/${mine}/keys`, { session: 't-critic', key: 'Enter' })).status).toBe(200)
    expect(interact.mock.calls.map(c => c[0].tmuxName)).toEqual(['t-critic'])
    // A screen that cannot be read still leaves the others to choose.
    screen.mockImplementationOnce(async () => { throw new Error('tmux is busy') })
    const unread = await read()
    expect([unread.status, await unread.json()]).toMatchObject([503, { error: 'the terminal could not be read: tmux is busy', terminals: [{ id: 't-owner' }, { id: 't-critic' }] }])
    // With the chat's own gone, its guest is still shown; with no guest either, nothing is.
    registry.delete('t-owner')
    expect(await (await read()).json()).toMatchObject({ session: 't-critic', terminals: [{ id: 't-critic' }] })
    registry.delete('t-critic')
    expect((await read()).status).toBe(404)
  } finally {
    screen.mockRestore()
    interact.mockRestore()
    for (const id of ['t-owner', 't-critic', 't-ended', 't-foreign']) registry.delete(id)
    registry.deleteThread(mine)
  }
})

// Guards: a chat missing its soonest wait, returning a stale 304 after a wait changes or clears, or failing to push SSE reread on wait changes.
test('exposes the soonest wait on ChatResponse, invalidates cursor rev on wait changes, and pushes reread over SSE', async () => {
  const waitThread = 'web-00000000-0000-4000-8000-0000000000f1'
  const baseChat: ChatResponse = { messages: [said('1', 1)], notices: [], activity: [] }
  const first = sliceChat(baseChat, new URLSearchParams())!
  const withWait = sliceChat({ ...baseChat, wait: { at: at(2), why: 'check CI' } }, new URLSearchParams(first.cursor))!
  expect([withWait.incremental, withWait.wait]).toEqual([true, { at: at(2), why: 'check CI' }])
  const changed = sliceChat({ ...baseChat, wait: { at: at(3), why: 'retry' } }, new URLSearchParams(withWait.cursor))!
  expect([changed.incremental, changed.wait]).toEqual([true, { at: at(3), why: 'retry' }])
  expect(sliceChat({ ...baseChat, wait: { at: at(3), why: 'retry' } }, new URLSearchParams(changed.cursor))).toBeUndefined()
  const cleared = sliceChat(baseChat, new URLSearchParams(changed.cursor))!
  expect([cleared.incremental, cleared.wait]).toEqual([true, undefined])

  const { base } = serve()
  const { events, close } = await heardBy(base)
  threadRegistry.recordSpawn(waitThread, { topic: 'wait test', respawnCount: 0, sessionId: 'w-1', tmuxName: 'wren', originType: 'spawn', engine: 'claude', label: undefined, initiator: 'sam' })
  try {
    const later = { id: 'w-late', at: at(3), why: 'later', note: 'secret', setAt: at(1), setBy: 'wren' }
    const sooner = { id: 'w-soon', at: at(2), why: 'check CI', note: 'secret', setAt: at(1), setBy: 'wren' }
    storeWaits(waitThread, [later, sooner])
    expect(liveDeps.chat(waitThread, new Map()).wait).toEqual({ at: at(2), why: 'check CI' })
    await until(() => events.some(e => e.type === 'reread' && e.thread === waitThread))
    removeWaits(waitThread, [sooner])
    expect(liveDeps.chat(waitThread, new Map()).wait).toEqual({ at: at(3), why: 'later' })
    await until(() => events.filter(e => e.type === 'reread' && e.thread === waitThread).length >= 2)
    removeWaits(waitThread, [later])
    expect(liveDeps.chat(waitThread, new Map()).wait).toBeUndefined()
    await until(() => events.filter(e => e.type === 'reread' && e.thread === waitThread).length >= 3)
  } finally {
    await close()
    threadRegistry.delete(waitThread)
  }
})
