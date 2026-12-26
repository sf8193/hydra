// Writing to a web chat whose session has ended: the session comes back first, then the message is sent. The spawn is stubbed
// through recovery.ts's seam.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { fixSession } from '../../app/home-actions.js'
import { reviveDeps, _resetRecoveryDeps, _setRecoveryDeps } from '../../app/recovery.js'
import { killsInProgress } from '../../app/lifecycle/kill.js'
import { liveDeps, startWebServer } from '../../app/web-server.js'
import { chatState } from '../../app/web-sessions.js'
import { WebGateway } from '../../gateways/web.js'
import { DEFAULT_SESSION_CHANNEL } from '../../infra/config.js'
import { emit } from '../../infra/event-bus.js'
import { _resetBackoff, recordFailure } from '../../infra/recovery-backoff.js'
import { _setDaemonStartedAtForTesting } from '../../sessions/occupancy.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { withThreadLock } from '../../sessions/specialists.js'
import { fakeAdapter } from './test-harness.js'
import './arm-gate.js'

process.stderr.write = (() => true) as any

let n = 0
let spawns = 0
const stops: (() => void)[] = []
const threads: string[] = []
const realThreadExists = reviveDeps.threadExists

function occupant(threadId: string, sessionId: string, liveness: 'alive' | 'dead', createdAt = Date.now() - (liveness === 'dead' ? 600_000 : 0)) {
  registry.set(sessionId, { sessionId, tmuxName: sessionId, topic: 't', threadId, createdAt, lastActive: 1, listening: false,
    engine: 'claude', sessionType: 'thread_owner', adapter: fakeAdapter({ liveness: () => liveness }) } as unknown as SessionInfo)
  registry.setThread(threadId, sessionId)
}

/** A web thread whose one session ran and is gone, unless `alive`. */
function seed(o: { alive?: boolean } = {}): string {
  const threadId = `web-00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`
  threadRegistry.threads.set(threadId, { threadId, topic: 'notes', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0,
    sessionHistory: [{ sessionId: `old-${n}`, tmuxName: `old-${n}`, originType: 'spawn', startedAt: 1, endedAt: o.alive ? undefined : 2, messageCount: 0, engine: 'claude' }] } as any)
  occupant(threadId, `old-${n}`, o.alive ? 'alive' : 'dead')
  threads.push(threadId)
  return threadId
}

beforeEach(() => {
  spawns = 0
  _setDaemonStartedAtForTesting(0)
  reviveDeps.threadExists = async () => true
  const spawn = async (threadId: string) => {
    const sessionId = `new-${++spawns}-${n}`
    occupant(threadId, sessionId, 'alive')   // registered while the launch is still going, as a real spawn is
    await Bun.sleep(100)
    return { name: sessionId, sessionId, threadId, url: '' }
  }
  _setRecoveryDeps({
    doSpawnSession: (async (...args: any[]) => spawn(args[3].existingThreadId)) as any, tryResume: async () => null,
    tryRespawn: (async (threadId: string) => spawn(threadId)) as any,
  })
})
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
  _resetRecoveryDeps(); _resetBackoff(); _setDaemonStartedAtForTesting(undefined)
  reviveDeps.threadExists = realThreadExists
  for (const t of threads.splice(0)) { registry.delete(registry.getByThread(t)!); registry.deleteThread(t); threadRegistry.threads.delete(t) }
})

function serve() {
  const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
  const heard: [string, string | undefined][] = []
  web.onMessage(async msg => { heard.push([msg.content, registry.getByThread(msg.channelId)]) })
  const server = startWebServer(web.page, 0, '', { ...liveDeps, takes: () => true, isThreadId: (id: string) => web.isThreadId(id) })
  stops.push(server.stop)
  const base = `http://127.0.0.1:${server.port}`
  const send = (thread: string, key: string, text: string) => fetch(`${base}/api/chats/${thread}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, text }) })
  return { base, heard, send }
}

test('writing to an ended chat brings one session back and delivers each message to it once, in order, a retry included', async () => {
  const { heard, send } = serve()
  const thread = seed()
  expect(chatState(thread)).toBe('ended')
  const first = send(thread, 'a', 'one')
  await Bun.sleep(30)   // mid-revive: the new session is already registered
  const answers = await Promise.all([first, send(thread, 'b', 'two'), send(thread, 'a', 'one')])
  expect(answers.map(r => r.status)).toEqual([200, 200, 200])
  expect(spawns).toBe(1)
  expect(heard).toEqual([['one', `new-1-${n}`], ['two', `new-1-${n}`]])
  expect(chatState(thread)).toBe('live')
})

test('a message sent while hydra is already bringing the session back waits for that one, and is delivered to it once', async () => {
  const { heard, send } = serve()
  const thread = seed()
  // What boot recovery does: it holds the thread's lock while it starts the session.
  const recovering = withThreadLock(thread, async () => { await Bun.sleep(100); occupant(thread, `recovered-${n}`, 'alive') })
  const answer = await send(thread, 'a', 'one')
  await recovering
  expect(answer.status).toBe(200)
  expect(spawns).toBe(0)
  expect(heard).toEqual([['one', `recovered-${n}`]])
})

test('a refused revive says why, delivers nothing, and the same key may try again', async () => {
  const { heard, send } = serve()
  const thread = seed()
  reviveDeps.threadExists = async () => false
  const refused = await send(thread, 'a', 'one')
  expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([409, `thread ${thread} is gone`])
  expect(heard).toEqual([])
  reviveDeps.threadExists = async () => true
  expect((await send(thread, 'a', 'one')).status).toBe(200)
  expect(heard).toHaveLength(1)
})

test('fixing a crashed session brings its thread back once and takes its crash off Home', async () => {
  const thread = seed()
  const last = threadRegistry.threads.get(thread)!.sessionHistory[0]!
  Object.assign(last, { endedAs: 'died from crash', endedAt: Date.now() })
  registry.delete(last.sessionId)
  const crashed = () => threadRegistry.unseenCrashes().some(c => c.thread.threadId === thread)
  expect(crashed()).toBe(true)
  expect(await fixSession(last.sessionId, 'disconnected', 'sam')).toBe('it has crashed since')
  expect(await fixSession(last.sessionId, 'crashed', 'sam')).toBeUndefined()
  expect(spawns).toBe(1)
  // The real spawn records the new session in the thread's history, which is what takes the crash line off.
  threadRegistry.recordSpawn(thread, { topic: 'notes', respawnCount: 1, sessionId: registry.getByThread(thread)!, tmuxName: 'x', originType: 'resurrect', engine: 'claude', label: undefined })
  expect(crashed()).toBe(false)
  expect(await fixSession('nobody', 'crashed', 'sam')).toBe('that session is gone')
})

test('only an ended chat is revived: not main\'s, a live session\'s, or one no session ran in', async () => {
  const { send } = serve()
  const alive = seed({ alive: true })
  expect([chatState(alive), chatState(DEFAULT_SESSION_CHANNEL), chatState('web-00000000-0000-4000-8000-999999999999')]).toEqual(['live', 'live', 'live'])
  await send(alive, 'a', 'hi')
  expect(spawns).toBe(0)
})

test('the chat says it has ended, and an open page is told to read again when its session comes or goes', async () => {
  const { base } = serve()
  const thread = seed()
  expect(await (await fetch(`${base}/api/chats/${thread}`)).json()).toMatchObject({ ended: true })
  const reader = (await fetch(`${base}/api/events`)).body!.pipeThrough(new TextDecoderStream()).getReader()
  await reader.read()
  emit('session:bridge-registered', { sessionId: 's', threadId: thread })
  expect((await reader.read()).value).toContain(`{"type":"reread","thread":"${thread}"}`)
  emit('session:marked-dead', { sessionId: registry.getByThread(thread)!, tmuxName: 'x' })
  expect((await reader.read()).value).toContain(`{"type":"reread","thread":"${thread}"}`)
  await reader.cancel()
})

// Guards: `respawn` in an ended chat resumed the old session first, then refused because one was running.
test('a command about the ended session reaches hydra without bringing the session back; other text brings it back', async () => {
  const { heard, send } = serve()
  const chat = seed()
  for (const command of ['respawn', 'resume', 'kill']) expect((await send(chat, command, command)).status).toBe(200)
  expect([spawns, heard.map(h => h[0])]).toEqual([0, ['respawn', 'resume', 'kill']])
  await send(chat, 'k', 'review my changes')
  expect(spawns).toBe(1)
})

// Guards: with a session running but not connected, or waiting after failed starts, `resume` was refused with the advice to type `resume`.
test('where the session can\'t be brought back now, a message is refused, and the commands that fix it still reach hydra', async () => {
  const { heard, send } = serve()
  const unconnected = seed(), waiting = seed()
  occupant(unconnected, registry.getByThread(unconnected)!, 'alive', 1)
  recordFailure(waiting, 'no tmux')
  for (const chat of [unconnected, waiting]) {
    expect(chatState(chat)).toBe('blocked')
    expect((await send(chat, 'a', 'hello')).status).toBe(409)
    expect((await send(chat, 'b', 'resume')).status).toBe(200)
    expect((await send(chat, 'c', 'peek')).status).toBe(200)
  }
  expect([spawns, heard.map(h => h[0])]).toEqual([0, ['resume', 'peek', 'resume', 'peek']])
})

// Guards: a message sent while the session was being killed went to it, was lost, and the page was told it was sent.
test('what is sent during a kill waits for it: a command finds no session, a message goes to the one brought back', async () => {
  const { heard, send } = serve()
  const chat = seed({ alive: true }), dying = registry.getByThread(chat)!
  killsInProgress.add(dying)
  const command = send(chat, 'r', 'respawn'), answer = send(chat, 'a', 'one more thing')
  await Bun.sleep(50)
  expect(heard).toEqual([])
  occupant(chat, dying, 'dead')
  killsInProgress.delete(dying)
  expect([(await command).status, (await answer).status]).toEqual([200, 200])
  expect(heard).toEqual([['respawn', dying], ['one more thing', `new-1-${n}`]])
})

// Guards: the message went to main when the session brought back for it died at once.
test('a session that ends again as soon as it is back gets no message, and the page is told', async () => {
  const { heard, send } = serve()
  const chat = seed()
  _setRecoveryDeps({ tryResume: async () => null, tryRespawn: (async (threadId: string) => { occupant(threadId, `stillborn-${n}`, 'dead'); return { name: 'x', sessionId: `stillborn-${n}`, threadId, url: '' } }) as any })
  expect((await send(chat, 'a', 'one')).status).toBe(409)
  expect(heard).toEqual([])
})

// Guards: a message held through a crash refused because the engine that ran the session is not Claude.
test('a message written to a Codex session still goes once the session is resumed under a new id', async () => {
  const thread = seed({ alive: true }), old = `old-${n}`
  const was = threadRegistry.get(thread)!.sessionHistory[0]!
  Object.assign(was, { engine: 'codex', codexThreadId: 'conv-1', endedAt: 2 })
  registry.delete(old)
  occupant(thread, 'resumed', 'alive')
  Object.assign(registry.get('resumed')!, { engine: 'codex', codexThreadId: 'conv-1' })
  const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
  web.onMessage(async () => {})
  const board = async () => ({ board: { sessions: [], recent: [], longIdle: [], more: 0, onYou: null }, threads: { resumed: thread }, own: ['resumed'], crashed: [], starting: [], mainThread: 'web-main' }) as never
  const server = startWebServer(web.page, 0, '', { ...liveDeps, board, settled: () => true, takes: () => true, isThreadId: () => true })
  stops.push(server.stop)
  const post = (session: string) => fetch(`http://127.0.0.1:${server.port}/api/chats/${thread}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: session, text: 'go on', session }) })
  expect((await post(old)).status).toBe(200)
  // Another conversation is still another session.
  expect((await post('never-here')).status).toBe(409)
})

// Guards: the second of two messages to a crashed session refused, because the first could only start it afresh; or one of them reaching a later session.
test('every message written to a crashed session follows the first, and none goes on to a session after that', async () => {
  const thread = seed(), old = `old-${n}`
  const web = Object.assign(new WebGateway('/unused'), { operators: () => ['sam'] })
  web.onMessage(async () => {})
  let seen = false
  const board = async () => { const id = registry.getByThread(thread)!; return { board: { sessions: [], recent: [], longIdle: [], more: 0, onYou: null }, threads: { [id]: thread }, own: id === old && seen ? [] : [id], crashed: id === old && !seen ? [old] : [], starting: [], mainThread: 'web-main' } as never }
  const server = startWebServer(web.page, 0, '', { ...liveDeps, board, settled: () => true, takes: () => true, isThreadId: () => true })
  stops.push(server.stop)
  const post = (key: string) => fetch(`http://127.0.0.1:${server.port}/api/chats/${thread}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, text: key, session: { crashed: old } }) })
  // A command starts nothing by being sent.
  expect((await post('respawn')).status).toBe(200)
  // Any word of the operator's takes the crash off the board, and the session is as down as before.
  seen = true
  expect((await post('one')).status).toBe(200)
  expect(registry.getByThread(thread)).not.toBe(old)
  expect((await post('two')).status).toBe(200)
  occupant(thread, 'someone-else', 'alive')
  expect((await post('three')).status).toBe(409)
})
