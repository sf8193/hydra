// End-to-end Step 5 verification over localhost WSS (`WsHostHub` + `connectHost`):
// 1. Far crash diagnostics: `checkSessionDeath` pulls exact far exit code, stderr, debug, and spawn-log tail via `WsHost.pull({ kind: 'diagnostics' })`; path escapes and symlinks are refused.
// 2. Far `bridge-life` + `pidAlive`: `pull({ kind: 'diagnostics', pid })` reports far exit events and unlinks dead records.
// 3. Far `push_status` populates `WsHost.cachedSnapshot().claudeStatus`: `web-panel` shows remote `memory` & `model`, `ClaudeEngine` reads remote usage/model/turn/discovery without local tmux, and `reply-guard` reads remote `windowActivitySec`.
// 4. `handlePeekIntercept` (`sendPeek`) and `pane-probe` default IO route captures/keys through `WsHost`.
// 5. Flap circuit breaker kills remote sessions via `hosts.of(info).stop`.
// 6. Wire validation rejects malformed `claudeStatus` frames.

import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { hostname, tmpdir } from 'os'
import { join } from 'path'
import { __test as bridgeTest, bridgeLifeIO, checkSessionDeath, serveBridgeConnection } from '../../app/bridge-server.js'
import { handlePeekIntercept } from '../../app/commands/thread.js'
import { _resetIO, _resetForTesting as resetProbe, probeAllSessions } from '../../app/pane-probe.js'
import { _pendingForTesting, _resetReplyGuardForTesting, notePendingReply, pollActivityOnce } from '../../app/reply-guard.js'
import { panelOf } from '../../app/web-panel.js'
import { connectHost, type HostConnectHandle } from '../../cli/host-connect.js'
import { ClaudeEngine, discoverClaudeSessionId } from '../../engines/claude-engine.js'
import { appendBridgeLife } from '../../infra/bridge-life-file.js'
import { gateway } from '../../infra/config.js'
import { LocalHost } from '../../infra/host/local-host.js'
import { hosts } from '../../infra/host/pool.js'
import { collectClaudeStatus, parseWindowActivities } from '../../infra/host/remote-claude-status.js'
import { SNAPSHOT_FRESH_MS, WsHost, WsHostHub } from '../../infra/host/ws-host.js'
import { transport } from '../../sessions/bridge-transport.js'
import { claudeEngine } from '../../sessions/engine-instances.js'
import { issueSessionToken } from '../../sessions/cli-caller.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { bridgeLifePath } from '../../shared/bridge-life.js'
import { nowMs } from '../../shared/clock.js'
import type { HostName } from '../../shared/host-protocol.js'
import { buildAutopsy, logCorrelation } from '../../sessions/observability.js'
import { pullDiagnostics } from '../../infra/host/diagnostics.js'
import { claudeConfigDir } from '../../shared/constants.js'
import { projectDirName } from '../../infra/usage.js'
import { mergeClaudeStatus } from '../../shared/vitals-types.js'
import { WIRE_VERSION, decodeRpcRequest, decodeRpcValue, encodeFrame, parseHostFrame, snapshotToWire } from '../../shared/host-wire.js'
import type { PanelResponse } from '../../shared/web-api.js'
import './arm-gate.js'

const MINI = 'mini-obs' as HostName
const TOKEN = 'obs-test-secret-token'
const TOKEN_ENV = 'HYDRA_HOST_TOKEN_MINI_OBS'
const DAEMON_ID = 'obs-daemon-1'

const dirs: string[] = []
const hubs: WsHostHub[] = []
const workers: HostConnectHandle[] = []
const sids: string[] = []
const tids: string[] = []

function tmpDir(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(d)
  return d
}

function deferred<T = void>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function setupPair(opts: { farHost?: LocalHost; claudeConfigDir?: string; statusDebounceMs?: number; statusTickMs?: number } = {}) {
  const daemonState = tmpDir('obs-daemon-')
  const farState = tmpDir('obs-far-')
  const farConfig = opts.claudeConfigDir ?? tmpDir('obs-cc-')
  mkdirSync(join(farState, 'spawn-logs'), { recursive: true, mode: 0o700 })
  mkdirSync(join(farConfig, 'sessions'), { recursive: true, mode: 0o700 })

  const connected = deferred()
  const workerReady = deferred()
  const wsHost = new WsHost({ config: { name: MINI, tokenEnv: TOKEN_ENV }, daemonId: DAEMON_ID })
  const hub = new WsHostHub({
    server: { port: 0, hostname: '127.0.0.1' },
    hosts: [wsHost],
    stateDir: daemonState,
    daemonId: DAEMON_ID,
    resolveToken: env => (env === TOKEN_ENV ? TOKEN : undefined),
    onBridgeOpen: (h, sock) => serveBridgeConnection(sock, h),
    onHostConnected: () => connected.resolve(),
    log: () => {},
  })
  hubs.push(hub)
  const localHost = opts.farHost ?? new LocalHost({ stateDir: farState, claudeConfigDir: () => farConfig })
  const worker = connectHost({
    url: `ws://127.0.0.1:${hub.port}/ws`,
    host: MINI,
    stateDir: farState,
    claudeConfigDir: farConfig,
    tokenEnv: TOKEN_ENV,
    env: { [TOKEN_ENV]: TOKEN, PATH: process.env.PATH },
    localHost,
    statusDebounceMs: opts.statusDebounceMs ?? 50,
    statusTickMs: opts.statusTickMs ?? 60_000,
    onStateChange: state => { if (state === 'connected') workerReady.resolve() },
    log: () => {},
  })
  workers.push(worker)
  hosts.configure([wsHost])
  return { wsHost, hub, localHost, worker, farState, farConfig, connected: Promise.all([connected.promise, workerReady.promise]) }
}

function makeSession(overrides: Partial<SessionInfo> & { sessionId: string; tmuxName: string; threadId: string }): SessionInfo {
  const info = {
    host: MINI,
    engine: 'claude' as const,
    adapter: claudeEngine,
    topic: 'remote observe test',
    createdAt: nowMs() - 60_000,
    lastActive: nowMs() - 5_000,
    sessionMetadata: { role: 'worker', tools: [], model: 'claude-sonnet-5-6', cwd: '/far/repo', platform: 'discord' as const },
    ...overrides,
  } as SessionInfo
  registry.set(info.sessionId, info)
  registry.threadToSession.set(info.threadId, info.sessionId)
  sids.push(info.sessionId)
  threadRegistry.set(info.threadId, {
    threadId: info.threadId,
    topic: info.topic,
    createdAt: info.createdAt,
    respawnCount: 0,
    sessionHistory: [{ sessionId: info.sessionId, tmuxName: info.tmuxName, startedAt: info.createdAt, engine: 'claude', model: info.sessionMetadata?.model }],
  } as never)
  tids.push(info.threadId)
  return info
}

function captureStderr(): { text: () => string; restore: () => void } {
  let buf = ''
  const orig = process.stderr.write
  process.stderr.write = ((chunk: string | Uint8Array) => { buf += String(chunk); return true }) as typeof process.stderr.write
  return { text: () => buf, restore: () => { process.stderr.write = orig } }
}

afterEach(() => {
  while (workers.length) workers.pop()!.stop()
  while (hubs.length) hubs.pop()!.stop()
  while (sids.length) { const id = sids.pop()!; const s = registry.get(id); if (s) registry.threadToSession.delete(s.threadId); transport.delete(id); registry.delete(id) }
  while (tids.length) threadRegistry.delete(tids.pop()!)
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  hosts.configure([])
  _resetIO()
  resetProbe()
  _resetReplyGuardForTesting()
})

afterAll(() => {
  hosts.configure([])
})

describe('Step 5 remote observation, status & death diagnostics', () => {
  // Regression: checkSessionDeath must pull far exit code, stderr, debug, and pane tail over WSS instead of reading local disk.
  test('checkSessionDeath pulls far crash diagnostics and refuses path escapes & symlinks', async () => {
    const { wsHost, farState, connected } = setupPair()
    await connected

    const logs = join(farState, 'spawn-logs')
    const spawnLogPath = join(logs, 'remote-crash-s1.log')
    const exitFilePath = join(logs, 'exit-remote-crash-s1.log')
    const stderrLogPath = join(logs, 'stderr-remote-crash-s1.log')
    const debugLogPath = join(logs, 'debug-remote-crash-s1.log')
    writeFileSync(spawnLogPath, 'line-a\nline-b\nboom-remote\n')
    writeFileSync(exitFilePath, 'exit_code=137\nsignal=9\nwall_clock=12s\n')
    writeFileSync(stderrLogPath, 'fatal: out of memory\n')
    writeFileSync(debugLogPath, 'debug: closing transport\n')

    // Path traversal & symlink escape outside <farState>/spawn-logs/ must be refused.
    expect(await wsHost.pull({ kind: 'diagnostics', sessionId: 's1', spawnLogPath: '/etc/passwd' }))
      .toMatchObject({ ok: false })
    const secret = join(farState, 'secret.txt')
    writeFileSync(secret, 'do-not-leak')
    const link = join(logs, 'escape.log')
    symlinkSync(secret, link)
    expect(await wsHost.pull({ kind: 'diagnostics', sessionId: 's1', spawnLogPath: link }))
      .toMatchObject({ ok: false })

    // Report dead via push_status (no remote-crash in roots).
    expect(wsHost.applyPushStatus({ hostname: hostname(), stateDir: farState, pressure: { load1: 0, cores: 2 }, roots: [] })).toBe(true)

    const info = makeSession({ sessionId: 'obs-crash-1', tmuxName: 'remote-crash', threadId: 'obs-t-crash', spawnLogPath, exitFilePath, stderrLogPath, debugLogPath })
    const cap = captureStderr()
    try {
      await checkSessionDeath(info.sessionId)
    } finally {
      cap.restore()
    }
    const out = cap.text()
    expect(out).toContain('AUTOPSY remote-crash')
    expect(out).toContain('exit_code=137, signal=9, wall=12s')
    expect(out).toContain('fatal: out of memory')
    expect(out).toContain('debug: closing transport')
    expect(out).toContain('boom-remote')
    expect(info.deadAt).toBeDefined()
  })

  // Regression: bridge exit diagnostics are read-only by default (idempotent) and only unlink when unlinkDeadBridgeLife is true.
  // Also verifies 0-byte exit files report exitFileExists: true and reportBridgeExit removes the dead record over WSS.
  test('pull diagnostics is read-only by default, unlinks only when opted in, and reports 0-byte exitFileExists', async () => {
    const { wsHost, farState, connected } = setupPair()
    await connected

    const logs = join(farState, 'spawn-logs')
    const emptyExit = join(logs, 'exit-empty.log')
    writeFileSync(emptyExit, '')
    const emptyRes = await wsHost.pull({ kind: 'diagnostics', sessionId: 'obs-empty', exitFilePath: emptyExit })
    if (!emptyRes.ok) throw new Error(emptyRes.reason)
    expect(emptyRes.exitFileExists).toBe(true)
    expect(emptyRes.exitFileLines).toBeUndefined()

    const deadPid = 999999
    const lifePath = bridgeLifePath(farState, 'obs-life-1', deadPid)
    appendBridgeLife(lifePath, { ev: 'start', ts: 1000, pid: deadPid, ppid: 1, sessionId: 'obs-life-1' })
    appendBridgeLife(lifePath, { ev: 'exit', ts: 5000, code: 42 })

    // Default read-only pull is idempotent: calling twice preserves the record.
    const r1 = await wsHost.pull({ kind: 'diagnostics', sessionId: 'obs-life-1', pid: deadPid })
    const r2 = await wsHost.pull({ kind: 'diagnostics', sessionId: 'obs-life-1', pid: deadPid })
    if (!r1.ok || !r2.ok) throw new Error('pull failed')
    expect(r1.pidAlive).toBe(false)
    expect(r1.bridgeLife?.map(e => e.ev)).toEqual(['start', 'exit'])
    expect(r2.bridgeLife?.map(e => e.ev)).toEqual(['start', 'exit'])
    expect(existsSync(lifePath)).toBe(true)

    // Un-realpathed symlinked stateDir with legitimately missing files must succeed (macOS /var -> /private/var);
    // dangling symlink pointing outside must still be refused (fail closed).
    const realRoot = tmpDir('obs-sym-real-')
    mkdirSync(join(realRoot, 'spawn-logs'), { recursive: true })
    const symRoot = join(tmpDir('obs-sym-wrap-'), 'link-state')
    symlinkSync(realRoot, symRoot)
    const missingExit = join(symRoot, 'spawn-logs', 'exit-missing.log')
    const missingRes = pullDiagnostics({ kind: 'diagnostics', sessionId: 'sym-1', exitFilePath: missingExit }, symRoot, undefined, true)
    expect(missingRes).toMatchObject({ ok: true, exitFileExists: false })
    const dangling = join(realRoot, 'spawn-logs', 'dangling.log')
    symlinkSync('/etc/definitely-missing-hydra-target', dangling)
    expect(pullDiagnostics({ kind: 'diagnostics', sessionId: 'sym-1', spawnLogPath: dangling }, symRoot, undefined, true)).toMatchObject({ ok: false })
    expect(pullDiagnostics({ kind: 'diagnostics', sessionId: 'sym-1', spawnLogPath: join(symRoot, 'spawn-logs', '..', 'secret.txt') }, symRoot, undefined, true)).toMatchObject({ ok: false })

    // Remote buildAutopsy and logCorrelation must never read a colliding local transcript file.
    const collideId = `obs-collide-${nowMs()}`
    const localProj = join(claudeConfigDir(), 'projects', projectDirName('/local/collide'))
    mkdirSync(localProj, { recursive: true })
    const localTranscript = join(localProj, `${collideId}.jsonl`)
    writeFileSync(localTranscript, JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'LOCAL_SECRET' }] } }) + '\n')
    try {
      const remoteInfo = makeSession({ sessionId: 'obs-col-1', tmuxName: 'obs-col', threadId: 'obs-t-col', claudeSessionId: collideId })
      const autopsy = buildAutopsy(remoteInfo, 'crashed', [], nowMs(), undefined)
      expect(autopsy).toContain('transcript: not found')
      expect(autopsy).not.toContain('LOCAL_SECRET')
      const colCap = captureStderr()
      try { logCorrelation(remoteInfo) } finally { colCap.restore() }
      expect(colCap.text()).toContain('transcript=pending')
      expect(colCap.text()).not.toContain(localTranscript)
    } finally {
      rmSync(localTranscript, { force: true })
    }

    // Explicit opt-in unlinks the dead record (used by reportBridgeExit).
    const r3 = await wsHost.pull({ kind: 'diagnostics', sessionId: 'obs-life-1', pid: deadPid, unlinkDeadBridgeLife: true })
    if (!r3.ok) throw new Error(r3.reason)
    expect(existsSync(lifePath)).toBe(false)

    // Live pid with unlinkDeadBridgeLife: true keeps the record intact.
    const liveLifePath = bridgeLifePath(farState, 'obs-life-live', process.pid)
    appendBridgeLife(liveLifePath, { ev: 'start', ts: 1000, pid: process.pid, ppid: 1, sessionId: 'obs-life-live' })
    const rLive = await wsHost.pull({ kind: 'diagnostics', sessionId: 'obs-life-live', pid: process.pid, unlinkDeadBridgeLife: true })
    if (!rLive.ok) throw new Error(rLive.reason)
    expect(rLive.pidAlive).toBe(true)
    expect(existsSync(liveLifePath)).toBe(true)

    // Direct reportBridgeExit over WSS logs far exit cause and removes the dead record.
    const lifePath2 = bridgeLifePath(farState, 'obs-life-2', deadPid)
    appendBridgeLife(lifePath2, { ev: 'start', ts: 1000, pid: deadPid, ppid: 1, sessionId: 'obs-life-2' })
    appendBridgeLife(lifePath2, { ev: 'exit', ts: 5000, code: 7 })
    const { token, hash } = issueSessionToken()
    makeSession({ sessionId: 'obs-life-2', tmuxName: 'obs-life-2', threadId: 'obs-t-life2', sessionTokenHash: hash })
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const fakeSock = {
      destroyed: false,
      writableEnded: false,
      write: () => true,
      end: () => {},
      destroy: () => {},
      on: (ev: string, fn: (...args: unknown[]) => void) => { listeners.set(ev, [...(listeners.get(ev) ?? []), fn]) },
    }
    const savedDelay = bridgeLifeIO.readDelayMs
    bridgeLifeIO.readDelayMs = 10
    const cap = captureStderr()
    try {
      serveBridgeConnection(fakeSock as never, MINI)
      for (const fn of listeners.get('data') ?? []) {
        fn(JSON.stringify({ type: 'register', sessionId: 'obs-life-2', sessionToken: token, pid: deadPid }) + '\n')
      }
      for (const fn of listeners.get('end') ?? []) fn()
      for (let i = 0; i < 40 && !cap.text().includes('bridge exit check for session obs-life-2'); i++) {
        await Bun.sleep(10)
      }
    } finally {
      bridgeLifeIO.readDelayMs = savedDelay
      cap.restore()
    }
    expect(cap.text()).toContain('exit 7')
    expect(existsSync(lifePath2)).toBe(false)
  })

  // Regression: checkSessionDeath must re-check transport.has / deadAt after awaiting pull so a concurrent reconnect does not mark dead.
  test('checkSessionDeath aborts if bridge reconnects during in-flight diagnostics pull', async () => {
    const { wsHost, farState, connected } = setupPair()
    await connected

    const logs = join(farState, 'spawn-logs')
    const spawnLogPath = join(logs, 'race.log')
    writeFileSync(spawnLogPath, 'x\n')
    expect(wsHost.applyPushStatus({ hostname: hostname(), stateDir: farState, pressure: { load1: 0, cores: 2 }, roots: [] })).toBe(true)
    const info = makeSession({ sessionId: 'obs-race-1', tmuxName: 'obs-race', threadId: 'obs-t-race', spawnLogPath })

    const origPull = wsHost.pull.bind(wsHost)
    wsHost.pull = (async (req: Parameters<typeof wsHost.pull>[0]) => {
      // Simulate bridge reconnecting while diagnostics RPC is in flight.
      transport.set(info.sessionId, { sessionId: info.sessionId, socket: { destroyed: false, writableEnded: false, write: () => true, end: () => {}, destroy: () => {}, on: () => {} } as never, buf: '', sourceHost: MINI })
      return origPull(req)
    }) as typeof wsHost.pull

    const cap = captureStderr()
    try {
      await checkSessionDeath(info.sessionId)
    } finally {
      wsHost.pull = origPull
      cap.restore()
    }
    expect(info.deadAt).toBeUndefined()
    expect(cap.text()).not.toContain('AUTOPSY obs-race')
  })

  // Regression: web-panel, ClaudeEngine, and reply-guard must read remote claudeStatus from cachedSnapshot without touching local tmux/disk.
  test('push_status feeds web-panel memory/model, ClaudeEngine observers, and reply-guard', async () => {
    const { wsHost, farState, farConfig, connected } = setupPair({ statusDebounceMs: 40 })
    await connected

    const nowSec = Math.floor(nowMs() / 1000)
    const remoteClaudeId = 'remote-claude-uuid-123'
    const pushed = wsHost.applyPushStatus({
      hostname: hostname(),
      stateDir: farState,
      pressure: { load1: 0.2, cores: 4 },
      roots: [['obs-live', 4242]],
      claudeStatus: {
        'obs-live': {
          claudeSessionId: remoteClaudeId,
          status: { sessionId: remoteClaudeId, status: 'waiting', statusUpdatedAt: nowMs() - 2000, waitingFor: 'permission' },
          windowActivitySec: nowSec - 10,
          contextPct: 63,
          runningModel: 'claude-opus-4-6',
        },
      },
    })
    expect(pushed).toBe(true)

    const info = makeSession({ sessionId: 'obs-live-1', tmuxName: 'obs-live', threadId: 'obs-t-live', claudeSessionId: undefined })
    const engine = new ClaudeEngine(transport)

    // ClaudeEngine observers read cached remote snapshot.
    expect(discoverClaudeSessionId('obs-live', MINI)).toBe(remoteClaudeId)
    expect(engine.conversationNow(info)).toBe(remoteClaudeId)
    expect(engine.usage(info)?.percent).toBe(63)
    expect(engine.runningModel({ sessionId: info.sessionId, tmuxName: info.tmuxName, host: MINI, live: true, model: 'claude-sonnet-5-6' })).toBe('claude-opus-4-6')
    expect(engine.turnEndedAt(info)).toBeDefined()
    const turn = engine.turn(info, 0)
    expect(turn.activityAt).toBe(nowSec - 10)
    expect(turn.live).toBe('blocked')
    expect(engine.loginFallback(info)).toBeNull()

    // web-panel shows remote memory & model (alias from runningModel).
    const panel = panelOf('obs-t-live') as PanelResponse
    expect(panel.memory).toBe(63)
    expect(panel.model).toBe('opus-4-6')

    // reply-guard polls remote windowActivitySec even for adapter-less records.
    wsHost.applyPushStatus({
      hostname: hostname(),
      stateDir: farState,
      pressure: { load1: 0.2, cores: 4 },
      roots: [['obs-live', 4242], ['obs-na', 4243]],
      claudeStatus: {
        'obs-live': {
          claudeSessionId: remoteClaudeId,
          status: { sessionId: remoteClaudeId, status: 'waiting', statusUpdatedAt: nowMs() - 2000, waitingFor: 'permission' },
          windowActivitySec: nowSec - 10,
          contextPct: 63,
          runningModel: 'claude-opus-4-6',
        },
        'obs-na': { windowActivitySec: nowSec - 10 },
      },
    })
    const noAdapterInfo = makeSession({ sessionId: 'obs-noadapt', tmuxName: 'obs-na', threadId: 'obs-t-na', adapter: undefined as never })
    transport.set(noAdapterInfo.sessionId, { sessionId: noAdapterInfo.sessionId, socket: { destroyed: false, writableEnded: false, write: () => true, end: () => {}, destroy: () => {}, on: () => {} } as never, buf: '', sourceHost: MINI })
    notePendingReply(noAdapterInfo.sessionId, { chat_id: 'obs-t-na', message_id: 'm1', user: 'sam', ts: new Date(nowMs() - 15_000).toISOString() }, nowMs() - 15_000)
    let localWindowCalls = 0
    pollActivityOnce(nowSec, {
      windowActivity: () => { localWindowCalls++; return 0 },
      findByName: name => (name === 'obs-na' ? noAdapterInfo : undefined),
    })
    expect(localWindowCalls).toBe(0)
    expect(_pendingForTesting().get(`${noAdapterInfo.sessionId}:obs-t-na`)?.activitySeenAfterDelivery).toBe(true)

    // File-watch push_status triggers when a status JSON changes in far <claudeConfigDir>/sessions.
    const gotInitial = deferred()
    const gotWatchPush = deferred()
    let armedWatch = false
    const origApply = wsHost.applyPushStatus.bind(wsHost)
    wsHost.applyPushStatus = snap => {
      const ok = origApply(snap)
      if (ok) {
        if (!armedWatch) gotInitial.resolve()
        else gotWatchPush.resolve()
      }
      return ok
    }
    let watchTimer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        gotInitial.promise,
        new Promise((_, rej) => { watchTimer = setTimeout(() => rej(new Error('initial push timed out')), 3000).unref() }),
      ])
      if (watchTimer !== undefined) clearTimeout(watchTimer)
      armedWatch = true
      const statusFile = join(farConfig, 'sessions', '99999.json')
      writeFileSync(statusFile, JSON.stringify({ pid: process.pid, tmux: 'obs-watch:@0.%0', sessionId: 's-watch', status: 'idle' }))
      await Promise.race([
        gotWatchPush.promise,
        new Promise((_, rej) => { watchTimer = setTimeout(() => rej(new Error('watch push timed out')), 3000).unref() }),
      ])
    } finally {
      if (watchTimer !== undefined) clearTimeout(watchTimer)
    }

    // push_activity must NOT bump snapshot freshness (cached.at).
    let fakeNow = 1_000_000
    const clockHost = new WsHost({ config: { name: MINI, tokenEnv: TOKEN_ENV }, daemonId: DAEMON_ID, now: () => fakeNow })
    const fakeWs = { send: () => 1, close: () => {} } as never
    clockHost.attachSocket(fakeWs, { hostname: 'h', stateDir: '/s' }, { hostname: 'h', stateDir: '/s', pressure: { load1: 0, cores: 1 }, roots: [['a', 1]], claudeStatus: { a: { windowActivitySec: 10 } } })
    fakeNow += SNAPSHOT_FRESH_MS - 1_000
    expect(clockHost.applyPushActivity(1, { a: 20 })).toBe(true)
    expect(clockHost.cachedSnapshot()?.claudeStatus?.a?.windowActivitySec).toBe(20)
    fakeNow += 2_000
    expect(clockHost.cachedSnapshot()).toBeUndefined()

    // Remote ClaudeEngine.usage() detects /model switch against launch model and ignores rescaled bar footers.
    expect(wsHost.applyPushStatus({
      hostname: hostname(),
      stateDir: farState,
      pressure: { load1: 0.2, cores: 4 },
      roots: [['obs-live', 4242]],
      claudeStatus: {
        'obs-live': {
          claudeSessionId: remoteClaudeId,
          status: { sessionId: remoteClaudeId, status: 'idle' },
          contextTokens: 100_000,
          runningModel: 'claude-opus-4-6',
          contextFooter: { percent: 95, shape: 'bar' },
        },
      },
    })).toBe(true)
    // bar footer must NOT override transcript when switched; ctx footer DOES override.
    expect(engine.usage(info)?.percent).toBe(50)
    expect(wsHost.applyPushStatus({
      hostname: hostname(),
      stateDir: farState,
      pressure: { load1: 0.2, cores: 4 },
      roots: [['obs-live', 4242]],
      claudeStatus: {
        'obs-live': {
          claudeSessionId: remoteClaudeId,
          status: { sessionId: remoteClaudeId, status: 'idle' },
          contextTokens: 100_000,
          runningModel: 'claude-opus-4-6',
          contextFooter: { percent: 18, shape: 'ctx' },
        },
      },
    })).toBe(true)
    expect(engine.usage(info)?.percent).toBe(18)

    // Fast vitals-only snapshot preserves live claudeStatus for living sessions and drops dead ones.
    wsHost.applyPushStatus({
      hostname: hostname(),
      stateDir: farState,
      pressure: { load1: 0.2, cores: 4 },
      roots: [['obs-live', 4242]],
      claudeStatus: {
        'obs-live': { claudeSessionId: remoteClaudeId, status: { sessionId: remoteClaudeId, status: 'idle' }, windowActivitySec: nowSec },
        'obs-dead': { claudeSessionId: 'dead-id', status: { sessionId: 'dead-id', status: 'idle' }, windowActivitySec: nowSec },
      },
    })
    wsHost.applyPushStatus({
      hostname: hostname(),
      stateDir: farState,
      pressure: { load1: 0.2, cores: 4 },
      roots: [['obs-live', 4242]],
    })
    expect(wsHost.cachedSnapshot()?.claudeStatus?.['obs-live']?.claudeSessionId).toBe(remoteClaudeId)
    expect(wsHost.cachedSnapshot()?.claudeStatus?.['obs-dead']).toBeUndefined()

    // Failed tmux list-panes (roots undefined, claudeStatus undefined) preserves cached claudeStatus while liveness reads 'unreachable'.
    wsHost.applyPushStatus({
      hostname: hostname(),
      stateDir: farState,
      pressure: { load1: 0.2, cores: 4 },
    })
    expect(wsHost.cachedSnapshot()?.claudeStatus?.['obs-live']?.claudeSessionId).toBe(remoteClaudeId)
    expect(wsHost.view().liveness('obs-live')).toBe('unreachable')
    // snapshotToWire must omit claudeStatus when roots is undefined (never leak carried-over prev onto the wire).
    const wireNoRoots = snapshotToWire(
      { root: () => undefined, pane: () => ({}), roots: undefined, pressure: { load1: 0, cores: 1 }, claudeStatus: { a: { claudeSessionId: 'stale' } } },
      { hostname: 'h', stateDir: '/s' },
    )
    expect(wireNoRoots.claudeStatus).toBeUndefined()
    expect(mergeClaudeStatus(undefined, undefined, { a: { claudeSessionId: 'c1' } })).toEqual({ a: { claudeSessionId: 'c1' } })
    expect(mergeClaudeStatus(new Map(), {}, { a: { claudeSessionId: 'c1' } })).toEqual({})

    // Explicit empty claudeStatus: {} replaces prior entries outright (distinguished from omitted undefined).
    wsHost.applyPushStatus({
      hostname: hostname(),
      stateDir: farState,
      pressure: { load1: 0.2, cores: 4 },
      roots: [['obs-live', 4242]],
      claudeStatus: {},
    })
    expect(wsHost.cachedSnapshot()?.claudeStatus?.['obs-live']).toBeUndefined()

    // push_activity updates windowActivitySec for living roots only, rejects stale seq, and never bumps snapshot freshness.
    expect(wsHost.applyPushActivity(5, { 'obs-live': nowSec - 1, 'obs-gone': nowSec })).toBe(true)
    expect(wsHost.cachedSnapshot()?.claudeStatus?.['obs-live']?.windowActivitySec).toBe(nowSec - 1)
    expect(wsHost.cachedSnapshot()?.claudeStatus?.['obs-gone']).toBeUndefined()
    expect(wsHost.applyPushActivity(4, { 'obs-live': nowSec + 99 })).toBe(false)
    expect(wsHost.cachedSnapshot()?.claudeStatus?.['obs-live']?.windowActivitySec).toBe(nowSec - 1)
    expect(parseHostFrame(encodeFrame({ v: WIRE_VERSION, type: 'push_activity', seq: 1, activities: { a: -1 } })).ok).toBe(false)
    expect(parseHostFrame(encodeFrame({ v: WIRE_VERSION, type: 'push_activity', seq: -1, activities: {} })).ok).toBe(false)

    // Disconnect clears cachedSnapshot immediately.
    workers.pop()!.stop()
    await new Promise(r => setTimeout(r, 30))
    expect(wsHost.cachedSnapshot()).toBeUndefined()
  })

  // Regression: sendPeek and pane-probe default IO must capture/interact with remote panes through WsHost, not hosts.local.
  test('sendPeek and pane-probe route through WsHost', async () => {
    const { wsHost, farState, connected } = setupPair()
    await connected

    const screens: string[] = []
    const origScreen = wsHost.screen.bind(wsHost)
    const origLocalScreen = hosts.local.screen.bind(hosts.local)
    let localScreenCalls = 0
    hosts.local.screen = async (t, o) => { localScreenCalls++; return origLocalScreen(t, o) }
    wsHost.screen = async (target, opts) => {
      screens.push(target.tmuxName)
      return `remote pane text for ${target.tmuxName} (${opts?.lines ?? 0})`
    }

    const origSend = gateway.send.bind(gateway)
    const origReact = gateway.react.bind(gateway)
    const sentTexts: string[] = []
    gateway.send = async (_ch, text) => { sentTexts.push(text); return { id: 'sent-1' } as never }
    gateway.react = async () => {}

    const nowSec = Math.floor(nowMs() / 1000)
    wsHost.applyPushStatus({
      hostname: hostname(),
      stateDir: farState,
      pressure: { load1: 0, cores: 2 },
      roots: [['obs-peek', 777]],
      claudeStatus: {
        'obs-peek': {
          claudeSessionId: 'peek-cid',
          status: { sessionId: 'peek-cid', status: 'idle' },
          windowActivitySec: nowSec - 120,
        },
      },
    })
    makeSession({ sessionId: 'obs-peek-1', tmuxName: 'obs-peek', threadId: 'obs-t-peek' })

    try {
      await handlePeekIntercept({ id: 'm1', channelId: 'obs-t-peek', effectiveThreadId: 'obs-t-peek', isThread: true, content: 'peek', authorUsername: 'sam' } as never, 'obs-peek')
      expect(screens).toContain('obs-peek')
      expect(sentTexts.some(t => t.includes('remote pane text for obs-peek'))).toBe(true)

      screens.length = 0
      await probeAllSessions(nowMs())
      expect(screens).toContain('obs-peek')
      expect(localScreenCalls).toBe(0)
    } finally {
      wsHost.screen = origScreen
      hosts.local.screen = origLocalScreen
      gateway.send = origSend
      gateway.react = origReact
    }
  })

  // Regression: bridge flap circuit breaker must stop remote sessions via hosts.of(info).stop (not local tmux kill).
  test('flap circuit breaker stops remote session via WsHost.stop', async () => {
    const { wsHost, connected } = setupPair()
    await connected

    const stopped: string[] = []
    const origStop = wsHost.stop.bind(wsHost)
    wsHost.stop = async name => { stopped.push(name); return 'stopped' }
    const origLocalStop = hosts.local.stop.bind(hosts.local)
    let localStopCalls = 0
    hosts.local.stop = async name => { localStopCalls++; return origLocalStop(name) }

    const { token, hash } = issueSessionToken()
    const info = makeSession({ sessionId: 'obs-flap-1', tmuxName: 'obs-flap', threadId: 'obs-t-flap', sessionTokenHash: hash })
    const makeConn = () => ({ sessionId: '', buf: '', sourceHost: MINI, socket: { destroyed: false, writableEnded: false, write: () => true, end: () => {}, destroy: () => {}, on: () => {} } as never })
    try {
      for (let i = 0; i < 10; i++) {
        transport.delete(info.sessionId)
        bridgeTest!.handleBridgeMessage(makeConn(), JSON.stringify({ type: 'register', sessionId: info.sessionId, sessionToken: token }))
      }
      expect(stopped).toEqual(['obs-flap'])
      expect(localStopCalls).toBe(0)
      expect(info.deadAt).toBeDefined()
    } finally {
      wsHost.stop = origStop
      hosts.local.stop = origLocalStop
    }
  })

  // Regression: wire validation must reject malformed claudeStatus/pid/bridgeLife/diagnostics payloads; collectClaudeStatus keeps raw tokens/footer.
  test('wire rejects invalid claudeStatus, non-positive pid, bad bridgeLife, and open diagnostics fields', async () => {
    expect(parseHostFrame(encodeFrame({
      v: WIRE_VERSION,
      type: 'push_status',
      snapshot: { hostname: 'h', stateDir: '/s', pressure: { load1: 0, cores: 1 }, claudeStatus: { bad: { contextPct: '50%' } as never } },
    })).ok).toBe(false)
    expect(parseHostFrame(encodeFrame({
      v: WIRE_VERSION,
      type: 'push_status',
      snapshot: { hostname: 'h', stateDir: '/s', pressure: { load1: 0, cores: 1 }, claudeStatus: { bad: { contextFooter: { percent: 10, shape: 'bogus' } } as never } },
    })).ok).toBe(false)
    expect(decodeRpcRequest('pull', { kind: 'diagnostics', sessionId: 's1', pid: 0 }).ok).toBe(false)
    expect(decodeRpcRequest('pull', { kind: 'diagnostics', sessionId: 's1', pid: -5 }).ok).toBe(false)
    expect(decodeRpcValue('pull', { ok: true, tail: [], bridgeLife: [{ ev: 'exit' }] }, 'diagnostics').ok).toBe(false)
    expect(decodeRpcValue('pull', { ok: true, tail: [], files: [{ name: 'x', data: 'AA==' }] }, 'diagnostics').ok).toBe(false)

    expect(parseWindowActivities('1 1700000100 alpha\n0 1700000200 alpha\n1 1700000300 beta name\n')).toEqual(
      new Map([['alpha', 1700000100], ['beta name', 1700000300]]),
    )

    const cc = tmpDir('obs-footer-')
    mkdirSync(join(cc, 'sessions'), { recursive: true })
    writeFileSync(join(cc, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, tmux: 'foot:@0.%0', sessionId: 'cid-foot', status: 'idle' }))
    const cs = await collectClaudeStatus(new Map([['foot', process.pid]]), cc, async () => 'output\n────────────\nctx: 42%\n')
    expect(cs?.foot?.claudeSessionId).toBe('cid-foot')
    expect(cs?.foot?.contextPct).toBe(42)
    expect(cs?.foot?.contextFooter).toEqual({ percent: 42, shape: 'ctx' })

    // Failed roots (undefined) returns undefined (not {}) so cache is preserved; empty roots returns {}.
    expect(await collectClaudeStatus(undefined, cc)).toBeUndefined()
    expect(await collectClaudeStatus(new Map(), cc)).toEqual({})
  })
})
