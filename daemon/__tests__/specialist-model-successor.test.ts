// A specialist's configured `model` reaches its sessions at their next handoff or revive: the successor and the revived session run
// (1) a model typed with `handoff <model>` / `respawn <model>`, else (2) the specialist's model now in hydra.toml, else (3) the session's
// own. A session no specialist fills keeps its own. The executors are stubbed (nothing is spawned): each test reads the model a path asked for.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { autoRecoverAfterBoot, reviveThread, _setRecoveryDeps, _resetRecoveryDeps } from '../../app/recovery.js'
import { handoffSpawnOpts } from '../../app/session-lifecycle.js'
import { gateway } from '../../infra/config.js'
import { registry, threadRegistry } from '../../sessions/registry.js'
import type { SessionInfo, ThreadSessionEntry } from '../../sessions/registry.js'
import { bornPolicy } from '../../app/restricted.js'
import { setSpecialistThread } from '../../sessions/specialists.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { fakeAdapter } from './test-harness.js'
import { withFakeTmux } from './fake-tmux.js'
import { engines } from '../../sessions/engine-instances.js'

const T = 'thread-smx-ops'
const PLAIN = 'thread-smx-plain'
let workdir = ''
let stderrWrite: typeof process.stderr.write
const seeded: string[] = []
const threads = new Set<string>()
type Tier = 'resume' | 'fork' | 'respawn'
/** What each tier was asked to start: the SpawnOpts doSpawnSession would get (tryResume's own request for the resume tier; tryRespawn's model argument as `model`). */
let asked: Array<{ tier: Tier; opts: any }> = []
let resumeOk = true

/** `ops` is a declared specialist whose model is `opus` unless a test says otherwise. */
function declare(extra: { model?: string; engine?: string } = { model: 'opus' }): void {
  _setHydraConfigForTesting({
    operator: 'op', connectors: {}, gateways: {}, slackApps: {}, places: {}, schedules: {}, rules: [], mcpServers: {},
    people: { op: { id: 'op', addresses: ['discord:100000000000000001'], roles: [], name: 'op' } },
    specialists: {
      ops: { id: 'ops', workdir, kickoff: 'be the helper', homePlace: '555', reachableBy: [], maxSessions: 20, renamedFrom: [], sessions: 'shared', restricted: false, ...extra },
      crm: { id: 'crm', workdir, kickoff: 'be the helper', homePlace: '555', reachableBy: [], maxSessions: 20, renamedFrom: [], sessions: 'per-conversation', restricted: false, model: 'haiku' },
    } as any,
  })
  setSpecialistThread('ops', T)
}

/** A dead session in `threadId`, on `sonnet`: its history entry and its record. */
function deadIn(threadId: string, tmuxName: string, born: { policy?: unknown; conversation?: { specialist: string; id: string } } = {}): SessionInfo {
  const sessionId = `sess-${tmuxName}-${threadId}`
  const entry = { sessionId, tmuxName, claudeSessionId: `C-${tmuxName}`, originType: 'spawn', engine: 'claude', startedAt: 1, endedAt: 2, messageCount: 3, model: 'sonnet', ...born } as ThreadSessionEntry
  threadRegistry.threads.set(threadId, { threadId, topic: 'the topic', threadUrl: `https://x/${threadId}`, respawnCount: 0, resumeCount: 0,
    createdAt: 1, lastActive: 1, totalMessages: 0, sessionHistory: [entry] } as any)
  threads.add(threadId)
  const info = { sessionId, tmuxName, threadId, topic: 'the topic', engine: 'claude', createdAt: 1, lastActive: 1, deadAt: 2, claudeSessionId: entry.claudeSessionId,
    sessionMetadata: { model: 'sonnet' }, sessionType: 'thread_owner', ...born, adapter: fakeAdapter({ liveness: () => 'dead' }) } as unknown as SessionInfo
  registry.set(sessionId, info)
  seeded.push(sessionId)
  return info
}

function started(tier: Tier, opts: any) {
  asked.push({ tier, opts })
  const sessionId = `new-${tier}-${asked.length}`
  registry.set(sessionId, { sessionId, tmuxName: opts.name ?? 'catalog', threadId: opts.existingThreadId ?? opts.threadId, engine: 'claude', createdAt: 3, lastActive: 3,
    adapter: fakeAdapter({ liveness: () => 'alive' }) } as unknown as SessionInfo)
  seeded.push(sessionId)
  return { name: opts.name ?? 'catalog', sessionId, threadId: opts.existingThreadId ?? opts.threadId, url: '' } as any
}

beforeAll(() => {
  workdir = mkdtempSync(join(tmpdir(), 'specialist-model-'))
  ;(registry as any).persist = () => {}
  ;(threadRegistry as any).persist = () => {}
})
afterAll(() => rmSync(workdir, { recursive: true, force: true }))

beforeEach(() => {
  asked = []; resumeOk = true
  stderrWrite = process.stderr.write
  process.stderr.write = (() => true) as any
  declare()
  _setRecoveryDeps({
    tryResume: (async (dead: any) => resumeOk ? started('resume', dead) : (asked.push({ tier: 'resume', opts: dead }), null)) as any,
    doSpawnSession: (async (_topic: string, _chat?: string, _msg?: string, opts?: any) => started(opts?.resumeSession || opts?.resumeCodex ? 'resume' : opts?.forkFrom ? 'fork' : 'respawn', opts)) as any,
    tryRespawn: (async (threadId: string, _topic: string, _from?: string, model?: string, extra?: any) => started('respawn', { ...extra, model, existingThreadId: threadId })) as any,
  })
})
afterEach(() => {
  process.stderr.write = stderrWrite
  _resetRecoveryDeps()
  for (const id of seeded.splice(0)) registry.delete(id)
  for (const t of threads) { registry.deleteThread(t); threadRegistry.threads.delete(t) }
  threads.clear()
  _setHydraConfigForTesting(undefined)
})

async function revive(threadId: string, tier: Tier, extra: Record<string, unknown> = {}) {
  if (tier === 'fork') resumeOk = false
  const out = await reviveThread({ thread: threadRegistry.get(threadId)!, ...(tier === 'respawn' && { respawnOnly: true }), ...extra })
  expect(out.ok).toBe(true)
  const last = asked.at(-1)!
  expect(last.tier).toBe(tier)
  return last.opts
}

describe('revive: the specialist\'s configured model, else the session\'s own', () => {
  for (const tier of ['resume', 'fork', 'respawn'] as const) {
    test(`${tier}: a specialist's session comes back on the model hydra.toml gives it now`, async () => {
      deadIn(T, 'ops')
      expect((await revive(T, tier)).model).toBe('opus')
    })

    test(`${tier}: a specialist with no model keeps its session's own`, async () => {
      declare({})
      deadIn(T, 'ops')
      expect((await revive(T, tier)).model).toBe('sonnet')
    })

    test(`${tier}: a session no specialist fills keeps its own`, async () => {
      deadIn(PLAIN, 'otter')
      expect((await revive(PLAIN, tier)).model).toBe('sonnet')
    })
  }

  test('a fresh start in a new thread takes the specialist\'s model', async () => {
    deadIn(T, 'ops')
    const out = await reviveThread({ thread: threadRegistry.get(T)!, newThreadIn: 'parent-channel' })
    expect(out.ok).toBe(true)
    expect(asked.at(-1)!.opts.model).toBe('opus')
  })

  test('a model typed with `respawn <model>` beats the specialist\'s', async () => {
    deadIn(T, 'ops')
    expect((await revive(T, 'respawn', { model: 'haiku', engine: 'claude' })).model).toBe('haiku')
  })

  test('a model another engine runs is not sent to this conversation\'s engine: its own is', async () => {
    declare({ model: 'astra' })
    deadIn(T, 'ops')
    expect((await revive(T, 'resume')).model).toBe('sonnet')
  })

  test('boot recovery: the specialist\'s session comes back on the specialist\'s model, not the one it died on', async () => {
    const info = deadIn(T, 'ops')
    info.adapter = engines.claude
    const fake = withFakeTmux()
    const env = { a: process.env.HYDRA_AUTO_RECOVER, s: process.env.SPAWN_CWD }
    const real = { send: gateway.send, sendDM: (gateway as any).sendDM }
    ;(gateway as any).send = async () => ({ id: 'm' })
    ;(gateway as any).sendDM = async () => ({ id: 'm' })
    process.env.HYDRA_AUTO_RECOVER = '1'
    process.env.SPAWN_CWD = fake.dir
    try {
      await autoRecoverAfterBoot()
      expect(asked.at(-1)!.opts.model).toBe('opus')
    } finally {
      ;(gateway as any).send = real.send
      ;(gateway as any).sendDM = real.sendDM
      for (const [k, v] of [['HYDRA_AUTO_RECOVER', env.a], ['SPAWN_CWD', env.s]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v
      fake.restore()
    }
  })
})

describe('handoff: the successor\'s model', () => {
  const live = (threadId: string, over: Partial<SessionInfo> = {}) => ({
    sessionId: `h-${threadId}`, tmuxName: threadId === T ? 'ops' : 'otter', threadId, topic: 't', engine: 'claude', createdAt: 1, lastActive: 1,
    sessionType: 'thread_owner', sessionMetadata: { model: 'sonnet' }, adapter: fakeAdapter({ liveness: () => 'alive' }), ...over,
  }) as unknown as SessionInfo

  test('a specialist\'s successor runs the specialist\'s model now', () => {
    expect(handoffSpawnOpts(live(T), '/h.md')).toMatchObject({ model: 'opus', engine: 'claude' })
  })

  test('a model typed with `handoff <model>` beats it', () => {
    expect(handoffSpawnOpts(live(T, { handoffSelection: { model: 'haiku', engine: 'claude' } }), '/h.md')).toMatchObject({ model: 'haiku', engine: 'claude' })
  })

  test('a specialist with no model: the successor keeps its predecessor\'s', () => {
    declare({})
    expect(handoffSpawnOpts(live(T), '/h.md')).toMatchObject({ model: 'sonnet', engine: 'claude' })
  })

  test('a session no specialist fills keeps its own', () => {
    expect(handoffSpawnOpts(live(PLAIN), '/h.md')).toMatchObject({ model: 'sonnet', engine: 'claude' })
  })

  test('a specialist whose model is on another engine: the successor starts on that engine, with that model', () => {
    declare({ model: 'astra' })
    expect(handoffSpawnOpts(live(T), '/h.md')).toMatchObject({ model: 'astra', engine: 'codex' })
  })

  test('a specialist that names only an engine: the predecessor\'s model stays only while the engine is the same', () => {
    declare({ engine: 'codex' })
    expect(handoffSpawnOpts(live(T), '/h.md')).toMatchObject({ model: undefined, engine: 'codex' })
    declare({ engine: 'claude' })
    expect(handoffSpawnOpts(live(T), '/h.md')).toMatchObject({ model: 'sonnet', engine: 'claude' })
  })
})
