// A person's message to a thread whose session is being relaunched for the tools (app/relaunch.ts) goes through the router as any other:
// it waits while the thread has no session (sessions/relaunch-hold.ts), then lands on the new launch, never on main.
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { existsSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { gateway, STATE_DIR } from '../../infra/config.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import type { HydraConfig } from '../../config/types.js'
import { fakeAdapter } from './test-harness.js'
import { _resetRecoveryDeps, _setRecoveryDeps } from '../../app/recovery.js'
import { markToolsDue, relaunchWaiting } from '../../app/relaunch.js'
import { setDeliveryGate, transport } from '../../sessions/bridge-transport.js'
import { heldFor } from '../../sessions/relaunch-hold.js'
import { setHears } from '../../sessions/hears.js'

process.stderr.write = (() => true) as any

let onMessage: (msg: any) => Promise<void>
const landed: { on: string; text: string }[] = []
const toMain: unknown[] = []
const spies: Array<{ mockRestore(): void }> = []
const made: SessionInfo[] = []
const TOOLS_FILE = join(STATE_DIR, 'tools-served.json')

const config = (): HydraConfig => ({
  operator: 'op', connectors: {}, gateways: {}, slackApps: {}, specialists: {}, schedules: {}, rules: [],
  gateSettings: { discord: { off: false } },
  places: {},
  channels: { 'discord:ch': { threadReply: true, access: { mention: false, allow: 'anyone' } } },
  people: { op: { id: 'op', addresses: ['discord:op'], roles: [], name: 'op' } },
})

function mk(name: string, threadId: string): SessionInfo {
  const info = {
    sessionId: `rr-${name}`, tmuxName: name, topic: 't', description: 't', threadId, createdAt: Date.now(), lastActive: Date.now(),
    listening: true, engine: 'claude', sessionType: 'thread_owner', messageCount: 4, verified: true,
    adapter: fakeAdapter({
      toolsFixedAtLaunch: true, liveness: () => 'alive', usage: () => null, stop: async () => ({ status: 'stopped' }),
      turn: () => ({ live: 'idle', liveSince: 2_000, activityAt: null, confirmedComplete: false, answer: () => null }),
      deliver: async (s: SessionInfo, msg: { content: string }) => { landed.push({ on: s.sessionId, text: msg.content }); return { status: 'accepted', via: 'fake' } },
    }),
  } as unknown as SessionInfo
  registry.set(info.sessionId, info); registry.setThread(threadId, info.sessionId); made.push(info)
  return info
}

beforeAll(async () => {
  spies.push(spyOn(gateway, 'onMessage').mockImplementation(((cb: any) => { onMessage = cb }) as any))
  spies.push(spyOn(gateway, 'send').mockImplementation((async () => ({ id: 'x' })) as any))
  spies.push(spyOn(gateway, 'typing').mockImplementation((async () => {}) as any))
  spies.push(spyOn(gateway, 'react').mockImplementation((async () => {}) as any))
  const send = transport.deliver.bind(transport)
  spies.push(spyOn(transport, 'deliver').mockImplementation(((id: string, m: any) => { if (id === 'main') { toMain.push(m); return Promise.resolve({ status: 'accepted', via: 'queued' }) } return send(id, m) }) as any))
  spies.push(spyOn(registry, 'persist').mockImplementation((() => {}) as any))
  spies.push(spyOn(threadRegistry, 'persist').mockImplementation((() => {}) as any))
  ;(await import('../../app/router.js')).bindRouter()
})
afterAll(() => { for (const s of spies) s.mockRestore() })
beforeEach(() => { landed.length = 0; toMain.length = 0; _setHydraConfigForTesting(config()); setDeliveryGate(() => undefined) })
afterEach(() => {
  _setHydraConfigForTesting(undefined); setDeliveryGate(undefined); _resetRecoveryDeps()
  for (const s of made.splice(0)) { registry.delete(s.sessionId); registry.deleteThread(s.threadId); threadRegistry.delete(s.threadId) }
  if (existsSync(TOOLS_FILE)) unlinkSync(TOOLS_FILE)
})

/** Start `name` in thread `T` and mark it due; its resume waits for the returned `open`. */
function relaunching(name: string, T: string): { s: SessionInfo; open: () => void } {
  const s = mk(name, T)
  threadRegistry.set(T, { threadId: T, topic: 't', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0,
    sessionHistory: [{ sessionId: s.sessionId, tmuxName: s.tmuxName, originType: 'spawn', engine: 'claude', startedAt: 1, messageCount: 0, claudeSessionId: `cs-${name}` }] } as any)
  let open!: () => void
  const gate = new Promise<void>(r => { open = r })
  _setRecoveryDeps({ tryResume: (async (dead: { threadId: string }) => { await gate; const n = mk(`${name}-2`, dead.threadId); return { name: n.tmuxName, sessionId: n.sessionId, threadId: T, url: '' } }) as any })
  writeFileSync(TOOLS_FILE, JSON.stringify({ hash: 'an-older-build', relaunch: [] }))
  markToolsDue([s], 'this-build', 1_000)
  return { s, open }
}

const say = (threadId: string, id: string, content: string, authorId = 'op') => onMessage({
  id, channelId: threadId, authorId, authorUsername: authorId, content, isBot: false, attachments: [], createdAt: new Date(),
  isDM: false, isThread: true, parentChannelId: 'ch', effectiveThreadId: threadId, referenceMessageId: null, hasExistingThread: false, existingThreadId: null,
})
const until = async (ok: () => boolean) => { while (!ok()) await new Promise(r => setTimeout(r, 1)) }

// Guards: the review of the first shape (ran): a message in the gap between the kill and the new launch claiming the thread went to main.
test('a message that arrives during the relaunch waits, then lands on the new launch, in order, and none goes to main', async () => {
  const T = 'rr-T1'
  const s = mk('rr-one', T)
  threadRegistry.set(T, { threadId: T, topic: 't', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0,
    sessionHistory: [{ sessionId: s.sessionId, tmuxName: s.tmuxName, originType: 'spawn', engine: 'claude', startedAt: 1, messageCount: 0, claudeSessionId: 'cs-rr-one' }] } as any)
  let open!: () => void
  const gate = new Promise<void>(r => { open = r })
  _setRecoveryDeps({ tryResume: (async (dead: { threadId: string }) => { await gate; const n = mk('rr-one-2', dead.threadId); return { name: n.tmuxName, sessionId: n.sessionId, threadId: T, url: '' } }) as any })
  writeFileSync(TOOLS_FILE, JSON.stringify({ hash: 'an-older-build', relaunch: [] }))
  markToolsDue([s], 'this-build', 1_000)

  const pass = relaunchWaiting()
  // The old launch is gone and the new one does not hold the thread yet.
  await until(() => !registry.get(s.sessionId) && !!heldFor({ threadId: T }))
  expect(registry.getByThread(T)).toBeUndefined()
  const first = say(T, 'm1', 'first while it starts')
  const second = say(T, 'm2', 'second while it starts')
  await new Promise(r => setTimeout(r, 10))
  expect(landed).toEqual([])
  open()
  await pass
  await Promise.all([first, second])
  await until(() => landed.length === 2)
  expect(landed.map(l => l.on)).toEqual(['rr-rr-one-2', 'rr-rr-one-2'])
  expect(landed.map(l => l.text.includes('first') ? 'first' : 'second')).toEqual(['first', 'second'])
  expect(toMain).toEqual([])
})

// Guards: the review of 72401f15 (ran): a message in a chat the session hears through bind_session went to main during the relaunch.
test('a message in a chat the session hears (bind_session) waits, then lands on the new launch, not main', async () => {
  const T = 'rr-T2', B = 'rr-B2'
  const { s, open } = relaunching('rr-hear', T)
  setHears(T, B, true)
  const pass = relaunchWaiting()
  await until(() => !registry.get(s.sessionId) && !!heldFor({ threadId: T }))
  const heard = say(B, 'm3', 'in the bound chat')
  await new Promise(r => setTimeout(r, 10))
  expect(landed).toEqual([])
  open()
  await pass
  await heard
  await until(() => landed.length === 1)
  expect(landed[0]!.on).toBe('rr-rr-hear-2')
  expect(toMain).toEqual([])
})

// Guards: the review of db22327d (ran): the bound-chat hold read before the access gate, so after a failed relaunch anyone's message there got
// the public refusal. A person the place does not hear is not answered there, relaunch or not.
test('in a chat it hears, a message from someone the place does not hear gets no refusal from a failed relaunch', async () => {
  _setHydraConfigForTesting({ ...config(), channels: { 'discord:ch': { threadReply: true, access: { mention: false, allow: ['op'] } } } })
  const T = 'rr-T3', B = 'rr-B3'
  const sent: { to: string; text: string }[] = []
  const send = spyOn(gateway, 'send').mockImplementation((async (to: string, text: string) => { sent.push({ to, text }); return { id: 'x' } }) as any)
  try {
    const { s } = relaunching('rr-gate', T)
    _setRecoveryDeps({ tryResume: (async () => { await held; return null }) as any, doSpawnSession: (async () => { throw new Error('no') }) as any, tryRespawn: (async () => null) as any })
    let release!: () => void
    const held = new Promise<void>(r => { release = r })
    setHears(T, B, true)
    const pass = relaunchWaiting()
    await until(() => !registry.get(s.sessionId) && !!heldFor({ threadId: T }))
    const stranger = say(B, 'm4', 'hello', 'stranger')
    release()
    await pass
    await stranger
    await new Promise(r => setTimeout(r, 10))
    expect(sent.filter(m => m.to === B && m.text.includes('did not start again'))).toEqual([])
  } finally { send.mockRestore() }
})
