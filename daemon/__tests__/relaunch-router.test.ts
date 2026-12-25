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
  const send = transport.sendOrQueue.bind(transport)
  spies.push(spyOn(transport, 'sendOrQueue').mockImplementation(((id: string, m: any) => { if (id === 'main') { toMain.push(m); return } return send(id, m) }) as any))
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

const say = (threadId: string, id: string, content: string) => onMessage({
  id, channelId: threadId, authorId: 'op', authorUsername: 'op', content, isBot: false, attachments: [], createdAt: new Date(),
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
