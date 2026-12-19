// The pool answers for every host a record can name. A record naming a host hydra.toml does not declare (never declared, or removed since) reads as unreachable
// everywhere: never dead (nothing is revived elsewhere), never local, and nothing throws on the way to that answer.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { handleCLIRequest } from '../../app/cli-handler.js'
import { carryOver } from '../../app/lifecycle/channel.js'
import { hostForSpawn } from '../../app/placement.js'
import { deliverToSession } from '../../app/targets.js'
import { ClaudeEngine } from '../../engines/claude-engine.js'
import { STATE_DIR } from '../../infra/config.js'
import { hosts, type DeclaredHost } from '../../infra/host/pool.js'
import { HostUnreachableError } from '../../infra/host/ssh-host.js'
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
    expect(hostForSpawn({ carryOver: carryOver({ host: MINI } as SessionInfo) }, 'claude')).toMatchObject({ host: MINI })
  })
})

describe('a session on a declared host', () => {
  let stub: ReturnType<typeof withFakeTmux>
  beforeEach(() => { stub = withFakeTmux() })
  afterEach(() => { stub.restore(); bridgeReadiness.run = real })
  const real = bridgeReadiness.run

  test('starts through its host, with that host\'s endpoint as DAEMON_SOCK', async () => {
    const started: string[] = []
    const fake = { name: MINI, bridgeEndpoint: '/tmp/hydra-bridge-mini2.sock', view: () => ({ liveness: () => 'alive' }), start: async (spec: { command: string }) => { started.push(spec.command); return 'alive' } } as unknown as DeclaredHost
    hosts.configure([fake])
    bridgeReadiness.run = async () => false
    await new ClaudeEngine({} as never).launch({ sessionId: 'hp-l', tmuxName: 'hp-l-t', host: MINI, cwd: '/tmp', originalCwd: '/tmp', model: 'claude-opus-4-1', prompt: 'hi' })
    expect(started).toHaveLength(1)
    expect(started[0]).toContain(`export DAEMON_SOCK='/tmp/hydra-bridge-mini2.sock'`)
    expect(stub.calls().some(c => c.startsWith('new-session'))).toBe(false)   // the daemon's own tmux is not asked
  })
})

test('a message to a session whose host is not answering is refused naming the host, ', async () => {
  const info = { sessionId: 'hp-m', tmuxName: 'hp-m-tmux', threadId: 'hp-m-th', topic: '', engine: 'claude', adapter: engines.claude, sessionType: 'thread_owner', createdAt: Date.now(), lastActive: Date.now(), listening: false, host: MINI } as unknown as SessionInfo
  registry.set(info.sessionId, info)
  try {
    expect(await deliverToSession(info, 'hi', {})).toEqual({ ok: false, exit: 5, reason: expect.stringContaining('session hp-m-tmux waits for mini2') })
  } finally { registry.delete(info.sessionId) }
})
