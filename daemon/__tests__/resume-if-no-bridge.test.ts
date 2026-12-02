// Pins where a launch's one automatic resume (SessionInfo.resumeIfNoBridge) is set and spent outside the health poll:
// set at birth (doSpawnSession) on a bridge engine's launch the poll watches, not on the automatic resume's own launch, and
// cleared when the launch's bridge first registers. The poll's side is in session-health.test.ts.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { connect, type Socket } from 'net'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { gateway } from '../../infra/config.js'
import { doSpawnSession, tryResume } from '../../app/session-lifecycle.js'
import { socketServer } from '../../app/bridge-server.js'
import { registry, threadRegistry, type SessionInfo, type SpawnOpts } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { engines } from '../../sessions/engine-instances.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'
import { NO_BRIDGE_RESUME_NOTICE } from '../../app/session-health.js'

process.stderr.write = (() => true) as any

describe('set at birth', () => {
  const fakeEngine = (channel: 'bridge' | 'engine') => ({
    provider: 'claude', channel,
    launch: async () => ({ provider: 'claude', model: 'claude-x', identity: { claudeSessionId: 'c1' } }),
    stop: async () => ({ status: 'stopped' }), isAlive: () => false, surface: () => null,
  })
  const orig: Record<string, any> = {}
  let fake: FakeTmux
  let registered = false

  beforeAll(() => {
    fake = withFakeTmux()
    orig.claude = engines.claude; orig.send = gateway.send; orig.fetchChannel = gateway.fetchChannel
    orig.getThreadUrl = gateway.getThreadUrl; orig.createThread = gateway.createThread; orig.has = transport.has; orig.sendOrQueue = transport.sendOrQueue
    orig.persist = registry.persist; orig.tpersist = threadRegistry.persist; orig.cwd = process.env.SPAWN_CWD
    engines.claude = fakeEngine('bridge') as any
    ;(gateway as any).send = async (c: string) => ({ id: 'anchor-1', channelId: c })
    ;(gateway as any).createThread = async () => ({ id: 'thread-rinb' })
    ;(gateway as any).fetchChannel = async (id: string) => ({ isThread: id !== 'P', isDM: false, parentId: 'P' })
    ;(gateway as any).getThreadUrl = async () => 'https://x/thread'
    ;(transport as any).has = () => registered
    ;(transport as any).sendOrQueue = () => {}
    ;(registry as any).persist = () => {}
    ;(threadRegistry as any).persist = () => {}
    process.env.SPAWN_CWD = process.cwd()
  })

  afterAll(() => {
    engines.claude = orig.claude
    for (const k of ['send', 'fetchChannel', 'getThreadUrl', 'createThread'] as const) (gateway as any)[k] = orig[k]
    ;(transport as any).has = orig.has; (transport as any).sendOrQueue = orig.sendOrQueue
    ;(registry as any).persist = orig.persist; (threadRegistry as any).persist = orig.tpersist
    if (orig.cwd === undefined) delete process.env.SPAWN_CWD; else process.env.SPAWN_CWD = orig.cwd
    fake.restore()
  })

  async function born(opts?: SpawnOpts): Promise<SessionInfo> {
    const r = await doSpawnSession('t', 'P', 'spawn-msg', opts)
    const info = registry.get(r.sessionId)!
    registry.delete(r.sessionId)
    registry.deleteThread(r.threadId)
    return info
  }

  test('a launch is born with its one automatic resume', async () => {
    expect((await born()).resumeIfNoBridge).toBe(true)
  })

  test("the automatic resume's own launch is not: a second launch that fails the same way is alerted, not resumed in a loop", async () => {
    expect((await born({ byNoBridgeResume: true })).resumeIfNoBridge).toBeUndefined()
  })

  test('a member that joined a thread, even one born its owner type (restricted), is not: the resume command acts on the thread\'s own session', async () => {
    const owner = await doSpawnSession('t', 'P', 'spawn-msg')
    try {
      const member = await doSpawnSession('t', undefined, undefined, { joinThread: owner.threadId, sessionType: 'thread_owner' })
      expect(registry.get(member.sessionId)!.resumeIfNoBridge).toBeUndefined()
      registry.delete(member.sessionId)
    } finally { registry.delete(owner.sessionId); registry.deleteThread(owner.threadId) }
  })

  test('a launch whose bridge registered ahead of its record is not: it has connected', async () => {
    registered = true
    try { expect((await born()).resumeIfNoBridge).toBeUndefined() } finally { registered = false }
  })

  test("an engine whose channel is its own, not the bridge, is not: no bridge registration would ever clear it", async () => {
    engines.claude = fakeEngine('engine') as any
    try { expect((await born()).resumeIfNoBridge).toBeUndefined() } finally { engines.claude = fakeEngine('bridge') as any }
  })

  test('tryResume hands the mark to the launch it starts', async () => {
    // The bridge registers just after the record is born: tryResume's health wait passes at once, and the record shows the mark.
    ;(transport as any).has = (id: string) => !!registry.get(id)
    try {
      for (const byNoBridgeResume of [true, undefined] as const) {
        const r = await tryResume({ topic: 't', threadId: 'thread-rinb', claudeSessionId: 'C-1', ...(byNoBridgeResume && { byNoBridgeResume }) })
        const info = registry.get(r!.sessionId)!
        registry.delete(r!.sessionId)
        registry.deleteThread(r!.threadId)
        expect(info.resumeIfNoBridge).toBe(byNoBridgeResume ? undefined : true)
      }
    } finally { (transport as any).has = () => registered }
  })

  test("the resumed session alone is told the automatic resume's notice, once, through the normal delivery queue", async () => {
    const queued: Array<{ sessionId: string; content: unknown }> = []
    ;(transport as any).sendOrQueue = (sessionId: string, msg: { content: unknown }) => { queued.push({ sessionId, content: msg.content }) }
    ;(transport as any).has = (id: string) => !!registry.get(id)
    try {
      const r = await tryResume({ topic: 't', threadId: 'thread-rinb', claudeSessionId: 'C-1', byNoBridgeResume: true, notice: NO_BRIDGE_RESUME_NOTICE })
      registry.delete(r!.sessionId)
      registry.deleteThread(r!.threadId)
      expect(queued).toEqual([{ sessionId: r!.sessionId, content: NO_BRIDGE_RESUME_NOTICE }])
    } finally { (transport as any).sendOrQueue = () => {}; (transport as any).has = () => registered }
  })
})

describe('spent when the bridge first registers', () => {
  let dir: string
  let sock: string
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'resume-if-no-bridge-'))
    sock = join(dir, 'd.sock')
    await new Promise<void>(r => socketServer.listen(sock, r))
  })
  afterAll(() => { socketServer.close(); rmSync(dir, { recursive: true, force: true }) })

  function register(sessionId: string): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = connect(sock)
      let buf = ''
      socket.on('connect', () => socket.write(JSON.stringify({ type: 'register', sessionId }) + '\n'))
      socket.on('data', d => { buf += d.toString(); if (buf.includes('"registered"')) resolve(socket) })
      socket.on('error', reject)
    })
  }

  test('a bridge that registers clears it, so a later loss keeps the disconnect handler\'s path and today\'s alert', async () => {
    const id = 'rinb-register-1'
    const info = {
      sessionId: id, topic: 't', threadId: `thread-${id}`, createdAt: Date.now(), lastActive: Date.now(),
      tmuxName: id, listening: false, engine: 'claude', adapter: engines.claude, sessionType: 'thread_owner', resumeIfNoBridge: true,
    } as SessionInfo
    registry.set(id, info)
    const socket = await register(id)
    try {
      expect(info.resumeIfNoBridge).toBeUndefined()
    } finally {
      socket.destroy()
      transport.bridges.delete(id)
      registry.delete(id)
    }
  })
})
