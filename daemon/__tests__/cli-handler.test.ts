import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { handleCLIRequest, bindCliIdempotency } from '../../app/cli-handler.js'
import { registry } from '../../sessions/registry.js'
import { checkIdempotency } from '../../infra/idempotency.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'
import { fakeAdapter } from './test-harness.js'
import { transport } from '../../sessions/bridge-transport.js'
import { issueSessionToken } from '../../sessions/cli-caller.js'
import { engines } from '../../sessions/engine-instances.js'
import { emit } from '../../infra/event-bus.js'
import { gateway } from '../../infra/config.js'
import { getIdempotencyEntry } from '../../infra/idempotency.js'
import { _setDaemonStartedAtForTesting, paneProbe } from '../../sessions/occupancy.js'
import './arm-gate.js'
bindCliIdempotency()

// Suppress stderr from daemon modules
process.stderr.write = (() => true) as any

function makeReq(overrides: { command?: string; id?: string; params?: Record<string, unknown>; caller?: unknown } = {}) {
  return {
    type: 'cli',
    command: 'health',
    id: `test-${Date.now()}`,
    params: {},
    ...overrides,
  }
}

describe('cli-handler', () => {
  test('health counts a seeded session and its bridge', async () => {
    const sid = `cli-health-${Date.now()}`
    const before = ((await handleCLIRequest(makeReq({ command: 'health' }))).data as any).sessions
    registry.set(sid, { sessionId: sid, tmuxName: sid, threadId: 't', createdAt: Date.now(), lastActive: Date.now(), adapter: engines.claude } as any)
    transport.set(sid, { sessionId: sid, socket: { destroyed: false, write: () => true } } as any)
    try {
      const res = await handleCLIRequest(makeReq({ command: 'health' }))
      expect(res.ok).toBe(true)
      expect(res.type).toBe('cli-response')
      // Relative to what's already registered (a plain, non-isolated run shares the registry).
      expect((res.data as any).sessions).toEqual({ total: before.total + 1, connected: before.connected + 1, disconnected: before.disconnected })
    } finally { registry.delete(sid); transport.bridges.delete(sid) }
  })

  test('health reports the event loop: its worst lag since start, and no stall before there is one', async () => {
    const data = (await handleCLIRequest(makeReq({ command: 'health' }))).data as any
    // No probe runs under test, so nothing has been late.
    expect(data.loopLagMaxMs).toBe(0)
    expect('loopLastStall' in data).toBe(false)
  })

  test('health carries the gateway\'s permission gaps, and leaves them out when it has none or cannot tell', async () => {
    const own = Object.getOwnPropertyDescriptor(gateway, 'permissionGaps')
    try {
      ;(gateway as any).permissionGaps = () => [{ server: 'Old server', missing: ['Pin Messages'] }]
      expect(((await handleCLIRequest(makeReq({ command: 'health' }))).data as any).permissionGaps).toEqual([{ server: 'Old server', missing: ['Pin Messages'] }])
      ;(gateway as any).permissionGaps = () => []
      expect('permissionGaps' in ((await handleCLIRequest(makeReq({ command: 'health' }))).data as any)).toBe(false)
      delete (gateway as any).permissionGaps
      expect('permissionGaps' in ((await handleCLIRequest(makeReq({ command: 'health' }))).data as any)).toBe(false)
    } finally {
      if (own) Object.defineProperty(gateway, 'permissionGaps', own); else delete (gateway as any).permissionGaps
    }
  })

  test('list returns a row per seeded session', async () => {
    const sid = `cli-list-${Date.now()}`
    registry.set(sid, { sessionId: sid, tmuxName: 'list-row', threadId: 't', createdAt: Date.now(), lastActive: Date.now(), adapter: engines.claude } as any)
    try {
      const res = await handleCLIRequest(makeReq({ command: 'list' }))
      expect(res.ok).toBe(true)
      expect((res.data as any[]).filter(r => r.sessionId === sid)).toEqual([expect.objectContaining({ name: 'list-row', sessionId: sid, status: 'disconnected' })])
    } finally { registry.delete(sid) }
  })

  test('status with missing name returns error', async () => {
    const res = await handleCLIRequest(makeReq({ command: 'status', params: {} }))
    expect(res.ok).toBe(false)
    expect(res.error).toContain('name is required')
  })

  test('status with unknown name returns error', async () => {
    const res = await handleCLIRequest(makeReq({ command: 'status', params: { name: 'nonexistent-session-xyz' } }))
    expect(res.ok).toBe(false)
    expect(res.error).toContain('not found')
  })

  test('kill with missing name returns error', async () => {
    const res = await handleCLIRequest(makeReq({ command: 'kill', params: {} }))
    expect(res.ok).toBe(false)
    expect(res.error).toContain('name is required')
  })

  test('unknown command returns error', async () => {
    const res = await handleCLIRequest(makeReq({ command: 'foobar' }))
    expect(res.ok).toBe(false)
    expect(res.error).toContain('unknown command')
  })

  test('spawn with missing prompt returns error', async () => {
    const res = await handleCLIRequest(makeReq({ command: 'spawn', params: {} }))
    expect(res.ok).toBe(false)
    expect(res.error).toContain('prompt is required')
  })

  test('spawn with missing idempotency-key returns error', async () => {
    const res = await handleCLIRequest(makeReq({ command: 'spawn', params: { prompt: 'test', initiator: 'test' } }))
    expect(res.ok).toBe(false)
    expect(res.error).toContain('idempotency-key is required')
  })

  test('spawn with missing initiator returns error', async () => {
    const res = await handleCLIRequest(makeReq({ command: 'spawn', params: { prompt: 'test', idempotencyKey: 'k' } }))
    expect(res.ok).toBe(false)
    expect(res.error).toContain('initiator is required')
  })

  test('spawn with idempotency key blocks duplicate', async () => {
    const key = `cli-test-idem-${Date.now()}`
    const { registerIdempotency } = await import('../../infra/idempotency.js')
    registerIdempotency(key, 'existing-session')

    const res = await handleCLIRequest(makeReq({
      command: 'spawn',
      params: { prompt: 'test', idempotencyKey: key, initiator: 'test' },
    }))
    expect(res.ok).toBe(false)
    expect(res.error).toContain('idempotency')
    expect(res.error).toContain(key)
  })

  test('response always includes type and id', async () => {
    const id = `test-id-${Date.now()}`
    const res = await handleCLIRequest(makeReq({ id, command: 'health' }))
    expect(res.type).toBe('cli-response')
    expect(res.id).toBe(id)
  })

  test('spawn rejects --idle-ttl without --ephemeral, and a bad or over-limit duration', async () => {
    const base = { prompt: 'p', initiator: 'i', idempotencyKey: `ttl-${Date.now()}` }
    const notEph = await handleCLIRequest(makeReq({ command: 'spawn', params: { ...base, idleTtl: '4d' } }))
    expect(notEph.ok).toBe(false)
    expect(notEph.error).toContain('only applies to --ephemeral')
    for (const bad of ['soon', '8d', '0m', '']) {
      const res = await handleCLIRequest(makeReq({ command: 'spawn', params: { ...base, ephemeral: true, idleTtl: bad } }))
      expect(res.ok).toBe(false)
      expect(res.error).toContain('is not a duration')
    }
  })

  test('clear-key with missing key returns error', async () => {
    const res = await handleCLIRequest(makeReq({ command: 'clear-key', params: {} }))
    expect(res.ok).toBe(false)
    expect(res.error).toContain('key is required')
  })

  test('clear-key removes registered key', async () => {
    const key = `cli-test-clear-${Date.now()}`
    const { registerIdempotency } = await import('../../infra/idempotency.js')
    registerIdempotency(key, 'some-session')

    const res = await handleCLIRequest(makeReq({ command: 'clear-key', params: { key } }))
    expect(res.ok).toBe(true)
    const data = res.data as any
    expect(data.cleared).toBe(key)
  })

  test('clear-key with unknown key returns error', async () => {
    const res = await handleCLIRequest(makeReq({ command: 'clear-key', params: { key: 'no-such-key-xyz' } }))
    expect(res.ok).toBe(false)
    expect(res.error).toContain('not found')
  })

})

// Z2: CLI deliver awaits adapter.deliver for both engines. Labels are today's:
// Claude delivered/socket_write, queued/persisted, write failure exit 6; Codex
// delivered/adapter. Codex rejected → error, unknown → exit 6, neither keeps a key.
describe('cli-handler: deliver (Z2)', () => {
  let fake: FakeTmux
  const ids: string[] = []
  beforeEach(() => { fake = withFakeTmux(); _setDaemonStartedAtForTesting(0) })
  afterEach(() => {
    _setDaemonStartedAtForTesting(undefined)
    for (const id of ids.splice(0)) { registry.delete(id); transport.bridges.delete(id) }
    fake.restore()
  })

  let n = 0
  function seed(engine: 'claude' | 'codex', extra: Record<string, unknown> = {}) {
    const sessionId = `z2-${engine}-${++n}`
    ids.push(sessionId)
    fake.alive(`${sessionId}-tmux`)
    const info = { sessionId, tmuxName: `${sessionId}-tmux`, threadId: `${sessionId}-thread`, engine, createdAt: Date.now(), adapter: engines[engine], ...extra } as any
    registry.set(sessionId, info)
    return info
  }
  function codex(deliver: (...args: unknown[]) => Promise<unknown>) {
    return seed('codex', { adapter: fakeAdapter({ provider: 'codex', channel: 'engine', isConnected: () => true, liveness: () => 'alive', deliver }) })
  }
  function bridge(sessionId: string, write: () => boolean, destroyed = false) {
    const written: string[] = []
    transport.set(sessionId, { sessionId, socket: { destroyed, write: (l: string) => { written.push(l); return write() } } } as any)
    return written
  }
  const deliver = (session: string, extra: Record<string, unknown> = {}) =>
    handleCLIRequest(makeReq({ command: 'deliver', params: { session, message: 'whisper', ...extra } }))
  const key = () => `z2-key-${Date.now()}-${++n}`
  const common = (info: any) => ({ sessionId: info.sessionId, sessionName: info.tmuxName, threadId: info.threadId })

  test('codex accepted → delivered/adapter, key completed', async () => {
    const seen: unknown[][] = []
    const info = codex(async (...args) => { seen.push(args); return { status: 'accepted', via: 'steer' } })
    const k = key()
    const res = await deliver(info.sessionId, { idempotencyKey: k })
    expect(res).toMatchObject({ ok: true, data: { status: 'delivered', proof: 'adapter', ...common(info) } })
    expect(seen).toHaveLength(1)
    expect(JSON.stringify(seen[0])).toContain('"source":"cli-deliver"')
    expect(checkIdempotency(k)).toMatchObject({ blocked: true, entry: { status: 'completed' } })
    expect(getIdempotencyEntry(k)!.sessionId).toBe(info.sessionId)
  })

  test('a deliver run from a session is that session\'s send: its token names it, and the delivery carries it to the count', async () => {
    const { token, hash } = issueSessionToken()
    const sender = seed('claude', { sessionTokenHash: hash, messageTally: { owned: false, fromOwner: 0, sent: 0, toOwner: 0, toPeople: 0 } })
    const target = codex(async () => ({ status: 'accepted', via: 'steer' }))
    const res = await handleCLIRequest(makeReq({ command: 'deliver', caller: { token }, params: { session: target.sessionId, message: 'from a session' } }))
    expect(res).toMatchObject({ ok: true })
    expect(sender.messageTally.sent).toBe(1)
    expect(target.messageCount).toBe(1)
    // The operator's shell is no session: nothing is sent by anyone.
    await deliver(target.sessionId)
    expect(sender.messageTally.sent).toBe(1)
    expect(target.messageCount).toBe(2)
  })

  test('--idempotency-ttl: the key is remembered that long; a bad duration, or one without a key, is refused', async () => {
    const info = codex(async () => ({ status: 'accepted', via: 'steer' }))
    const k = key()
    const before = Date.now()
    expect(await deliver(info.sessionId, { idempotencyKey: k, idempotencyTtl: '24h' })).toMatchObject({ ok: true })
    expect(getIdempotencyEntry(k)!.expiresAt).toBeGreaterThanOrEqual(before + 24 * 3_600_000)
    const k2 = key()
    expect(await deliver(info.sessionId, { idempotencyKey: k2 })).toMatchObject({ ok: true })
    expect(getIdempotencyEntry(k2)!.expiresAt).toBeLessThan(before + 16 * 60_000)   // the 15m default
    for (const bad of ['8d', '0m', '1y']) {
      expect(await deliver(info.sessionId, { idempotencyKey: key(), idempotencyTtl: bad })).toMatchObject({ ok: false, error: expect.stringContaining('at most 7d') })
    }
    expect(await deliver(info.sessionId, { idempotencyTtl: '24h' })).toMatchObject({ ok: false, error: '--idempotency-ttl needs --idempotency-key', result: 'failed' })
  })

  test('--idempotency-ttl shorter than a slow delivery: the in-flight key outlives it, so a retry is 7, not a second send', async () => {
    let settle!: (r: unknown) => void
    const info = codex(() => new Promise(r => { settle = r }))
    const k = key()
    const before = Date.now()
    const pending = deliver(info.sessionId, { idempotencyKey: k, idempotencyTtl: '1m' })
    expect(getIdempotencyEntry(k)!.expiresAt).toBeGreaterThanOrEqual(before + 15 * 60_000)
    settle({ status: 'accepted', via: 'steer' })
    expect(await pending).toMatchObject({ ok: true })
    expect(getIdempotencyEntry(k)!.expiresAt).toBeLessThan(before + 2 * 60_000)   // landed: the caller's 1m
  })

  // The in-flight reservation carries no sessionId, so the death handler's
  // getBySessionId can't mistake it for a spawn key and complete it.
  test('session dies mid-delivery → pending key untouched by the death handler, then cleared', async () => {
    let settle!: (r: unknown) => void
    const info = codex(() => new Promise(r => { settle = r }))
    const k = key()
    const pending = deliver(info.sessionId, { idempotencyKey: k })
    emit('session:death', { sessionId: info.sessionId, threadId: info.threadId, wasOwner: true, tmuxName: info.tmuxName })
    expect(getIdempotencyEntry(k)).toMatchObject({ status: 'pending' })
    settle({ status: 'unknown', reason: 'session died' })
    expect(await pending).toMatchObject({ ok: false, exitCode: 6 })
    expect(getIdempotencyEntry(k)).toBeUndefined()
  })

  test('codex rejected → exit 3 (refused) with the reason, no key', async () => {
    const info = codex(async () => ({ status: 'rejected', retryable: false, reason: 'session is retiring' }))
    const k = key()
    const res = await deliver(info.sessionId, { idempotencyKey: k })
    expect(res.ok).toBe(false)
    expect(res.error).toContain('session is retiring')
    expect(res.exitCode).toBe(3) // refused
    expect(checkIdempotency(k)).toEqual({ blocked: false })
  })

  test('codex rejected as retryable → exit 5 (deferred), no key (#782)', async () => {
    const info = codex(async () => ({ status: 'rejected', retryable: true, reason: 'steer refused: turn busy' }))
    const k = key()
    const res = await deliver(info.sessionId, { idempotencyKey: k })
    expect(res.ok).toBe(false)
    expect(res.error).toContain('steer refused: turn busy')
    expect(res.exitCode).toBe(5)
    expect(res.result).toBe('deferred')
    expect(checkIdempotency(k)).toEqual({ blocked: false })
  })

  test('codex unknown → exit 6, no key', async () => {
    const info = codex(async () => ({ status: 'unknown', reason: 'steer timed out' }))
    const k = key()
    const res = await deliver(info.sessionId, { idempotencyKey: k })
    expect(res.ok).toBe(false)
    expect(res.error).toContain('steer timed out')
    expect(res.exitCode).toBe(6)
    expect(checkIdempotency(k)).toEqual({ blocked: false })
  })

  test('codex deliver throws → exit 6, no key', async () => {
    const info = codex(async () => { throw new Error('boom') })
    const k = key()
    const res = await deliver(info.sessionId, { idempotencyKey: k })
    expect(res).toMatchObject({ ok: false, exitCode: 6 })
    expect(res.error).toContain('boom')
    expect(checkIdempotency(k)).toEqual({ blocked: false })
  })

  test('a retry while the first is in flight → exit 7 "in flight"; after it lands → exit 2', async () => {
    let release!: () => void
    const info = codex(() => new Promise(r => { release = () => r({ status: 'accepted', via: 'steer' }) }))
    const k = key()
    const first = deliver(info.sessionId, { idempotencyKey: k })
    const second = await deliver(info.sessionId, { idempotencyKey: k })
    expect(second).toMatchObject({ ok: false, exitCode: 7, result: 'deferred' })
    expect(second.error).toContain('in flight')
    release?.()
    expect(await first).toMatchObject({ ok: true, data: { status: 'delivered' } })
    expect(await deliver(info.sessionId, { idempotencyKey: k })).toMatchObject({ ok: false, exitCode: 2, result: 'done' })
  })

  test('claude bridge write → delivered/socket_write, key completed', async () => {
    const info = seed('claude')
    const written = bridge(info.sessionId, () => true)
    const k = key()
    const res = await deliver(info.sessionId, { idempotencyKey: k, initiator: 'op' })
    expect(res).toEqual({ type: 'cli-response', command: 'deliver', id: res.id, ok: true,
      data: { status: 'delivered', proof: 'socket_write', ...common(info) }, result: 'done' })
    expect(written).toHaveLength(1)
    expect(JSON.parse(written[0])).toEqual({ type: 'notification', content: 'whisper', meta: { source: 'cli-deliver', initiator: 'op' } })
    expect(checkIdempotency(k)).toMatchObject({ blocked: true, entry: { status: 'completed' } })
  })

  test('claude socket destroyed → exit 6 "bridge write failed", no key', async () => {
    const info = seed('claude')
    bridge(info.sessionId, () => true, true)
    const k = key()
    const res = await deliver(info.sessionId, { idempotencyKey: k })
    expect(res).toEqual({ type: 'cli-response', command: 'deliver', id: res.id, ok: false,
      error: 'bridge write failed (socket destroyed) — transient, retry', exitCode: 6, result: 'failed' })
    expect(checkIdempotency(k)).toEqual({ blocked: false })
  })

  test('claude --queue with no bridge past grace → exit 4 orphaned, nothing queued, no key (nothing will read that queue)', async () => {
    const info = seed('claude', { createdAt: 1 })
    const k = key()
    const res = await deliver(info.sessionId, { idempotencyKey: k, queue: true })
    expect(res).toMatchObject({ ok: false, exitCode: 4, result: 'failed' })
    expect(transport.messageQueues.get(info.sessionId) ?? []).toEqual([])
    expect(checkIdempotency(k)).toEqual({ blocked: false })
  })

  test('claude no bridge past grace without --queue → exit 4 orphaned, no key', async () => {
    const info = seed('claude', { createdAt: 1 })
    const k = key()
    const res = await deliver(info.sessionId, { idempotencyKey: k })
    expect(res).toMatchObject({ ok: false, exitCode: 4, result: 'failed' })
    expect(checkIdempotency(k)).toEqual({ blocked: false })
  })

  test('claude no bridge right after a daemon restart → exit 5 booting, not orphaned', async () => {
    const info = seed('claude', { createdAt: 1 })
    _setDaemonStartedAtForTesting(Date.now())
    expect(await deliver(info.sessionId, {})).toMatchObject({ ok: false, exitCode: 5, result: 'deferred' })
  })

  test('a session stuck on a dialog → exit 5, and the word is failed: waiting does not clear it', async () => {
    const info = seed('claude')
    bridge(info.sessionId, () => true)
    const was = paneProbe.stuckState
    paneProbe.stuckState = () => ({ kind: 'unknown_dialog' }) as never
    try {
      expect(await deliver(info.sessionId, {})).toMatchObject({ ok: false, exitCode: 5, error: `stuck: unknown_dialog — ${info.tmuxName} is waiting on a dialog: answer it in its pane or as its thread says; do not kill it`, result: 'failed' })
    } finally { paneProbe.stuckState = was }
  })

  test('a session stamped dead whose tmux is still running → exit 4 orphaned, not 3 gone', async () => {
    const info = seed('claude', { deadAt: Date.now() })
    expect(await deliver(info.sessionId, {})).toMatchObject({ ok: false, exitCode: 4 })
  })

  test('claude --queue with no bridge right after a daemon restart → still queued', async () => {
    const info = seed('claude', { createdAt: 1 })
    _setDaemonStartedAtForTesting(Date.now())
    expect(await deliver(info.sessionId, { queue: true })).toMatchObject({ ok: true, data: { status: 'queued' } })
  })
})


// The on-kill hook asks main to run /retro via `hydra deliver --session main`.
describe('cli-handler: deliver to main', () => {
  const deliverMain = (extra: Record<string, unknown> = {}) =>
    handleCLIRequest(makeReq({ command: 'deliver', params: { session: 'main', message: 'retro x', initiator: 'on-kill-hook', ...extra } }))

  test('main disconnected: refused without --queue, queued with it; connected: delivered to the main bridge', async () => {
    const origHas = transport.has, origSend = transport.sendOrQueue
    const sent: Array<[string, any]> = []
    let connected = false
    ;(transport as any).has = (id: string) => id === 'main' ? connected : origHas.call(transport, id)
    ;(transport as any).sendOrQueue = (id: string, msg: any) => { sent.push([id, msg]) }
    try {
      const refused = await deliverMain()
      expect(refused.ok).toBe(false)
      expect(sent).toEqual([])

      expect(((await deliverMain({ queue: true })).data as any).status).toBe('queued')
      connected = true
      expect(((await deliverMain()).data as any).status).toBe('delivered')

      expect(sent.map(([id]) => id)).toEqual(['main', 'main'])
      expect(sent[1][1]).toMatchObject({ type: 'notification', content: 'retro x', meta: { source: 'cli-deliver', initiator: 'on-kill-hook' } })
    } finally {
      ;(transport as any).has = origHas
      ;(transport as any).sendOrQueue = origSend
    }
  })
})
