// The pool answers for every host a record can name. A record naming a host hydra.toml does not declare (never declared, or removed since) reads as unreachable
// everywhere: never dead (nothing is revived elsewhere), never local, and nothing throws on the way to that answer.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { handleCLIRequest } from '../../app/cli-handler.js'
import { carryOver } from '../../app/lifecycle/channel.js'
import { PolicyRefusal } from '../../shared/launch-policy.js'
import { hostForSpawn, pendingOn } from '../../app/placement.js'
import { doSpawnSession } from '../../app/session-lifecycle.js'
import { deliverToSession } from '../../app/targets.js'
import { ClaudeEngine } from '../../engines/claude-engine.js'
import { STATE_DIR } from '../../infra/config.js'
import { hosts, type DeclaredHost } from '../../infra/host/pool.js'
import { HostUnreachableError } from '../../infra/host/errors.js'
import { bridgeReadiness } from '../../infra/plugin-manifest.js'
import { transport } from '../../sessions/bridge-transport.js'
import { issueSessionToken } from '../../sessions/cli-caller.js'
import { engines } from '../../sessions/engine-instances.js'
import { blocksRecovery, occupancyOf } from '../../sessions/occupancy.js'
import { registry, SessionRegistry, type SessionInfo } from '../../sessions/registry.js'
import type { Host, HostName } from '../../shared/host-protocol.js'
import { withFakeTmux } from './fake-tmux.js'
import './arm-gate.js'

process.stderr.write = (() => true) as any

const MINI = 'mini2' as HostName
const GONE = { host: MINI }
afterEach(() => hosts.configure([]))

describe('a record naming a host no config declares', () => {
  test('every answer is unreachable, and the same host is answered for twice', async () => {
    const h = hosts.of(GONE)
    expect(h).toBe(hosts.of(GONE))
    expect(h.view().liveness('any')).toBe('unreachable')
    expect(await h.start({ tmuxName: 't', command: 'true' })).toBe('unreachable')
    expect(await h.stop('t')).toBe('unreachable')
    const calls: Array<() => Promise<unknown>> = [
      () => h.snapshot(), () => h.screen({ tmuxName: 't' }), () => h.interact({ tmuxName: 't' }, { kind: 'interrupt' }),
      () => h.worktree({ kind: 'adopt', path: '/x' }), () => h.put({ kind: 'text_file', text: 'x', from: 'a', to: 'b' }),
      () => h.pull({ kind: 'confined', policy: {} as never, files: [], maxFiles: 1 }), () => h.runTask({ kind: 'detect_pr', cwd: '/x' }),
    ]
    for (const call of calls) await expect(call()).rejects.toBeInstanceOf(HostUnreachableError)
  })

  test('its occupancy is unreachable and blocks recovery; a hydra call with its token does not throw', async () => {
    const { token, hash } = issueSessionToken()
    const info = { sessionId: 'hp-1', tmuxName: 'hp-1-tmux', threadId: 'hp-1-thread', topic: '', engine: 'claude', adapter: engines.claude, sessionType: 'thread_owner', createdAt: Date.now(), lastActive: Date.now(), listening: false, sessionTokenHash: hash, bridgeToken: true, host: MINI } as unknown as SessionInfo
    registry.set(info.sessionId, info)
    try {
      const occ = occupancyOf(info, { connected: false })
      expect(occ).toBe('unreachable')
      expect(blocksRecovery(occ)).toBe(true)
      const res = await handleCLIRequest({ type: 'cli', command: 'progress', id: 'hp', params: { sessionId: info.sessionId, progress: {} }, caller: { token } } as never)
      expect(res).toHaveProperty('ok')
    } finally { registry.delete(info.sessionId); transport.bridges.delete(info.sessionId) }
  })
})

describe('a record on another machine at boot', () => {
  test('keeps the state it was saved with: this machine\'s tmux says nothing about it', () => {
    const file = join(STATE_DIR, 'sessions.json')
    const before = (() => { try { return readFileSync(file, 'utf8') } catch { return undefined } })()
    const rec = (id: string, host?: HostName) => ({ sessionId: id, tmuxName: `${id}-tmux-none`, threadId: `${id}-th`, topic: '', engine: 'claude', sessionType: 'thread_owner', createdAt: 1, lastActive: 1, listening: false, ...(host && { host }) })
    writeFileSync(file, JSON.stringify([rec('boot-remote', MINI), rec('boot-local')]))
    try {
      const reloaded = new SessionRegistry()
      expect(reloaded.get('boot-remote')?.deadAt).toBeUndefined()
      expect(reloaded.get('boot-local')?.deadAt).toBeDefined()
    } finally { if (before === undefined) writeFileSync(file, '[]'); else writeFileSync(file, before) }
  })
})

describe('a successor stays on its predecessor\'s machine', () => {
  test('carryOver names the host (local for a record that names none), and a spawn that carries it is not placed', () => {
    expect(carryOver({ host: MINI } as SessionInfo).host).toBe(MINI)
    expect(carryOver({} as SessionInfo).host).toBe(hosts.localName)
    // mini2 is not declared and not answering: the revive still names it, and nothing starts elsewhere.
    expect(hostForSpawn({ carryOver: carryOver({ host: MINI } as SessionInfo) }, 'claude')).toMatchObject({ refused: expect.stringContaining('host mini2 is not answering') })
  })

  test('a handoff to an engine that only runs on local is refused when the work is on another machine', () => {
    const carried = { carryOver: carryOver({ host: MINI } as SessionInfo) }
    for (const engine of ['codex', 'agy', 'omp'] as const) expect(hostForSpawn(carried, engine)).toEqual({ refused: expect.stringContaining(`runs only on local; this session's work is on mini2`) })
    const localCodex = hostForSpawn({ carryOver: carryOver({} as SessionInfo) }, 'codex')
    expect(localCodex).toMatchObject({ host: hosts.localName })
    if ('started' in localCodex) localCodex.started()
  })
})

describe('a session on a declared host', () => {
  let stub: ReturnType<typeof withFakeTmux>
  beforeEach(() => { stub = withFakeTmux() })
  afterEach(() => { stub.restore(); bridgeReadiness.run = real })
  const real = bridgeReadiness.run

  test('starts through its host via structured Host.launch without touching local tmux', async () => {
    const launched: Array<{ sessionId: string; tmuxName: string; mode: { kind: string; prompt?: string } }> = []
    const fake = {
      name: MINI,
      bridgeEndpoint: '/tmp/hydra-bridge-mini2.sock',
      view: () => ({ liveness: () => 'alive' }),
      launch: async (spec: { sessionId: string; tmuxName: string; mode: { kind: string; prompt?: string } }) => {
        launched.push(spec)
        return { ok: true as const, liveness: 'alive' as const, launchCwd: '/tmp', exitFilePath: '/e', stderrLogPath: '/s', debugLogPath: '/d' }
      },
    } as unknown as DeclaredHost
    hosts.configure([fake])
    bridgeReadiness.run = async () => false
    await new ClaudeEngine({} as never).launch({ sessionId: 'hp-l', tmuxName: 'hp-l-t', host: MINI, cwd: '/tmp', originalCwd: '/tmp', model: 'claude-opus-4-1', prompt: 'hi' })
    expect(launched).toHaveLength(1)
    expect(launched[0]).toMatchObject({ sessionId: 'hp-l', tmuxName: 'hp-l-t', mode: { kind: 'fresh', prompt: 'hi' } })
    expect(stub.calls().some(c => c.startsWith('new-session'))).toBe(false)   // the daemon's own tmux is not asked
  })
})

test('hosts.of(a record naming no host) is local even when other hosts are configured', () => {
  hosts.configure([{ name: MINI, bridgeEndpoint: '/x', view: () => ({ liveness: () => 'alive' }) } as unknown as DeclaredHost])
  expect(hosts.of({})).toBe(hosts.local)
})

test('a message to a local session whose tmux does not answer keeps the old wording and names no host', async () => {
  const info = { sessionId: 'hp-n', tmuxName: 'hp-n-tmux', threadId: 'hp-n-th', topic: '', engine: 'claude', adapter: engines.claude, sessionType: 'thread_owner', createdAt: Date.now(), lastActive: Date.now(), listening: false } as unknown as SessionInfo
  registry.set(info.sessionId, info)
  const view = hosts.local.view
  hosts.local.view = () => ({ liveness: () => 'unreachable' })
  try {
    const res = await deliverToSession(info, 'hi', {})
    expect(res).toEqual({ ok: false, failure: { kind: 'deferred', reason: expect.stringContaining('hp-n-tmux is unreachable (its host cannot be reached)') } })
    expect(!res.ok && res.failure.reason).not.toContain('waits for')
  } finally { hosts.local.view = view; registry.delete(info.sessionId) }
})

test('a message to a session whose host is not answering is refused naming the host, ', async () => {
  const info = { sessionId: 'hp-m', tmuxName: 'hp-m-tmux', threadId: 'hp-m-th', topic: '', engine: 'claude', adapter: engines.claude, sessionType: 'thread_owner', createdAt: Date.now(), lastActive: Date.now(), listening: false, host: MINI } as unknown as SessionInfo
  registry.set(info.sessionId, info)
  try {
    expect(await deliverToSession(info, 'hi', {})).toEqual({ ok: false, failure: { kind: 'deferred', reason: expect.stringContaining('session hp-m-tmux waits for mini2') } })
  } finally { registry.delete(info.sessionId) }
})

test('a spawn that throws after placement leaves nothing counted as starting', async () => {
  // The gateway has no token here, so the spawn fails opening its thread: after placement, and not as a refusal.
  const err = await doSpawnSession('t', 'chan', 'msg', {}).catch(e => e)
  expect(err).toBeInstanceOf(Error)
  expect(err).not.toBeInstanceOf(PolicyRefusal)
  expect(pendingOn(hosts.localName)).toBe(0)
})
