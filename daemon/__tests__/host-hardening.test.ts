// Remote hosts when something goes wrong: a launch that fails, a host that drops mid-recovery, and answers that arrive late or not at all.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test'
import { EventEmitter } from 'events'
import * as fs from 'fs'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { __test as bridgeServerTest } from '../../app/bridge-server.js'
import { observeHosts, setHostRecoveryHandler, startHosts, stopHosts } from '../../app/host-fleet.js'
import { tryResume } from '../../app/lifecycle/revive.js'
import { _resetRecoveryDeps, _setRecoveryDeps, autoRecoverAfterBoot, autoRecoverHost } from '../../app/recovery.js'
import { doSpawnSession } from '../../app/session-lifecycle.js'
import { connectHost, type HostConnectHandle } from '../../cli/host-connect.js'
import { appendBridgeLife } from '../../infra/bridge-life-file.js'
import { readLoginFailedTurn } from '../../engines/claude-transcript.js'
import { gateway, STATE_DIR } from '../../infra/config.js'
import { conversationsOf } from '../../infra/conversations.js'
import { HostUnreachableError } from '../../infra/host/errors.js'
import { LocalHost } from '../../infra/host/local-host.js'
import { launchClaudeOnHost } from '../../infra/host/local-launch.js'
import { hosts, type DeclaredHost } from '../../infra/host/pool.js'
import { WsHost, WsHostHub, type WsHostHubOptions } from '../../infra/host/ws-host.js'
import { applyTranscriptChunk, remoteTranscriptOffset, setRemoteTranscriptStateDir } from '../../infra/remote-transcripts.js'
import { readTail } from '../../infra/usage.js'
import * as vitals from '../../infra/vitals-snapshot.js'
import reviewProto from '../../protocols/review.js'
import { transport } from '../../sessions/bridge-transport.js'
import { engines } from '../../sessions/engine-instances.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { bridgeLifeDir, bridgeLifePath } from '../../shared/bridge-life.js'
import { nowMs } from '../../shared/clock.js'
import type { ClaudeLaunchSpec, HostName, SessionLiveness } from '../../shared/host-protocol.js'
import { WIRE_VERSION } from '../../shared/host-wire.js'
import type { VitalsSnapshot } from '../../shared/vitals-types.js'
import { createStartedHarness } from './test-harness.js'
import './arm-gate.js'

const MINI = 'mini-hard' as HostName
const THREAD = 'hard-thread'
const stderr = process.stderr.write
beforeAll(() => { process.stderr.write = (() => true) as never })
afterAll(() => { process.stderr.write = stderr })

const dirs: string[] = []
const tmpDir = (prefix: string): string => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d }
function deferred<T = void>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

const saved = { send: gateway.send, getThreadUrl: gateway.getThreadUrl, fetchChannel: gateway.fetchChannel, createThread: gateway.createThread, spawnCwd: process.env.SPAWN_CWD, auto: process.env.HYDRA_AUTO_RECOVER }
beforeEach(() => {
  Object.assign(gateway, {
    send: async (c: string) => ({ id: 'm', channelId: c }), getThreadUrl: async () => 'https://x/t',
    createThread: async () => ({ id: THREAD }), fetchChannel: async () => ({ isThread: false, isDM: false, parentId: null }),
  })
  process.env.SPAWN_CWD = '/daemon/projects'
})
afterEach(() => {
  const { send, getThreadUrl, fetchChannel, createThread } = saved
  Object.assign(gateway, { send, getThreadUrl, fetchChannel, createThread })
  for (const [k, v] of [['SPAWN_CWD', saved.spawnCwd], ['HYDRA_AUTO_RECOVER', saved.auto]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  for (const s of [...registry.values()]) { transport.bridges.delete(s.sessionId); transport.messageQueues.delete(s.sessionId); registry.delete(s.sessionId) }
  registry.deleteThread(THREAD)
  threadRegistry.threads.delete(THREAD)
  hosts.configure([])
  stopHosts()
  _resetRecoveryDeps()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** A declared host that answers as told. `launch` gets each spec; `up: false` is a host that says nothing. */
function fakeHost(over: Record<string, unknown> = {}) {
  const h = {
    name: MINI, bridgeEndpoint: '/far/b.sock', up: true, launches: [] as ClaudeLaunchSpec[],
    view: () => ({ liveness: (): SessionLiveness => (h.up ? 'alive' : 'unreachable') }),
    reading: () => (h.up ? { freeRamMB: 9_000 } : undefined),
    cachedSnapshot: () => undefined,
    snapshot: async () => { if (!h.up) throw new HostUnreachableError(MINI); return {} },
    stop: async () => 'stopped',
    launch: async (spec: ClaudeLaunchSpec) => {
      h.launches.push(spec)
      return { ok: true, liveness: 'alive', launchCwd: spec.cwd ?? '/far/home', exitFilePath: '/far/exit', stderrLogPath: '/far/err', debugLogPath: '/far/dbg', claudeSessionId: 'c-far' }
    },
    ...over,
  }
  hosts.configure([h as unknown as DeclaredHost])
  return h
}

describe('where a remote session starts', () => {
  // Regression: the daemon's own SPAWN_CWD was sent to every host, where the folder is missing or is some other one.
  test('a spawn that names no folder leaves it to the host; one that names a folder sends it, even when it is spelled like SPAWN_CWD', async () => {
    const h = fakeHost()
    const r = await doSpawnSession('t', 'chan', undefined, { host: MINI })
    expect(h.launches[0]).not.toHaveProperty('cwd')
    // The record says where it really runs: a later fork or question to it starts there.
    expect(registry.get(r.sessionId)?.sessionMetadata?.cwd).toBe('/far/home')

    registry.get(r.sessionId)!.deadAt = nowMs()
    registry.delete(r.sessionId)
    await doSpawnSession('t', 'chan', undefined, { host: MINI, resumeFrom: 'c-1', launchCwd: '/daemon/projects' })
    expect(h.launches[1]?.cwd).toBe('/daemon/projects')
  })

  // Regression: a fork into a worktree starts where its parent did; with no launch folder on record, that is the host's own default.
  test('fork + worktree: the worktree is named, the daemon folder is not', async () => {
    const h = fakeHost({ worktree: async () => ({ ok: true, worktree: { repo: '/far/r', path: '/far/wt', branch: 'wt/x' } }) })
    await doSpawnSession('t', 'chan', undefined, { host: MINI, worktree: 'r', forkFrom: { claudeSessionId: 'c-1', parentName: 'p' } })
    expect(h.launches[0]).toMatchObject({ worktreePath: '/far/wt' })
    expect(h.launches[0]).not.toHaveProperty('cwd')
    const fresh = [...registry.values()][0]!
    fresh.deadAt = nowMs(); registry.delete(fresh.sessionId)
    await doSpawnSession('t', 'chan', undefined, { host: MINI, worktree: 'r' })
    expect(h.launches[1]?.cwd).toBe('/far/wt')
  })

  // Regression: starting in the default folder wrote a trust entry for it, which covers every project under it.
  test('the host trusts a folder the spawn named, never its own default', async () => {
    const config = tmpDir('hard-cc-'), home = tmpDir('hard-home-'), state = tmpDir('hard-st-'), bin = tmpDir('hard-bin-')
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\nexit 0\n'); chmodSync(join(bin, 'claude'), 0o755)
    writeFileSync(join(config, '.claude.json'), '{"projects":{}}')
    const was = { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR }
    process.env.PATH = `${bin}:${was.PATH}`; process.env.CLAUDE_CONFIG_DIR = config
    const trusted = () => Object.keys(JSON.parse(readFileSync(join(config, '.claude.json'), 'utf8')).projects)
    const launch = (cwd?: string) => launchClaudeOnHost(
      { tmuxName: 'hard', sessionId: 's-1', model: 'claude-opus-4-1', platform: 'discord', mode: { kind: 'fresh', prompt: 'hi' }, ...(cwd && { cwd }) },
      { stateDir: state, configDir: config, spawnCwd: home, bridgeEndpoint: join(state, 'b.sock'), start: async () => 'dead' })
    try {
      expect(await launch()).toMatchObject({ ok: true, launchCwd: home })
      expect(trusted()).toEqual([])
      // A fork of a session that started there names it; it is as broad as before.
      expect(await launch(`${home}/`)).toMatchObject({ ok: true })
      expect(trusted()).toEqual([])
      // So does a link to it: the trust entry would be for the folder it leads to.
      const link = join(state, 'link'); symlinkSync(home, link)
      expect(await launch(link)).toMatchObject({ ok: true })
      expect(trusted()).toEqual([])
      const project = join(home, 'project'); mkdirSync(project)
      expect(await launch(project)).toMatchObject({ ok: true, launchCwd: project })
      expect(trusted()).toContain(project)
      // The host's own config dir, the one claude_auth reads, not this process's.
      const other = tmpDir('hard-cc2-'); writeFileSync(join(other, '.claude.json'), '{"projects":{}}')
      const host = new LocalHost({ stateDir: state, spawnCwd: home, bridgeEndpoint: join(state, 'b.sock'), claudeConfigDir: () => other })
      host.start = async () => 'dead'
      expect(await host.launch({ tmuxName: 'hard', sessionId: 's-2', model: 'claude-opus-4-1', platform: 'discord', mode: { kind: 'fresh', prompt: 'hi' }, cwd: project })).toMatchObject({ ok: true })
      expect(Object.keys(JSON.parse(readFileSync(join(other, '.claude.json'), 'utf8')).projects)).toContain(project)
    } finally { for (const [k, v] of Object.entries(was)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } }
  })

  // Regression: a local folder that does not exist was found out only after a thread had been opened for the session.
  test('a missing local cwd is refused before any thread is made', async () => {
    const made = jest.fn(async () => ({ id: THREAD }))
    Object.assign(gateway, { createThread: made })
    fakeHost()
    await expect(doSpawnSession('t', 'chan', undefined, { cwd: '/nonexistent/hard' })).rejects.toThrow('does not exist')
    expect(made).not.toHaveBeenCalled()
  })
})

// Regression: a bridge that registered during a launch that then failed stayed connected under an id with no record, where it got an owner's tools.
test('a launch that fails cuts the bridge that came early', async () => {
  const sock = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false, write: () => true, end() { this.writableEnded = true }, destroy() { this.destroyed = true } })
  let sid = ''
  fakeHost({
    launch: async (spec: ClaudeLaunchSpec) => {
      sid = spec.sessionId
      bridgeServerTest!.handleBridgeMessage({ sessionId: '', socket: sock as never, buf: '', sourceHost: MINI }, JSON.stringify({ type: 'register', sessionId: sid, sessionToken: spec.sessionToken }))
      expect(transport.get(sid)).toBeDefined()
      return { ok: false, reason: 'no claude there' }
    },
  })
  await expect(doSpawnSession('t', 'chan', undefined, { host: MINI })).rejects.toThrow('no claude there')
  expect(transport.get(sid)).toBeUndefined()
  expect(sock.writableEnded).toBe(true)
})

// Regression: a pushed transcript named only by its tmux session went to the last thread that had used the name, so a new session's words were shown there.
test('a transcript pushed for a reused name is the new session\'s, and no one\'s once that has ended', async () => {
  let hub!: WsHostHubOptions
  const stateDir = tmpDir('hard-tx-')
  startHosts({ [MINI]: { name: MINI, tokenEnv: 'HYDRA_HOST_TOKEN_HARD' } }, { port: 0, hostname: '127.0.0.1' },
    { stateDir, daemonId: 'hard-d', observe: async () => {}, createHub: o => { hub = o; return { port: 1, stop: () => {} } } })
  const push = (claudeSessionId: string, tmuxName: string) =>
    hub.onPushTranscript!(MINI, { v: WIRE_VERSION, type: 'push_transcript', claudeSessionId, offset: 0, bytesB64: 'aGk=', gen: '1:1', tmuxName })
  const old = 'hard-old-session'
  let name = ''
  fakeHost({ launch: async (spec: ClaudeLaunchSpec) => {
    name = spec.tmuxName
    threadRegistry.threads.set('hard-old', { threadId: 'hard-old', sessionHistory: [{ sessionId: old, tmuxName: name, host: MINI, startedAt: nowMs() + 1_000, endedAt: nowMs() + 2_000 }] } as never)
    push('conv-pending', name)
    return { ok: true, liveness: 'alive', launchCwd: '/far', exitFilePath: '/far/exit', stderrLogPath: '/far/err', debugLogPath: '/far/dbg', claudeSessionId: 'c-far' }
  } })
  try {
    const { sessionId } = await doSpawnSession('t', 'chan', undefined, { host: MINI })
    expect(conversationsOf(sessionId)).toContain('conv-pending')
    registry.delete(sessionId)
    push('conv-stale', name)
    expect(conversationsOf(old)).toEqual([])
    expect(conversationsOf(sessionId)).not.toContain('conv-stale')
    expect(remoteTranscriptOffset(MINI, 'conv-pending', stateDir)).toBe(2)
    expect(remoteTranscriptOffset(MINI, 'conv-stale', stateDir)).toBe(0)
  } finally { threadRegistry.threads.delete('hard-old'); setRemoteTranscriptStateDir(STATE_DIR) }
})

// Regression: a mirror that was behind said a turn was still lost to the login, or that no wakeup was pending, and hydra resent or relaunched on it.
test('a remote mirror decides neither a resend nor a relaunch', () => {
  const failed = JSON.stringify({
    type: 'assistant', uuid: 'f-1', timestamp: '2026-12-03T17:32:10.343Z', isApiErrorMessage: true, error: 'authentication_failed',
    message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'Login reached its time limit · Please run /login' }] },
  }) + '\n'
  expect(applyTranscriptChunk(MINI, { claudeSessionId: 'conv-login', offset: 0, bytes: Buffer.from(failed) }, { stateDir: STATE_DIR })).toMatchObject({ ok: true })
  const info = { tmuxName: 'hard-far', claudeSessionId: 'conv-login', host: MINI } as SessionInfo
  try {
    expect(readLoginFailedTurn(engines.claude.logPath!(info)!, readTail)).not.toBeNull()   // the mirror does say so
    expect(engines.claude.loginFailedTurn!(info)).toBeNull()
    expect(engines.claude.pendingWakeup!(info)).toBe('unknown')
  } finally { rmSync(join(STATE_DIR, 'remote-transcripts', MINI), { recursive: true, force: true }) }
})

// Regression: a transcript the host cannot read failed the call as a broken protocol instead of saying why.
test('a transcript that cannot be read is refused with the reason', async () => {
  const config = realpathSync(tmpDir('hard-tc-')), file = join(config, 'projects', '-p', 'conv-locked.jsonl')
  mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, 'x')
  const host = new LocalHost({ stateDir: tmpDir('hard-ts-'), claudeConfigDir: () => config })
  host.recordHydraSession('hard', 'conv-locked')
  // Gone between the look and the stat, and refused when it is opened.
  for (const call of ['statSync', 'openSync'] as const) {
    const real = fs[call] as (...a: unknown[]) => unknown
    const spy = spyOn(fs, call).mockImplementation(((...a: unknown[]) => { if (a[0] === file) throw new Error(`no ${call}`); return real(...a) }) as never)
    try { expect(await host.pull({ kind: 'transcript', claudeSessionId: 'conv-locked', offset: 0 })).toEqual({ ok: false, reason: `no ${call}` }) } finally { spy.mockRestore() }
  }
})

describe('a host that drops and returns', () => {
  const calls = { recover: 0, runs: 0 }
  const arm = (looked: () => boolean) => {
    calls.recover = calls.runs = 0
    setHostRecoveryHandler(async () => { calls.recover++; return looked() }, undefined, async () => { calls.runs++ })
  }
  const observe = async (h: { up: boolean }, up: boolean) => { h.up = up; await observeHosts(); await Bun.sleep(0) }
  /** The link's own word that it went down, as the hub gives it. */
  const drop = (h: { up: boolean }) => {
    h.up = false
    let gone: ((n: HostName) => void) | undefined
    startHosts({ x: { name: MINI, tokenEnv: 'HYDRA_HOST_TOKEN_X' } }, { port: 0, hostname: '127.0.0.1' }, { stateDir: tmpDir('hard-hub-'), observe: async () => {}, createHub: o => { gone = o.onHostDisconnected; return { port: 0, stop: () => {} } } })
    hosts.configure([h as unknown as DeclaredHost])
    gone!(MINI)
  }

  // Regression: boot recovery was ticked off when it was asked for, so a host that dropped before its turn was never recovered.
  test('boot recovery is done once a pass has looked at the host, and not before', async () => {
    const h = fakeHost()
    let looked = false
    arm(() => looked)
    await observe(h, true); drop(h)
    looked = true
    await observe(h, true); drop(h); await observe(h, true)
    expect(calls.recover).toBe(2)   // the first looked at nothing; the second did; the third return asks no more
    expect(calls.runs).toBe(3)      // runs are resumed on every return: a drop that was not noticed would skip one
  })

  // Regression: a run left waiting while the host's snapshot was being renewed waited for a return that never came.
  test('a host that never left still wakes its waiting runs and its recovery, once it can be read', async () => {
    let readable = false
    const h = fakeHost({ view: () => ({ liveness: () => (readable ? 'dead' : 'unreachable') }) })
    arm(() => readable)
    await observe(h, true)
    await observe(h, true)
    expect(calls).toEqual({ recover: 1, runs: 1 })
    readable = true
    await observe(h, true)
    expect(calls).toEqual({ recover: 2, runs: 2 })
  })

  // Regression: a snapshot late behind a large transfer read as a disconnect, and the next one as a return, with all a return sets off.
  test('a late snapshot on a link that is still up is not a disconnect; a link that went down is', async () => {
    let late = false
    const h = fakeHost({ snapshot: async () => { if (late) throw new HostUnreachableError(MINI); return {} } })
    const stray = { sessionId: 'hard-stray', tmuxName: 'hard-stray-t', threadId: 'hard-stray-th', topic: 't', engine: 'claude', adapter: engines.claude, sessionType: 'thread_owner', createdAt: 1, lastActive: 1, listening: false, host: MINI } as unknown as SessionInfo
    arm(() => true)
    await observe(h, true)
    registry.set(stray.sessionId, stray)
    let log = ''
    process.stderr.write = ((s: string) => { log += s; return true }) as never
    try {
      late = true; await observe(h, true)
      late = false; await observe(h, true)
      expect(log).toContain('snapshot failed')
      expect(log).not.toContain('is answering')
      // A link that did go down is a return when it comes back: its sessions are checked against the new snapshot.
      drop(h); await observe(h, true)
      expect(log).toContain('is answering')
    } finally { process.stderr.write = (() => true) as never }
  })

  // Regression: a session left as "not known" waits for its host's word, and a host that never disconnected gave none.
  test('a connected host that can be read again has its sessions checked, once', async () => {
    let readable = true, log = ''
    const h = fakeHost({ view: () => ({ liveness: () => (readable ? 'alive' : 'unreachable') }) })
    arm(() => true)
    await observe(h, true)
    registry.set('hard-left', { sessionId: 'hard-left', tmuxName: 'hard-left-t', threadId: 'hard-left-th', topic: 't', engine: 'claude', adapter: engines.claude, sessionType: 'thread_owner', createdAt: 1, lastActive: 1, listening: false, host: MINI } as unknown as SessionInfo)
    process.stderr.write = ((s: string) => { log += s; return true }) as never
    try {
      readable = false; await observe(h, true)
      expect(log).not.toContain('is answering')
      readable = true; await observe(h, true); await observe(h, true)
    } finally { process.stderr.write = (() => true) as never }
    expect(log.split('is answering')).toHaveLength(2)
  })

  // Regression: the queued recovery of a host that dropped while it waited ran against nothing, and counted as done.
  test('a recovery that waits its turn says whether the host was there when it came', async () => {
    const seed = (id: string, host?: HostName) => {
      registry.set(id, { sessionId: id, tmuxName: `${id}-t`, threadId: `${id}-th`, topic: 't', engine: 'claude', adapter: Object.assign(Object.create(engines.claude), { liveness: () => 'dead' }), sessionType: 'thread_owner', createdAt: 1, lastActive: nowMs(), lastOperatorMessageAt: nowMs(), listening: false, deadAt: nowMs(), claudeSessionId: `c-${id}`, ...(host && { host }) } as unknown as SessionInfo)
      threadRegistry.threads.set(`${id}-th`, { threadId: `${id}-th`, topic: 't', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0, sessionHistory: [{ sessionId: id, tmuxName: `${id}-t`, engine: 'claude', originType: 'spawn', startedAt: 1, endedAt: 1, messageCount: 0, claudeSessionId: `c-${id}` }] } as never)
    }
    const h = fakeHost({ view: () => ({ liveness: () => (h.up ? 'dead' : 'unreachable') }) })
    process.env.HYDRA_AUTO_RECOVER = '1'
    process.env.SPAWN_CWD = tmpdir()
    const dm = spyOn(gateway, 'sendDM').mockResolvedValue({ id: 'dm' } as never)
    const local = spyOn(hosts.local, 'view').mockReturnValue({ liveness: () => 'dead' })
    const started = deferred(), gate = deferred()
    _setRecoveryDeps({ tryResume: async req => { started.resolve(); await gate.promise; return { name: 'r', sessionId: 'r-1', threadId: req.threadId, url: '' } } })
    try {
      seed('hard-local')
      const boot = autoRecoverAfterBoot(undefined, undefined, nowMs())
      await started.promise
      const queued = autoRecoverHost(MINI)
      h.up = false
      gate.resolve()
      await boot
      expect(await queued).toBe(false)
      h.up = true
      expect(await autoRecoverHost(MINI)).toBe(true)
    } finally { dm.mockRestore(); local.mockRestore(); threadRegistry.threads.delete('hard-local-th') }
  })

  // Regression: a guest recorded before hosts were (no host: this machine) was resumed on its remote owner's machine; and a guest whose record was deleted before the 3 s resume came back on the daemon's machine, where its conversation is not.
  test.each([[MINI, MINI], [undefined, 'local' as HostName]])('a guest on %s resumed mid-run comes back on %s', async (recorded, expected) => {
    const harness = await createStartedHarness(reviewProto, { rounds: 1 })
    try {
      harness.mockResume()
      harness.setSessionDead('critic', 'c-critic')
      const sid = harness.sessionId('critic')
      registry.get(sid)!.host = recorded
      registry.get(harness.sessionId('owner'))!.host = MINI
      harness.disconnect('critic')
      registry.delete(sid)
      await harness.tick(3_000)
      expect(harness.spawnOptsSeen.at(-1)).toMatchObject({ resumeFrom: 'c-critic', host: expected })
    } finally { harness.dispose() }
  })
})

// Regression: when the host could not say whether a resumed session had exited, silence read as "no exit file" or as a death.
describe('a resume whose host stops answering', () => {
  const resume = async (pull: () => Promise<unknown>) => {
    const stops: string[] = []
    const h = fakeHost({ pull, stop: async (n: string) => { stops.push(n); return 'stopped' } })
    threadRegistry.threads.set(THREAD, { threadId: THREAD, topic: 't', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0, sessionHistory: [] } as never)
    let log = ''
    process.stderr.write = ((s: string) => { log += s; return true }) as never
    jest.useFakeTimers()
    try {
      const done = tryResume({ topic: 't', threadId: THREAD, claudeSessionId: 'c-1', carryOver: { host: MINI } })
      let out: Awaited<typeof done> | undefined
      void done.then(r => { out = r })
      for (let i = 0; i < 60 && out === undefined; i++) { for (let k = 0; k < 20; k++) await Promise.resolve(); jest.advanceTimersByTime(1_000) }
      return { out, log, stops, launched: h.launches.length }
    } finally { jest.clearAllTimers(); jest.useRealTimers(); process.stderr.write = (() => true) as never }
  }

  test('it is left as it is and not replaced; a host that answers still decides', async () => {
    const silent = await resume(async () => { throw new HostUnreachableError(MINI) })
    expect(silent).toMatchObject({ launched: 1, stops: [], out: { bridge: 'unknown' } })
    expect(silent.log).toContain('cannot say whether it exited')
    expect(silent.log).not.toContain('preserving as orphan')
  })

  test('an exit file that is there ends it', async () => {
    const exited = await resume(async () => ({ ok: true, tail: [], exitFileExists: true }))
    expect(exited.out).toBeNull()
    expect(exited.stops).toHaveLength(1)
  })
})

describe('the status a host reports', () => {
  const snap = (...roots: string[]): VitalsSnapshot => ({ pressure: { load1: 0, cores: 1 }, roots: new Map(roots.map((r, i) => [r, i + 1])) }) as never

  // Regression: a slow read that began first finished last, and put a stopped session back.
  test('an older read does not replace a newer one', async () => {
    const reads = [deferred<VitalsSnapshot>(), deferred<VitalsSnapshot>()]
    let n = 0
    const spy = spyOn(vitals, 'vitalsSnapshot').mockImplementation(() => reads[n++]!.promise)
    try {
      const host = new LocalHost({ stateDir: tmpDir('hard-seq-') })
      const older = host.statusSnapshot(), newer = host.snapshot()
      reads[1]!.resolve(snap())
      await newer
      reads[0]!.resolve(snap('stopped'))
      await older
      expect([...host.cachedSnapshot()!.roots!.keys()]).toEqual([])
    } finally { spy.mockRestore() }
  })

  // Regression: a status read under way when the daemon stopped a session was pushed after the stop was answered, so the daemon saw it alive again.
  test('a status read overtaken by a stop is dropped and read again', async () => {
    const far = tmpDir('hard-far-'), token = 'HYDRA_HOST_TOKEN_HARD'
    const wsHost = new WsHost({ config: { name: MINI, tokenEnv: token }, daemonId: 'hard-d' })
    const hub = new WsHostHub({ server: { port: 0, hostname: '127.0.0.1' }, hosts: [wsHost], stateDir: tmpDir('hard-dm-'), daemonId: 'hard-d', resolveToken: () => 'tok', onBridgeOpen: () => {}, log: () => {} })
    const pushed: string[][] = []
    const again = deferred()
    const apply = wsHost.applyPushStatus.bind(wsHost)
    wsHost.applyPushStatus = s => { pushed.push((s.roots ?? []).map(r => r[0])); if (s.roots?.length === 0) again.resolve(); return apply(s) }

    const localHost = new LocalHost({ stateDir: far })
    const slow = deferred(), reading = deferred()
    let reads = 0, live = ['gone']
    localHost.snapshot = async () => snap(...live)
    localHost.statusSnapshot = async () => {
      const seen = snap(...live)
      if (++reads === 1) { reading.resolve(); await slow.promise }
      return seen
    }
    localHost.stop = async () => { live = []; return 'stopped' }
    let worker: HostConnectHandle | undefined
    try {
      worker = connectHost({ url: `ws://127.0.0.1:${hub.port}/ws`, host: MINI, stateDir: far, claudeConfigDir: far, tokenEnv: token, env: { [token]: 'tok' }, localHost, log: () => {} })
      await reading.promise
      expect(await wsHost.stop('gone')).toBe('stopped')
      slow.resolve()
      await again.promise
      expect(pushed).toEqual([[]])
      expect(wsHost.view().liveness('gone')).toBe('dead')
    } finally { worker?.stop(); hub.stop() }
  })
})

// Regression: bridge-life reads were held only to the state dir, so a link there could show any file in it; and a read-only host deleted records.
test('diagnostics stay inside their own folders, and a read-only host deletes nothing', async () => {
  const state = tmpDir('hard-diag-')
  const deadPid = 999_999
  mkdirSync(join(state, 'spawn-logs')); mkdirSync(bridgeLifeDir(state))
  const host = new LocalHost({ stateDir: state })
  const pull = (h: LocalHost, over: object) => h.pull({ kind: 'diagnostics', sessionId: 's', ...over })
  expect(await pull(host, { spawnLogPath: join(state, 'spawn-logs') })).toMatchObject({ ok: false })

  writeFileSync(join(state, 'secret.jsonl'), '{}\n')
  symlinkSync(join(state, 'secret.jsonl'), bridgeLifePath(state, 's', deadPid))
  expect(await pull(host, { pid: deadPid, unlinkDeadBridgeLife: true })).toMatchObject({ ok: false })
  expect(existsSync(join(state, 'secret.jsonl'))).toBe(true)

  const life = bridgeLifePath(state, 'dead', deadPid)
  appendBridgeLife(life, { ev: 'exit', ts: 1, code: 0 })
  const ask = { sessionId: 'dead', pid: deadPid, unlinkDeadBridgeLife: true }
  expect(await pull(new LocalHost({ stateDir: state, writable: false }), ask)).toMatchObject({ ok: true, pidAlive: false })
  expect(existsSync(life)).toBe(true)
  await pull(host, ask)
  expect(existsSync(life)).toBe(false)
})
