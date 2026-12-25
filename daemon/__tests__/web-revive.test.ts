// Writing to a web chat whose session has ended: the session comes back first, then the message is sent. The spawn is stubbed
// through recovery.ts's seam.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { fixSession } from '../../app/home-actions.js'
import { reviveDeps, _resetRecoveryDeps, _setRecoveryDeps } from '../../app/recovery.js'
import { liveDeps, startWebServer } from '../../app/web-server.js'
import { chatState } from '../../app/web-sessions.js'
import { WebGateway } from '../../gateways/web.js'
import { DEFAULT_SESSION_CHANNEL } from '../../infra/config.js'
import { emit } from '../../infra/event-bus.js'
import { _resetBackoff } from '../../infra/recovery-backoff.js'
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

function occupant(threadId: string, sessionId: string, liveness: 'alive' | 'dead') {
  registry.set(sessionId, { sessionId, tmuxName: sessionId, topic: 't', threadId, createdAt: Date.now() - (liveness === 'dead' ? 600_000 : 0), lastActive: 1, listening: false,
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
