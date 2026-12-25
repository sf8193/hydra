// set_progress answers no one: through the bridge, as a session calls it, it leaves a message waiting for a reply still waiting.
// The control is a reply to the same message, which settles it.
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { registry } from '../../sessions/registry.js'
import { gateway } from '../../infra/config.js'
import { __test as bridgeServerTest } from '../../app/bridge-server.js'
import { notePendingReply, _pendingForTesting, _resetReplyGuardForTesting } from '../../app/reply-guard.js'
import { setHydra } from './test-hydra.js'

process.stderr.write = (() => true) as any

const SID = 'sp-guard', THREAD = 'sp-guard-thread'
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
let sent: string[] = []
let spies: { mockRestore(): void }[] = []
let n = 0

const call = async (name: string, args: Record<string, unknown>) => {
  const conn = { sessionId: SID, socket: { destroyed: false, write: () => true } } as any
  bridgeServerTest!.handleBridgeMessage(conn, JSON.stringify({ type: 'tool_call', id: `sp-${++n}`, name, args }))
  await sleep(50)   // the tool's hooks run after its promise
}

beforeEach(() => {
  sent = []
  _resetReplyGuardForTesting()
  registry.set(SID, { sessionId: SID, tmuxName: 'spg', topic: '', threadId: THREAD, createdAt: 1, lastActive: 1, listening: false, engine: 'claude', sessionType: 'thread_owner' } as any)
  spies = [
    spyOn(gateway, 'send').mockImplementation((async (_c: string, t: string) => { sent.push(t); return { id: `m${sent.length}` } }) as any),
    spyOn(gateway, 'fetchChannel').mockImplementation((async (id: string) => ({ id, isThread: true, parentId: 'sp-parent' })) as any),
    setHydra({ operators: ['u1'], channels: { 'sp-parent': {} } }),
  ]
  notePendingReply(SID, { chat_id: THREAD, message_id: 'q1', user: 'op', user_id: 'u1', ts: '2026-12-18T00:00:00.000Z' })
})
afterEach(() => { registry.delete(SID); _resetReplyGuardForTesting(); for (const s of spies) s.mockRestore() })

const waiting = () => [..._pendingForTesting().values()].some(p => p.sessionId === SID && p.chatId === THREAD)

// Guards: a progress-only update counting as an answer, so the guard stops asking for the reply the person is owed.
test('set_progress leaves the message waiting; a reply settles it', async () => {
  expect(waiting()).toBe(true)
  await call('set_progress', { progress: { in_flight: 'reading the logs', next: 'answer', needs_you: [], holder: 'me' } })
  expect(registry.get(SID)!.progress?.inFlight).toBe('reading the logs')
  expect(sent).toEqual([])
  expect(waiting()).toBe(true)
  await call('reply', { chat_id: THREAD, text: 'found it', progress: null })
  expect(sent).toEqual(['found it'])
  expect(waiting()).toBe(false)
})
