// End-to-end localhost WSS integration test proving:
// 1. Upgrade bearer auth reject (401) for unknown host, missing/wrong token, and empty configured token.
// 2. Identity pinning mismatch (4003) and fail-closed corrupt host-identities.json.
// 3. Full RPC round-trip (snapshot, start, interact, screen, worktree, put, pull, task, stop) over WSS (<20ms median).
// 4. Multiplexed bridge.ts-style Unix socket passing through serveBridgeConnection → remoteRegisterGate + remoteCliGate.
// 5. Supersede (4009) + delayed old-socket close guard (activeWs !== ws) + far-side bridge socket teardown.
// 6. connectHost deletes host token from env before LocalHost runs and refuses missing/empty token.

import { afterAll, afterEach, describe, expect, jest, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { connect } from 'net'
import { hostname, tmpdir } from 'os'
import { join } from 'path'
import { serveBridgeConnection } from '../../app/bridge-server.js'
import { connectHost, LocalBridgeMux, parseConnectArgs, type HostConnectHandle, type HostConnectOptions } from '../../cli/host-connect.js'
import { INBOX_LIMITS } from '../../config/write-confinement.js'
import { WATCH_ERRORS } from '../../infra/detect-pr.js'
import { HostProtocolError, HostUnreachableError } from '../../infra/host/errors.js'
import { LocalHost } from '../../infra/host/local-host.js'
import { WsHost, WsHostHub } from '../../infra/host/ws-host.js'
import { TIMEOUT_MS } from '../../infra/host/ws-rpc-timeouts.js'
import { issueSessionToken } from '../../sessions/cli-caller.js'
import { transport } from '../../sessions/bridge-transport.js'
import { engines } from '../../sessions/engine-instances.js'
import { registry, type SessionInfo } from '../../sessions/registry.js'
import type { HostName } from '../../shared/host-protocol.js'
import { WIRE_VERSION, WS_CLOSE_CODE, encodeFrame, encodeRpcFrames, encodeRpcValue } from '../../shared/host-wire.js'
import { _resetScrubbedForTesting, scrubbedSpawnVars } from '../../shared/spawn-env.js'
import './arm-gate.js'

const origStderrWrite = process.stderr.write
process.stderr.write = (() => true) as any
afterAll(() => { process.stderr.write = origStderrWrite })

const MINI = 'mini2' as HostName
const TOKEN = 'super-secret-host-token-123'
const TOKEN_ENV = 'HYDRA_HOST_TOKEN_MINI2'
const DAEMON_ID = 'test-daemon-1'

const dirs: string[] = []
const hubs: WsHostHub[] = []
const workers: HostConnectHandle[] = []
const sessionIds: string[] = []

function tmpDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

function makeHub(opts: {
  stateDir: string
  token?: string | undefined
  expectedHostname?: string
  expectedStateDir?: string
  onHostConnected?: (h: HostName) => void
  onHostDisconnected?: (h: HostName) => void
}) {
  const host = new WsHost({
    config: {
      name: MINI,
      tokenEnv: TOKEN_ENV,
      ...(opts.expectedHostname !== undefined && { expectedHostname: opts.expectedHostname }),
      ...(opts.expectedStateDir !== undefined && { expectedStateDir: opts.expectedStateDir }),
    },
    daemonId: DAEMON_ID,
  })
  const hub = new WsHostHub({
    server: { port: 0, hostname: '127.0.0.1' },
    hosts: [host],
    stateDir: opts.stateDir,
    daemonId: DAEMON_ID,
    resolveToken: env => (env === TOKEN_ENV ? opts.token : undefined),
    onBridgeOpen: (h, sock) => serveBridgeConnection(sock, h),
    onHostConnected: opts.onHostConnected,
    onHostDisconnected: opts.onHostDisconnected,
    log: () => {},
  })
  hubs.push(hub)
  return { hub, host, url: `ws://127.0.0.1:${hub.port}/ws` }
}

function deferred<T = void>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function seedSession(host: HostName | undefined, id: string) {
  const { token, hash } = issueSessionToken()
  const info = {
    sessionId: id, tmuxName: `${id}-tmux`, threadId: `${id}-thread`, topic: '', engine: 'claude',
    adapter: engines.claude, sessionType: 'thread_owner', createdAt: Date.now(), lastActive: Date.now(),
    listening: false, sessionTokenHash: hash, bridgeToken: true, ...(host ? { host } : {}),
  } as unknown as SessionInfo
  registry.set(id, info)
  sessionIds.push(id)
  return { info, token }
}

function talkUnix(sockPath: string, payload: unknown, match: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = connect(sockPath)
    let buf = ''
    let done = false
    const finish = (err?: unknown) => {
      if (done) return
      done = true
      s.destroy()
      if (err) reject(err)
      else resolve(buf)
    }
    s.on('connect', () => s.write(JSON.stringify(payload) + '\n'))
    s.on('data', d => { buf += d.toString(); if (buf.includes(match)) finish() })
    s.on('end', () => finish())
    s.on('error', err => finish(err))
  })
}

afterEach(() => {
  for (const w of workers.splice(0)) w.stop()
  for (const h of hubs.splice(0)) h.stop()
  for (const id of sessionIds.splice(0)) { registry.delete(id); transport.bridges.delete(id) }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('WsHostHub auth & identity pinning', () => {
  // Regression: upgrade must reject unknown host, missing/wrong bearer token, and empty configured token with HTTP 401.
  test('rejects unauthorized upgrades with 401 before upgrading', async () => {
    const { url } = makeHub({ stateDir: tmpDir('ws-auth-'), token: TOKEN })
    const httpUrl = url.replace('ws://', 'http://')
    const cases = [
      await fetch(httpUrl),
      await fetch(httpUrl, { headers: { 'X-Hydra-Host': 'unknown', Authorization: `Bearer ${TOKEN}` } }),
      await fetch(httpUrl, { headers: { 'X-Hydra-Host': MINI, Authorization: 'Bearer wrong-token' } }),
      await fetch(httpUrl.replace('/ws', '/other'), { headers: { 'X-Hydra-Host': MINI, Authorization: `Bearer ${TOKEN}` } }),
    ]
    expect(cases.map(r => r.status)).toEqual([401, 401, 401, 404])

    const empty = makeHub({ stateDir: tmpDir('ws-empty-'), token: undefined })
    const res = await fetch(`http://127.0.0.1:${empty.hub.port}/ws`, {
      headers: { 'X-Hydra-Host': MINI, Authorization: `Bearer ${TOKEN}` },
    })
    expect(res.status).toBe(401)
  })

  // Regression: mismatching pinned identity or corrupt host-identities.json must close with 4003 and never overwrite.
  test('closes with 4003 on identity mismatch and corrupt host-identities.json', async () => {
    const stateDir = tmpDir('ws-pin-')
    const { url, host } = makeHub({ stateDir, token: TOKEN })
    const dialHello = (identity: { hostname: string; stateDir: string }) => new Promise<number>(resolve => {
      const ws = new WebSocket(url, { headers: { 'X-Hydra-Host': MINI, Authorization: `Bearer ${TOKEN}` } } as unknown as string[])
      ws.addEventListener('open', () => {
        ws.send(encodeFrame({
          v: WIRE_VERSION, type: 'hello', identity,
          snapshot: { ...identity, pressure: { load1: 0, cores: 1 }, roots: [] },
        }))
      })
      ws.addEventListener('close', ev => resolve(ev.code))
    })

    // First valid hello pins identity (0600 file).
    const connected = deferred()
    const ws1 = new WebSocket(url, { headers: { 'X-Hydra-Host': MINI, Authorization: `Bearer ${TOKEN}` } } as unknown as string[])
    ws1.addEventListener('open', () => {
      ws1.send(encodeFrame({
        v: WIRE_VERSION, type: 'hello',
        identity: { hostname: 'box-a', stateDir: '/far-a' },
        snapshot: { hostname: 'box-a', stateDir: '/far-a', pressure: { load1: 0, cores: 1 }, roots: [] },
      }))
    })
    ws1.addEventListener('message', () => connected.resolve())
    await connected.promise
    const idFile = join(stateDir, 'host-identities.json')
    expect(statSync(idFile).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(idFile, 'utf8'))[MINI]).toEqual({ hostname: 'box-a', stateDir: '/far-a' })
    ws1.close()

    // S3: a fresh WsHostHub seeds bridgeEndpoint from host-identities.json before hello arrives.
    const restarted = makeHub({ stateDir, token: TOKEN })
    expect(restarted.host.bridgeEndpoint).toBe(`/far-a/bridge-${DAEMON_ID}.sock`)
    const unpinned = makeHub({ stateDir: tmpDir('ws-unpinned-'), token: TOKEN })
    expect(unpinned.host.bridgeEndpoint).toBeUndefined()

    // Mismatched identity is rejected with 4003.
    expect(await dialHello({ hostname: 'box-b', stateDir: '/far-a' })).toBe(WS_CLOSE_CODE.IDENTITY_MISMATCH)
    expect(host.connected).toBe(false)

    // Corrupt identity file fails closed with 4003 and preserves file content.
    writeFileSync(idFile, '{not valid json', { mode: 0o600 })
    expect(await dialHello({ hostname: 'box-a', stateDir: '/far-a' })).toBe(WS_CLOSE_CODE.IDENTITY_MISMATCH)
    expect(readFileSync(idFile, 'utf8')).toBe('{not valid json')
  })
})

describe('End-to-end WsHostHub + connectHost + multiplexed bridges', () => {
  // Regression: connectHost must refuse missing/empty token and delete the token env var before LocalHost runs.
  test('connectHost refuses missing/empty token and scrubs env before LocalHost executes', async () => {
    const farState = tmpDir('ws-far-env-')
    expect(() => connectHost({ url: 'ws://127.0.0.1:1/ws', host: MINI, stateDir: farState, tokenEnv: TOKEN_ENV, env: {} })).toThrow('missing or empty')
    expect(() => connectHost({ url: 'ws://127.0.0.1:1/ws', host: MINI, stateDir: farState, tokenEnv: TOKEN_ENV, env: { [TOKEN_ENV]: '   ' } })).toThrow('missing or empty')

    const { url } = makeHub({ stateDir: tmpDir('ws-env-state-'), token: TOKEN })
    const env: NodeJS.ProcessEnv = { [TOKEN_ENV]: TOKEN }
    let tokenDuringSnapshot: string | undefined = 'unchecked'
    const fakeLocal = new LocalHost({ stateDir: farState })
    const origSnap = fakeLocal.snapshot.bind(fakeLocal)
    fakeLocal.snapshot = async () => { tokenDuringSnapshot = env[TOKEN_ENV]; return origSnap() }

    const ready = deferred()
    const w = connectHost({
      url, host: MINI, stateDir: farState, tokenEnv: TOKEN_ENV, env, localHost: fakeLocal,
      onStateChange: s => { if (s === 'connected') ready.resolve() },
    })
    workers.push(w)
    expect(env[TOKEN_ENV]).toBeUndefined()
    await ready.promise
    expect(tokenDuringSnapshot).toBeUndefined()
  })

  // Regression: full RPC round-trip (<20ms median), multiplexed bridge registration + remote gates, and pull maxFiles bound.
  test('RPC round-trip, multiplexed bridge gates, and supersede/teardown work end to end', async () => {
    const daemonState = tmpDir('ws-daemon-')
    const farState = tmpDir('ws-far-')
    const work = tmpDir('ws-work-')
    const firstConnected = deferred()
    const { url, host } = makeHub({
      stateDir: daemonState, token: TOKEN, expectedHostname: hostname(), expectedStateDir: farState,
      onHostConnected: () => firstConnected.resolve(),
    })

    const w1Ready = deferred()
    const w1 = connectHost({
      url, host: MINI, stateDir: farState, tokenEnv: TOKEN_ENV, env: { [TOKEN_ENV]: TOKEN },
      onStateChange: s => { if (s === 'connected') w1Ready.resolve() },
    })
    workers.push(w1)
    await Promise.all([firstConnected.promise, w1Ready.promise])
    expect(host.bridgeEndpoint).toBe(join(farState, `bridge-${DAEMON_ID}.sock`))
    expect(statSync(host.bridgeEndpoint!).mode & 0o777).toBe(0o700)

    // RPC transport latency check (<20ms median over 5 pure text_file round-trips; avoids OS ps/vm_stat jitter).
    const times: number[] = []
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now()
      await host.put({ kind: 'text_file', text: 'ping', from: 'a', to: 'b' })
      times.push(performance.now() - t0)
    }
    times.sort((a, b) => a - b)
    expect(times[2]!).toBeLessThan(20)

    // S1: stateDir passed by cli/hydra.ts is honored, and duplicate --state-dir flag is rejected.
    const parsedOk = parseConnectArgs(['connect', 'wss://example/ws', '--host', MINI], farState)
    expect(parsedOk.ok && parsedOk.opts.stateDir).toBe(farState)
    expect(parseConnectArgs(['connect', 'wss://example/ws', '--host', MINI, '--state-dir', farState]).ok).toBe(false)

    // S4 / S8: a payload >36 MiB frame ceiling transfers intact across rpc_chunk frames without dropping the host socket.
    const bigText = await host.put({ kind: 'text_file', text: 'x'.repeat(37 * 1024 * 1024), from: 'a', to: 'b' })
    expect(bigText.ok).toBe(true)
    expect(host.connected).toBe(true)

    // Core RPC ops over WSS.
    expect(await host.start({ tmuxName: 'wsspec', command: 'cat # SECRET-WS' })).toBe('alive')
    expect(host.view().liveness('wsspec')).toBe('alive')
    await host.interact({ tmuxName: 'wsspec' }, { kind: 'literal', text: 'hello ws' })
    expect(await host.screen({ tmuxName: 'wsspec' }, { lines: 20 })).toContain('hello ws')
    expect(await host.worktree({ kind: 'adopt', path: join(work, 'missing') })).toMatchObject({ ok: false })
    expect(await host.put({ kind: 'text_file', text: 'short', from: 'a', to: 'b' })).toEqual({ ok: true, text: 'short' })
    const bytes = new Uint8Array([0, 1, 2, 254, 255])
    const put = await host.put({ kind: 'inbox_batch', target: { mode: 'confined', workdir: work, limits: INBOX_LIMITS }, files: [{ name: 'b.bin', data: bytes }] })
    if (!put.ok) throw new Error(put.reason)
    const pulled = await host.pull({ kind: 'confined', policy: { workdir: work, denyCommands: [], cannotRead: [], servers: [] }, files: [put.paths[0]], maxFiles: 1 })
    if (!pulled.ok) throw new Error(pulled.reason)
    expect(pulled.files[0]!.data).toEqual(bytes)
    expect(await host.runTask({ kind: 'detect_pr', cwd: work })).toEqual({ ok: false, reason: WATCH_ERRORS.NO_PR })
    // S2: pre_handoff executes <farState>/hooks/pre-handoff, not the daemon's frozen import-time hook path.
    const hookDir = join(farState, 'hooks')
    mkdirSync(hookDir, { recursive: true })
    const hookPath = join(hookDir, 'pre-handoff')
    writeFileSync(hookPath, '#!/bin/sh\necho custom-far-hook\nexit 1\n')
    chmodSync(hookPath, 0o755)
    const letterPath = join(work, 'letter.md')
    writeFileSync(letterPath, 'handoff')
    expect(await host.runTask({ kind: 'pre_handoff', subject: { tmuxName: 'wsspec', sessionId: 'ws-hook' }, letter: letterPath }))
      .toMatchObject({ ok: false, kind: 'hook', output: expect.stringContaining('custom-far-hook') })
    expect(await host.stop('wsspec')).toBe('stopped')
    expect(host.view().liveness('wsspec')).toBe('dead')

    // Multiplexed bridge registration + remote CLI gate.
    const valid = seedSession(MINI, 'ws-valid')
    const regResp = await talkUnix(host.bridgeEndpoint!, { type: 'register', sessionId: valid.info.sessionId, sessionToken: valid.token }, '"registered"')
    expect(regResp).toContain('"registered"')
    // Re-seed live bridge entry because talkUnix above closed its socket (which deletes from transport).
    transport.set(valid.info.sessionId, { sessionId: valid.info.sessionId, socket: { destroyed: false, writableEnded: false, write: () => true, end: () => {}, destroy: () => {}, on: () => {} }, buf: '', sourceHost: MINI })

    const allowedCli = await talkUnix(host.bridgeEndpoint!, {
      type: 'cli', id: 'c1', command: 'progress', caller: { token: valid.token },
      params: { sessionId: valid.info.sessionId, progress: { in_flight: 'testing', next: 'done', needs_you: [], holder: 'me' } },
    }, '"cli-response"')
    expect(JSON.parse(allowedCli)).toMatchObject({ ok: true })

    const refusedCli = await talkUnix(host.bridgeEndpoint!, {
      type: 'cli', id: 'c2', command: 'spawn', caller: { token: valid.token }, params: {},
    }, '"cli-response"')
    expect(JSON.parse(refusedCli)).toMatchObject({ ok: false, error: expect.stringContaining('not allowed from a remote host') })

    // Open a persistent local bridge socket and verify supersede (4009) tears it down cleanly without wiping out the new socket.
    const persistent = connect(host.bridgeEndpoint!)
    const persistentClosed = deferred()
    persistent.on('error', () => {})
    // Drain the `registered` reply so paused Readable buffering cannot suppress 'close' on EOF on Linux.
    persistent.resume()
    persistent.on('close', () => persistentClosed.resolve())
    await new Promise<void>(r => persistent.once('connect', () => r()))
    persistent.write(JSON.stringify({ type: 'register', sessionId: valid.info.sessionId, sessionToken: valid.token }) + '\n')
    const w2Ack = deferred()
    const ws2 = new WebSocket(url, { headers: { 'X-Hydra-Host': MINI, Authorization: `Bearer ${TOKEN}` } } as unknown as string[])
    ws2.addEventListener('open', () => {
      ws2.send(encodeFrame({
        v: WIRE_VERSION, type: 'hello',
        identity: { hostname: hostname(), stateDir: farState },
        snapshot: { hostname: hostname(), stateDir: farState, pressure: { load1: 0, cores: 1 }, roots: [] },
      }))
    })
    ws2.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data))
      if (msg.type === 'hello_ack') w2Ack.resolve()
      if (msg.type === 'rpc_req' && msg.op === 'stop') {
        ws2.send(encodeFrame({ v: WIRE_VERSION, type: 'rpc_res', id: msg.id, ok: true, value: 'stopped' }))
      }
      if (msg.type === 'rpc_req' && msg.op === 'snapshot') {
        ws2.send(encodeFrame({ v: WIRE_VERSION, type: 'rpc_res', id: msg.id, ok: true, value: { hostname: hostname(), stateDir: farState, pressure: { load1: 0, cores: 1 }, roots: [] } }))
      }
    })
    await w2Ack.promise
    await persistentClosed.promise
    expect(host.connected).toBe(true)
    expect(await host.stop('nonexistent-after-supersede')).toBe('stopped')

    // Old socket calling detachSocket must be ignored by activeWs guard.
    expect(host.detachSocket({} as never, 'stale')).toBe(false)
    expect(host.connected).toBe(true)
    w1.stop()
    expect(host.connected).toBe(true)

    // Closing the active socket makes RPC reject with HostUnreachableError and liveness unreachable.
    ws2.close()
    for (let i = 0; i < 100 && host.connected; i++) await Bun.sleep(5)
    expect(host.connected).toBe(false)
    await expect(host.snapshot()).rejects.toBeInstanceOf(HostUnreachableError)
    await expect(host.screen({ tmuxName: 'x' })).rejects.toBeInstanceOf(HostUnreachableError)
    expect(host.view().liveness('x')).toBe('unreachable')
  }, 30_000)

  // S10: mismatched hello.snapshot and push_status identities must close with 4003.
  test('closes with 4003 on mismatched hello.snapshot and push_status identity', async () => {
    const stateDir = tmpDir('ws-snap-id-')
    const { url, host } = makeHub({ stateDir, token: TOKEN })
    const badHelloCode = await new Promise<number>(resolve => {
      const ws = new WebSocket(url, { headers: { 'X-Hydra-Host': MINI, Authorization: `Bearer ${TOKEN}` } } as unknown as string[])
      ws.addEventListener('open', () => {
        ws.send(encodeFrame({
          v: WIRE_VERSION, type: 'hello',
          identity: { hostname: 'box-a', stateDir: '/far-a' },
          snapshot: { hostname: 'box-WRONG', stateDir: '/far-a', pressure: { load1: 0, cores: 1 }, roots: [] },
        }))
      })
      ws.addEventListener('close', ev => resolve(ev.code))
    })
    expect(badHelloCode).toBe(WS_CLOSE_CODE.IDENTITY_MISMATCH)
    expect(host.connected).toBe(false)

    const acked = deferred()
    const badPushCode = await new Promise<number>(resolve => {
      const ws = new WebSocket(url, { headers: { 'X-Hydra-Host': MINI, Authorization: `Bearer ${TOKEN}` } } as unknown as string[])
      ws.addEventListener('open', () => {
        ws.send(encodeFrame({
          v: WIRE_VERSION, type: 'hello',
          identity: { hostname: 'box-a', stateDir: '/far-a' },
          snapshot: { hostname: 'box-a', stateDir: '/far-a', pressure: { load1: 0, cores: 1 }, roots: [] },
        }))
      })
      ws.addEventListener('message', () => {
        acked.resolve()
        ws.send(encodeFrame({
          v: WIRE_VERSION, type: 'push_status',
          snapshot: { hostname: 'box-a', stateDir: '/far-WRONG', pressure: { load1: 0, cores: 1 }, roots: [] },
        }))
      })
      ws.addEventListener('close', ev => resolve(ev.code))
    })
    await acked.promise
    expect(badPushCode).toBe(WS_CLOSE_CODE.IDENTITY_MISMATCH)
  })

  // S9: an in-flight snapshot on superseded ws1 must not wipe ws2's fresh cached snapshot.
  test('superseded in-flight snapshot does not clear new socket cached liveness', async () => {
    const { url, host } = makeHub({ stateDir: tmpDir('ws-epoch-'), token: TOKEN })
    const ws1Ack = deferred()
    const ws1 = new WebSocket(url, { headers: { 'X-Hydra-Host': MINI, Authorization: `Bearer ${TOKEN}` } } as unknown as string[])
    ws1.addEventListener('open', () => {
      ws1.send(encodeFrame({
        v: WIRE_VERSION, type: 'hello',
        identity: { hostname: 'box-a', stateDir: '/far-a' },
        snapshot: { hostname: 'box-a', stateDir: '/far-a', pressure: { load1: 0, cores: 1 }, roots: [['old-s', 1]] },
      }))
    })
    ws1.addEventListener('message', ev => {
      if (JSON.parse(String(ev.data)).type === 'hello_ack') ws1Ack.resolve()
    })
    await ws1Ack.promise
    const staleSnap = host.snapshot().catch(e => e)

    const ws2Ack = deferred()
    const ws2 = new WebSocket(url, { headers: { 'X-Hydra-Host': MINI, Authorization: `Bearer ${TOKEN}` } } as unknown as string[])
    ws2.addEventListener('open', () => {
      ws2.send(encodeFrame({
        v: WIRE_VERSION, type: 'hello',
        identity: { hostname: 'box-a', stateDir: '/far-a' },
        snapshot: { hostname: 'box-a', stateDir: '/far-a', pressure: { load1: 0, cores: 1 }, roots: [['ws2-live', 2]] },
      }))
    })
    ws2.addEventListener('message', ev => {
      if (JSON.parse(String(ev.data)).type === 'hello_ack') ws2Ack.resolve()
    })
    await ws2Ack.promise
    expect(await staleSnap).toBeInstanceOf(HostUnreachableError)
    expect(host.view().liveness('ws2-live')).toBe('alive')
    ws2.close()
  })

  // S12 + S13: replacing a live VirtualBridgeSocket keeps the replacement as owner (async close),
  // and WsHost.detachSocket fires onHostDisconnected exactly once even when invoked directly.
  test('bridge replace keeps replacement owner and detachSocket fires onHostDisconnected once', async () => {
    const disconnects: HostName[] = []
    const { url, host } = makeHub({ stateDir: tmpDir('ws-repl-'), token: TOKEN, onHostDisconnected: h => disconnects.push(h) })
    const ack = deferred()
    const ws = new WebSocket(url, { headers: { 'X-Hydra-Host': MINI, Authorization: `Bearer ${TOKEN}` } } as unknown as string[])
    ws.addEventListener('open', () => {
      ws.send(encodeFrame({
        v: WIRE_VERSION, type: 'hello',
        identity: { hostname: 'box-a', stateDir: '/far-a' },
        snapshot: { hostname: 'box-a', stateDir: '/far-a', pressure: { load1: 0, cores: 1 }, roots: [] },
      }))
    })
    ws.addEventListener('message', ev => {
      if (JSON.parse(String(ev.data)).type === 'hello_ack') ack.resolve()
    })
    await ack.promise

    const s = seedSession(MINI, 'ws-replace')
    const regLine = JSON.stringify({ type: 'register', sessionId: s.info.sessionId, sessionToken: s.token })
    ws.send(encodeFrame({ v: WIRE_VERSION, type: 'bridge_open', connId: 1 }))
    ws.send(encodeFrame({ v: WIRE_VERSION, type: 'bridge_msg', connId: 1, line: regLine }))
    for (let i = 0; i < 100 && !transport.has(s.info.sessionId); i++) await Bun.sleep(5)
    const first = transport.get(s.info.sessionId)
    expect(first).toBeDefined()

    // Second virtual bridge re-registers the same sessionId, triggering existing.socket.end().
    ws.send(encodeFrame({ v: WIRE_VERSION, type: 'bridge_open', connId: 2 }))
    ws.send(encodeFrame({ v: WIRE_VERSION, type: 'bridge_msg', connId: 2, line: regLine }))
    for (let i = 0; i < 100 && transport.get(s.info.sessionId) === first; i++) await Bun.sleep(5)
    const second = transport.get(s.info.sessionId)
    expect(second).toBeDefined()
    expect(second).not.toBe(first)
    await new Promise<void>(r => queueMicrotask(r))
    expect(transport.get(s.info.sessionId)).toBe(second)

    // Direct detachSocket (as snapshot timeout does) notifies onHostDisconnected exactly once; later close is a no-op.
    expect(host.detachSocket(host.activeWs!, 'snapshot timed out')).toBe(true)
    expect(disconnects).toEqual([MINI])
    ws.close()
    for (let i = 0; i < 20; i++) await Bun.sleep(2)
    expect(disconnects).toEqual([MINI])
  })

  // S15 + B13: backpressure stops sending until drain, send throw rejects immediately, and supersede does not fire onHostDisconnected.
  test('sendQueue pauses on backpressure until drain, propagates send throws, and supersede skips onHostDisconnected', async () => {
    const disconnects: HostName[] = []
    const host = new WsHost({ config: { name: MINI, tokenEnv: TOKEN_ENV }, daemonId: DAEMON_ID })
    host.setDisconnectListener(h => disconnects.push(h))
    const sent: string[] = []
    let mode: 'bp' | 'ok' | 'throw' = 'bp'
    const fakeWs = {
      send: (s: string) => {
        if (mode === 'throw') throw new Error('boom')
        sent.push(s)
        return mode === 'bp' ? -1 : 1
      },
      close: () => {},
    } as never
    const id = { hostname: 'box-a', stateDir: '/far-a' }
    const snap = { ...id, pressure: { load1: 0, cores: 1 }, roots: [] }
    mode = 'ok'
    host.attachSocket(fakeWs, id, snap)
    sent.length = 0

    // Chunk 0 hits -1 backpressure; subsequent frames wait for drain().
    mode = 'bp'
    const pendingScreen = host.screen({ tmuxName: 'a' })
    const pendingStop = host.screen({ tmuxName: 'b' })
    expect(sent).toHaveLength(1)
    mode = 'ok'
    host.flushSendQueue(fakeWs, true)
    expect(sent).toHaveLength(2)

    // Supersede must NOT emit onHostDisconnected.
    const fakeWs2 = { send: () => { if (mode === 'throw') throw new Error('boom'); return 1 }, close: () => {} } as never
    host.attachSocket(fakeWs2, id, snap)
    expect(disconnects).toEqual([])
    await expect(pendingScreen).rejects.toBeInstanceOf(HostUnreachableError)
    await expect(pendingStop).rejects.toBeInstanceOf(HostUnreachableError)

    // Send throw propagates out of call() immediately as HostUnreachableError and detaches the socket.
    mode = 'throw'
    await expect(host.screen({ tmuxName: 'c' })).rejects.toBeInstanceOf(HostUnreachableError)
    expect(host.connected).toBe(false)
    expect(disconnects).toEqual([MINI])
  })

  // Regression: a pull returning more files than requested must fail with HostProtocolError.
  test('pull exceeding maxFiles rejects with HostProtocolError', async () => {
    const { url, host } = makeHub({ stateDir: tmpDir('ws-maxf-'), token: TOKEN })
    const connected = deferred()
    const ws = new WebSocket(url, { headers: { 'X-Hydra-Host': MINI, Authorization: `Bearer ${TOKEN}` } } as unknown as string[])
    ws.addEventListener('open', () => {
      ws.send(encodeFrame({
        v: WIRE_VERSION, type: 'hello',
        identity: { hostname: 'm', stateDir: '/s' },
        snapshot: { hostname: 'm', stateDir: '/s', pressure: { load1: 0, cores: 1 }, roots: [] },
      }))
    })
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data))
      if (msg.type === 'hello_ack') connected.resolve()
      if (msg.type === 'rpc_req') {
        ws.send(encodeFrame({
          v: WIRE_VERSION, type: 'rpc_res', id: msg.id, ok: true,
          value: { ok: true, files: [{ name: 'a', data: 'AQ==' }, { name: 'b', data: 'Ag==' }] },
        }))
      }
    })
    await connected.promise
    await expect(host.pull({ kind: 'confined', policy: { workdir: '/w', denyCommands: [], cannotRead: [], servers: [] }, files: ['a', 'b'], maxFiles: 1 }))
      .rejects.toBeInstanceOf(HostProtocolError)
    ws.close()
  })
})

const BOX = { hostname: 'box-a', stateDir: '/far-a' }
const BOX_SNAP = { ...BOX, pressure: { load1: 0, cores: 1 }, roots: [] }

/** A `WsHost` attached to a fake socket: `ret` is what its next sends answer, as Bun's do (0: not taken, -1: taken but backpressured). */
function attached(opts: { maxSendQueueBytes?: number; now?: () => number } = {}) {
  const host = new WsHost({ config: { name: MINI, tokenEnv: TOKEN_ENV }, daemonId: DAEMON_ID, ...opts })
  const link = { ret: 1, sent: [] as string[], closed: [] as number[] }
  const ws = {
    send: (s: string) => { if (link.ret !== 0) link.sent.push(s); return link.ret },
    close: (code: number) => { link.closed.push(code) },
  } as never
  expect(host.attachSocket(ws, BOX, BOX_SNAP)).toBe(true)
  link.sent.length = 0
  return { host, ws, link }
}

describe('send queue and backpressure', () => {
  // Regression: a frame Bun did not take (0) was counted as sent, so a stalled link lost it.
  test('a frame the socket does not take stays queued and goes out once, on drain', () => {
    const { host, ws, link } = attached()
    link.ret = 0
    void host.screen({ tmuxName: 'a' }).catch(() => {})
    expect(link.sent).toEqual([])
    link.ret = 1
    host.flushSendQueue(ws, true)
    host.flushSendQueue(ws, true)
    expect(link.sent).toHaveLength(1)
    host.detachSocket(ws, 'done')
  })

  // Regression: a link that stops draining queued without bound. What already drained must not count against the cap.
  test('a queue past its byte cap drops the link and rejects what waited; drained bytes are given back', async () => {
    const { host, ws, link } = attached({ maxSendQueueBytes: 2_000 })
    for (let i = 0; i < 30; i++) void host.screen({ tmuxName: 'a' }).catch(() => {})
    expect(host.connected).toBe(true)

    link.ret = 0
    const waiting = host.screen({ tmuxName: 'b' }).catch(e => e)
    expect(host.connected).toBe(true)
    const over = host.put({ kind: 'text_file', text: 'x'.repeat(2_000), from: 'a', to: 'b' }).catch(e => e)
    expect(await waiting).toBeInstanceOf(HostUnreachableError)
    expect(await over).toBeInstanceOf(HostUnreachableError)
    expect(host.connected).toBe(false)
    expect(link.closed).toEqual([WS_CLOSE_CODE.PROTOCOL_ERROR])
  })

  // Regression: a message written to a bridge whose link was just lost was reported sent and dropped; one that is only waiting for the link must
  // not be queued a second time.
  test('a bridge write that loses the link is re-queued; one held by backpressure is not', () => {
    const { host, ws, link } = attached()
    const { info } = seedSession(MINI, 'ws-requeue')
    let socket!: Parameters<typeof serveBridgeConnection>[0]
    host.openBridge(ws, 1, (_h, s) => { socket = s })
    const conn = { sessionId: info.sessionId, socket, buf: '', sourceHost: MINI }
    try {
      link.ret = -1
      expect(socket.write('{"n":0}\n')).toBe(false)
      expect(transport.sendToBridge(conn, { type: 'notification', content: 'held' })).toBe(true)
      expect(transport.messageQueues.get(info.sessionId)).toBeUndefined()

      link.ret = 1
      host.flushSendQueue(ws, true)
      expect(link.sent.at(-1)).toContain('held')
      ;(ws as { send: unknown }).send = () => { throw new Error('link gone') }
      expect(transport.sendToBridge(conn, { type: 'notification', content: 'lost' })).toBe(false)
      expect(transport.messageQueues.get(info.sessionId)).toEqual([{ type: 'notification', content: 'lost' }])
    } finally { transport.messageQueues.delete(info.sessionId); transport.persistQueues() }
  })

  // Regression: a snapshot queued behind a large transfer timed out at 5 s and took the whole link, and the transfer, down with it.
  test('a snapshot timeout spares a link that is draining, and drops one that is idle or stalled', async () => {
    const timeOut = async (during: (h: ReturnType<typeof attached>) => void) => {
      jest.useFakeTimers()
      try {
        let at = 1_000
        const h = attached({ now: () => at })
        during(h)
        const snap = h.host.snapshot().catch(e => e)
        at += 4_000
        if (h.link.ret === -1) { h.host.flushSendQueue(h.ws, true); void h.host.screen({ tmuxName: 'more' }).catch(() => {}) }
        at += 1_000
        jest.advanceTimersByTime(5_000)
        expect(await snap).toBeInstanceOf(HostUnreachableError)
        const { connected } = h.host
        h.host.detachSocket(h.ws, 'done')
        return { connected, closed: h.link.closed }
      } finally { jest.useRealTimers() }
    }
    const fill = (ret: number) => (h: ReturnType<typeof attached>) => { h.link.ret = ret; void h.host.screen({ tmuxName: 'big' }).catch(() => {}) }
    expect(await timeOut(fill(-1))).toEqual({ connected: true, closed: [] })
    expect(await timeOut(fill(0))).toEqual({ connected: false, closed: [WS_CLOSE_CODE.PROTOCOL_ERROR] })
    expect(await timeOut(() => {})).toEqual({ connected: false, closed: [WS_CLOSE_CODE.PROTOCOL_ERROR] })
    // A large answer on its way in counts as a transfer too, while more of it keeps coming.
    expect(await timeOut(h => { h.host.handleRpcChunk({ v: WIRE_VERSION, type: 'rpc_chunk', id: 'big', seq: 0, total: 2, data: 'x' }) }))
      .toEqual({ connected: false, closed: [WS_CLOSE_CODE.PROTOCOL_ERROR] })
    expect(await timeOut(h => {
      h.host.handleRpcChunk({ v: WIRE_VERSION, type: 'rpc_chunk', id: 'big', seq: 0, total: 3, data: 'x' })
      setTimeout(() => h.host.handleRpcChunk({ v: WIRE_VERSION, type: 'rpc_chunk', id: 'big', seq: 1, total: 3, data: 'y' }), 4_000).unref()
    })).toEqual({ connected: true, closed: [] })
  })
})

describe('hub frames from the host', () => {
  /** A raw worker that says hello and answers each RPC with `answer`. */
  function rawWorker(url: string, answer: (msg: { id: string; op: string }, send: (s: string) => void) => void) {
    const acked = deferred(), closed = deferred<number>()
    const ws = new WebSocket(url, { headers: { 'X-Hydra-Host': MINI, Authorization: `Bearer ${TOKEN}` } } as unknown as string[])
    ws.addEventListener('open', () => ws.send(encodeFrame({ v: WIRE_VERSION, type: 'hello', identity: BOX, snapshot: BOX_SNAP })))
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data))
      if (msg.type === 'hello_ack') acked.resolve()
      if (msg.type === 'rpc_req') answer(msg, s => ws.send(s))
    })
    ws.addEventListener('close', ev => closed.resolve(ev.code))
    return { ws, acked: acked.promise, closed: closed.promise }
  }

  // Regression: any frame from the host counted as progress, so a host that still talked kept a link whose outbound queue had stalled.
  test('frames from the host do not spare a link whose outbound queue is stalled', async () => {
    const { url, host } = makeHub({ stateDir: tmpDir('ws-stall-'), token: TOKEN })
    const w = rawWorker(url, () => {})
    await w.acked
    const was = TIMEOUT_MS.snapshot
    TIMEOUT_MS.snapshot = () => 150
    ;(host as unknown as { backpressured: boolean }).backpressured = true
    let seq = 0
    const talk = setInterval(() => {
      w.ws.send(encodeFrame({ v: WIRE_VERSION, type: 'ping', seq: ++seq }))
      w.ws.send(encodeFrame({ v: WIRE_VERSION, type: 'push_activity', seq, activities: {} }))
    }, 10)
    try {
      expect(await host.snapshot().catch(e => e)).toBeInstanceOf(HostUnreachableError)
      expect(seq).toBeGreaterThan(2)
      expect(host.connected).toBe(false)
    } finally { clearInterval(talk); TIMEOUT_MS.snapshot = was; w.ws.close() }
  })

  // Regression: only daemon → host chunking was tested; a large file pulled from a host comes back in chunks too.
  test('a chunked pull answer is reassembled, and a broken chunk sequence closes the link', async () => {
    const { url, host } = makeHub({ stateDir: tmpDir('ws-chunk-'), token: TOKEN })
    const data = new Uint8Array(5_000).map((_, i) => i % 251)
    let broken = false
    const w = rawWorker(url, (msg, send) => {
      const frames = encodeRpcFrames(msg.id, encodeFrame({
        v: WIRE_VERSION, type: 'rpc_res', id: msg.id, ok: true, value: encodeRpcValue('pull', { ok: true, file: { name: 'a.bin', data } }, 'file'),
      }), 1_000, 700)
      expect(frames.length).toBeGreaterThan(3)
      for (const f of broken ? frames.slice(1, 2) : frames) send(f)
    })
    await w.acked
    expect(await host.pull({ kind: 'file', path: '/a.bin', maxBytes: 10_000 })).toEqual({ ok: true, file: { name: 'a.bin', data } })
    broken = true
    // Awaited before expect(): `.rejects` would run the event loop from inside the socket's own message handler, which breaks Bun's frame parser.
    const refused = await host.pull({ kind: 'file', path: '/a.bin', maxBytes: 10_000 }).catch(e => e)
    expect(refused).toBeInstanceOf(HostUnreachableError)
    expect(await w.closed).toBe(WS_CLOSE_CODE.PROTOCOL_ERROR)
  })

  // Regression: a host whose hello_ack could not be sent was announced as connected, and recovery ran against a link already closed.
  test('a hello_ack that cannot be sent closes the link and announces no connection', async () => {
    const connected: HostName[] = []
    const host = new WsHost({ config: { name: MINI, tokenEnv: TOKEN_ENV }, daemonId: DAEMON_ID })
    const hub = new WsHostHub({
      server: { port: 0, hostname: '127.0.0.1' }, hosts: [host], stateDir: tmpDir('ws-ack-'), daemonId: DAEMON_ID, resolveToken: () => TOKEN,
      onBridgeOpen: () => {}, onHostConnected: h => { connected.push(h) }, log: () => {},
      transcriptOffsetsFor: () => ({ c1: { offset: 1n as unknown as number } }),   // JSON cannot carry a BigInt: the ack's own encoding throws
    })
    hubs.push(hub)
    expect(await rawWorker(`ws://127.0.0.1:${hub.port}/ws`, () => {}).closed).toBe(WS_CLOSE_CODE.PROTOCOL_ERROR)
    expect(connected).toEqual([])
    expect(host.connected).toBe(false)
  })
})

describe('connectHost: what it refuses, and how it reconnects', () => {
  const opts = (over: Partial<HostConnectOptions>): HostConnectOptions =>
    ({ url: 'ws://127.0.0.1:1/ws', host: MINI, stateDir: tmpDir('ws-opts-'), tokenEnv: TOKEN_ENV, env: { [TOKEN_ENV]: TOKEN }, log: () => {}, ...over })

  // Regression: `--token-env PATH` deleted PATH before refusing, and a sibling host's token stayed in the environment every child inherits.
  test('a variable sessions need is refused untouched; every host token leaves the environment and is swept from tmux', () => {
    try {
      const env: NodeJS.ProcessEnv = { PATH: '/bin', [TOKEN_ENV]: TOKEN }
      expect(() => connectHost(opts({ tokenEnv: 'PATH', env }))).toThrow('variable sessions need')
      expect(env).toEqual({ PATH: '/bin', [TOKEN_ENV]: TOKEN })
      // Any refused option leaves the token where it was, and nothing registered as scrubbed.
      const own: NodeJS.ProcessEnv = { MY_TOKEN: TOKEN }
      expect(() => connectHost(opts({ url: 'ws://daemon.example/ws', tokenEnv: 'MY_TOKEN', env: own }))).toThrow('refusing plaintext')
      expect(own).toEqual({ MY_TOKEN: TOKEN })
      expect(scrubbedSpawnVars()).not.toContain('MY_TOKEN')

      const mine: NodeJS.ProcessEnv = { PATH: '/bin', MY_TOKEN: TOKEN, HYDRA_HOST_TOKEN_OTHER: 'other' }
      workers.push(connectHost(opts({ tokenEnv: 'MY_TOKEN', env: mine })))
      expect(Object.keys(mine).sort()).toEqual(['HYDRA_STATE_DIR', 'PATH'])
      expect(scrubbedSpawnVars()).toEqual(expect.arrayContaining(['MY_TOKEN', 'HYDRA_HOST_TOKEN_OTHER']))
    } finally { _resetScrubbedForTesting() }
  })

  // Regression: a plaintext URL to another machine sent the bearer token in the clear.
  test('plaintext ws:// is refused except to this machine or with --allow-insecure-ws', () => {
    for (const url of ['ws://daemon.example/ws', 'ws://127.0.0.1.evil.example/ws', 'ws://10.0.0.5:7440/ws']) {
      expect(() => connectHost(opts({ url })), url).toThrow('refusing plaintext')
    }
    for (const url of ['ws://localhost:1/ws', 'ws://[::1]:1/ws', 'wss://127.0.0.1:1/ws']) workers.push(connectHost(opts({ url })))
    const parsed = parseConnectArgs(['connect', 'ws://127.0.0.2:1/ws', '--allow-insecure-ws', '--host', MINI], tmpDir('ws-flag-'))
    if (!parsed.ok) throw new Error(parsed.error)
    workers.push(connectHost({ ...parsed.opts, env: { [parsed.opts.tokenEnv]: TOKEN }, log: () => {} }))
  })

  /** A daemon that acks each hello, then closes it as `next` says: with a code, at once or after `ms`. */
  function fakeDaemon(next: (n: number) => { code: number; ms?: number }) {
    const dials: number[] = []
    const server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch: (req, s) => (s.upgrade(req) ? undefined : new Response('no', { status: 400 })),
      websocket: {
        message(ws, raw) {
          if (JSON.parse(String(raw)).type !== 'hello') return
          dials.push(performance.now())
          const { code, ms = 0 } = next(dials.length)
          ws.send(encodeFrame({ v: WIRE_VERSION, type: 'hello_ack', daemonId: DAEMON_ID }))
          setTimeout(() => ws.close(code, 'test'), ms).unref()
        },
      },
    })
    return { dials, url: `ws://127.0.0.1:${server.port}/ws`, stop: () => server.stop(true) }
  }
  const quick = () => {
    const dir = tmpDir('ws-quick-')
    const localHost = new LocalHost({ stateDir: dir })
    localHost.snapshot = localHost.statusSnapshot = async () => ({ pressure: { load1: 0, cores: 1 }, roots: new Map() }) as never
    return { stateDir: dir, localHost }
  }
  const until = async (ok: () => boolean) => { for (let i = 0; i < 400 && !ok(); i++) await Bun.sleep(10) }

  // Regression: the ack reset the backoff, so two workers with one name took the host from each other every second, forever.
  test('reconnects back off while connections do not last, and start over once one does', async () => {
    const daemon = fakeDaemon(n => ({ code: WS_CLOSE_CODE.SUPERSEDED, ms: n === 6 ? 400 : 0 }))
    try {
      workers.push(connectHost(opts({ url: daemon.url, ...quick(), initialBackoffMs: 30, maxBackoffMs: 60_000, stableResetMs: 100 })))
      await until(() => daemon.dials.length >= 7)
      const gaps = daemon.dials.slice(1).map((t, i) => t - daemon.dials[i]!)
      expect(gaps[4]!).toBeGreaterThanOrEqual(450)   // the fifth wait: 30 ms doubled four times
      expect(gaps[5]!).toBeLessThan(1_200)           // the sixth connection lasted its 400 ms, then 30 ms again, not 960
    } finally { daemon.stop() }
  })

  // Regression: a refused token or identity must end the worker, not have it dial forever.
  test.each([WS_CLOSE_CODE.UNAUTHORIZED, WS_CLOSE_CODE.IDENTITY_MISMATCH])('close code %i is final', async code => {
    const daemon = fakeDaemon(() => ({ code }))
    try {
      const fatal = deferred<number>()
      workers.push(connectHost(opts({ url: daemon.url, ...quick(), initialBackoffMs: 1, onFatal: fatal.resolve })))
      expect(await fatal.promise).toBe(1)
      await Bun.sleep(40)
      expect(daemon.dials).toHaveLength(1)
    } finally { daemon.stop() }
  })
})

describe('LocalBridgeMux listen', () => {
  const listen = (mux: LocalBridgeMux) => new Promise<'listening' | 'failed'>(resolve =>
    mux.listen(DAEMON_ID, () => true, () => true, () => resolve('listening'), () => resolve('failed')))

  // Regression: a socket that could not be made private (0700) was announced as ready all the same.
  test('a socket it cannot check fails the listen', async () => {
    const dir = tmpDir('ws-mux-')
    const mux = new LocalBridgeMux(dir, () => {})
    const outcome = listen(mux)
    rmSync(join(dir, `bridge-${DAEMON_ID}.sock`))
    expect(await outcome).toBe('failed')
    expect(mux.path).toBeUndefined()   // closed by then, not left open until the link's own close
  })

  // Regression: torn down before it was listening, it left its socket file; and the cleanup must not take a newer listener's.
  test('a teardown before the listen completes leaves no file, and a relisten keeps its own', async () => {
    const dir = tmpDir('ws-mux2-')
    const sock = join(dir, `bridge-${DAEMON_ID}.sock`)
    const mux = new LocalBridgeMux(dir, () => {})
    void listen(mux)
    mux.teardown()
    await Bun.sleep(10)
    expect(existsSync(sock)).toBe(false)

    void listen(mux)
    expect(await listen(mux)).toBe('listening')
    await Bun.sleep(10)
    expect(existsSync(sock)).toBe(true)
    mux.teardown()
    expect(existsSync(sock)).toBe(false)
  })
})
