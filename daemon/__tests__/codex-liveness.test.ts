// Codex liveness (step 1): the live app-server socket, or the runtime reconnecting
// it, is the truth. tmux is a replaceable anchor for Codex and never counts; deadAt
// is the runtime's verdict, not a veto on a connected socket.

import { describe, test, expect, afterEach } from 'bun:test'
import { fakeCodexAdapter } from './test-harness.js'
import { reconnectCodexSessions, reconnectDeps, bindCodexRuntime, reconnectSession } from '../../app/codex-runtime.js'
import { codexReconnecting } from '../../engines/codex-reconnecting.js'
import { engines } from '../../sessions/engine-instances.js'
import { occupancy } from '../../sessions/session-reachability.js'
import { occupied } from '../../sessions/occupancy.js'
const isAlive = (info: any) => occupied(occupancy(info))
import { registry } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { withFakeTmux } from './fake-tmux.js'
import { reconnecting } from './reconnecting.js'
bindCodexRuntime()

const codex = (connected: boolean) => fakeCodexAdapter({ isConnected: () => connected })
const ids: string[] = []
afterEach(() => { for (const id of ids.splice(0)) registry.delete(id) })

let n = 0
function rec(adapter: any, extra: Record<string, unknown> = {}): any {
  const sessionId = `lv-${++n}`
  return { sessionId, tmuxName: `lv-no-such-tmux-${n}-${Date.now()}`, threadId: `${sessionId}-t`, engine: adapter.provider, createdAt: Date.now(), adapter, ...extra }
}

describe('Codex adapter liveness', () => {
  test('engine disconnected and not reconnecting → not alive, not connected (a boolean, not a Promise)', () => {
    const a = codex(false), info = rec(a)
    expect(a.liveness(info)).toBe('dead')
    expect(a.isConnected(info)).toBe(false)
  })

  test('engine connected → alive and connected', () => {
    const a = codex(true), info = rec(a)
    expect(a.liveness(info)).toBe('alive')
    expect(a.isConnected(info)).toBe(true)
  })
})

describe('the anchor never counts', () => {
  test('a disconnected Codex whose anchor tmux is alive is not alive and not connected', () => {
    const fake = withFakeTmux()
    try {
      const a = codex(false), info = rec(a)
      ids.push(info.sessionId); registry.set(info.sessionId, info)
      fake.alive(info.tmuxName)
      expect(a.liveness(info)).toBe('dead')
      expect(isAlive(info)).toBe(false)
      expect(transport.has(info.sessionId)).toBe(false)
    } finally { fake.restore() }
  })
})

describe('occupancy liveness', () => {
  test('codex connected with its tmux gone → alive (tmux is only an anchor)', () => {
    expect(isAlive(rec(codex(true)))).toBe(true)
  })

  test('codex connected with a stale deadAt → alive (no deadAt veto on a live socket)', () => {
    expect(isAlive(rec(codex(true), { deadAt: Date.now() }))).toBe(true)
  })

  test('codex disconnected, no deadAt → not alive', () => {
    expect(occupancy(rec(codex(false)))).toBe('dead')
  })

  test('claude with deadAt and no tmux → dead (the execution decides, not the stamp)', () => {
    expect(occupancy(rec(engines.claude, { deadAt: Date.now() }))).toBe('dead')
  })
})

describe('boot sweep grace', () => {
  test('a record waiting its turn in the sweep reads alive; nothing is stranded after a throw', async () => {
    let release!: () => void
    const first = codex(false) as any, second = codex(false) as any
    Object.assign(first, reconnecting(() => new Promise<boolean>(r => { release = () => r(false) })))
    Object.assign(second, reconnecting(async () => { throw new Error('boom') }))
    const a = rec(first), b = rec(second)
    for (const r of [a, b]) { ids.push(r.sessionId); registry.set(r.sessionId, r) }

    const sweep = reconnectCodexSessions([a, b])
    await new Promise(r => setTimeout(r, 0)) // the first record's attempt starts after the adapter's socket probe
    expect(codexReconnecting.has(b.sessionId)).toBe(true)
    expect(isAlive(b)).toBe(true)
    // Long past the grace window and even with a stale stamp, a Codex mid-reconnect is reachable (a queued turn waits
    // out the reconnect), never dead or orphaned: a revive over it would run a second app-server.
    expect(occupancy({ ...b, createdAt: 0, deadAt: 1 })).toBe('connected')
    expect(occupied(occupancy({ ...b, createdAt: 0, deadAt: 1 }))).toBe(true)
    release()
    await sweep
    expect(codexReconnecting.has(a.sessionId)).toBe(false)
    expect(codexReconnecting.has(b.sessionId)).toBe(false)
    expect(isAlive(b)).toBe(false)
  })

  test('a throw after a successful reconnect (e.g. surface) neither aborts the sweep nor strands grace', async () => {
    const first = codex(true) as any, second = codex(false) as any
    Object.assign(first, reconnecting(async () => true))
    first.surface = () => { throw new Error('surface boom') }
    let secondRan = false
    Object.assign(second, reconnecting(async () => { secondRan = true; return false }))
    const a = rec(first, { ephemeral: true }), b = rec(second, { ephemeral: true })
    for (const r of [a, b]) { ids.push(r.sessionId); registry.set(r.sessionId, r) }
    await reconnectCodexSessions([a, b])
    expect(secondRan).toBe(true)
    expect(codexReconnecting.has(a.sessionId)).toBe(false)
    expect(codexReconnecting.has(b.sessionId)).toBe(false)
  })
})

describe('reconnect verdicts (step 2)', () => {
  test('reconnect reports failure when the socket is gone by the time resume returns', async () => {
    const a = fakeCodexAdapter({
      isSocketLive: async () => true,
      connectAndResume: async () => ({ model: 'm' }), // resumed, but its drain dropped the socket
      isConnected: () => false,
    })
    const info = rec(a, { codexThreadId: 'T' })
    ids.push(info.sessionId); registry.set(info.sessionId, info)
    expect(await reconnectSession(Object.assign(info, { adapter: a }))).toBe(false)
  })

  test('exhaustion: the session reads dead before the protocol layer is told', async () => {
    const { codexEngine } = await import('../../sessions/engine-instances.js')
    const { registerProtocol } = await import('../../sessions/protocol-registry.js')
    const a = codex(false) as any
    Object.assign(a, reconnecting(async () => false))
    const info = rec(a, { codexThreadId: 'T', ephemeral: true })
    ids.push(info.sessionId); registry.set(info.sessionId, info)
    let aliveWhenTold: boolean | undefined
    registerProtocol('lv-probe', {
      getByThread: () => false, isParticipant: sid => sid === info.sessionId,
      onReply: () => {}, onReconnect: () => {},
      onDisconnect: sid => { aliveWhenTold = isAlive(registry.get(sid)!) },
    })
    const realWait = reconnectDeps.wait
    reconnectDeps.wait = () => new Promise(r => setTimeout(r, 1)) // skip the real 250/750/1500ms backoff
    try {
      codexEngine.emit('disconnected', info.sessionId)
      expect(codexReconnecting.has(info.sessionId)).toBe(true)
      await new Promise(r => setTimeout(r, 100))
    } finally { reconnectDeps.wait = realWait }
    expect(aliveWhenTold).toBe(false)
    expect(typeof info.deadAt).toBe('number')
  })
})

describe('discardSession (step 2)', () => {
  test('a dead session drops queued + retrying input, reports an unknown start, and is fenced', async () => {
    const { CodexEngine } = await import('../../engines/codex-engine.js')
    const engine = new CodexEngine() as any
    const s = engine.getScheduling('dead-1')
    s.deferredTurnQueue.push('a', 'b')
    s.retryingDeferred = { text: 'c', attempt: 1 }
    s.uncertainDeferredText = 'd'
    s.startState = 'uncertain'
    expect(engine.discardSession('dead-1')).toEqual({ queued: 3, unknown: 1 })
    expect(s.deferredTurnQueue).toEqual([])
    expect(s.retryingDeferred).toBeNull()
    expect(s.uncertainDeferredText).toBeNull()
    expect(engine.queueTurn('dead-1', 'late')).toBe(false)
  })
})

describe('heartbeat (step 3)', () => {
  const { EventEmitter } = require('events')
  async function withHeartbeat(chatty: boolean) {
    const { CodexEngine } = await import('../../engines/codex-engine.js')
    const E = CodexEngine as any
    const saved = [E.HEARTBEAT_MS, E.HEARTBEAT_TIMEOUT_MS]
    E.HEARTBEAT_MS = chatty ? 80 : 20; E.HEARTBEAT_TIMEOUT_MS = chatty ? 60 : 15
    const engine = new CodexEngine() as any
    const sent: any[] = []
    let terminated = false
    const ws = Object.assign(new EventEmitter(), {
      send(raw: string) { sent.push(JSON.parse(raw)) }, close() {},
      terminate() { terminated = true; ws.emit('close') },
    })
    const conn: any = { sessionId: 'hb', ws, threadId: 't', currentTurnId: null, turnPending: false, turnWatchdog: null,
      nextRequestId: 0, pendingRequests: new Map(), messageBuffer: [], deferredTurnQueue: [], lastUsageWarning: 0, retryTimers: new Set(), generation: 1 }
    engine.connections.set('hb', conn)
    engine.attachWsHandlers(ws, conn, 'hb')
    const disconnected: string[] = []
    engine.on('disconnected', (id: string) => disconnected.push(id))
    engine.startHeartbeat(conn)
    const chatter = chatty ? setInterval(() => ws.emit('message', JSON.stringify({ method: 'item/agentMessage/delta', params: {} })), 5) : null
    try {
      if (chatty) await new Promise(r => setTimeout(r, 200))
      else for (let waited = 0; waited < 2000 && !terminated; waited += 10) await new Promise(r => setTimeout(r, 10))
    } finally {
      if (chatter) clearInterval(chatter)
      engine.disconnect('hb')
      E.HEARTBEAT_MS = saved[0]; E.HEARTBEAT_TIMEOUT_MS = saved[1]
    }
    return { sent, terminated, disconnected }
  }

  test('a silent app-server is probed with model/list, then its socket is dropped → disconnected', async () => {
    const r = await withHeartbeat(false)
    expect(r.sent.some(m => m.method === 'model/list')).toBe(true)
    expect(r.terminated).toBe(true)
    expect(r.disconnected).toEqual(['hb'])
  })

  test('a chatty app-server is never probed or dropped', async () => {
    const r = await withHeartbeat(true)
    expect(r.sent).toEqual([])
    expect(r.terminated).toBe(false)
    expect(r.disconnected).toEqual([])
  })
})
