// The bridge link beyond the local socket: a host's own listener tags what it accepts and holds it to the remote gates (never the operator,
// only that host's sessions by token), and the heartbeat drops a silent bridge. HostName is only 'local' today, so a second host is a cast
// value ('mini2'); a real second host over SSH stays unproven until step 8.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { connect, type Server } from 'net'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { __test as bridgeServerTest, socketServer, startHostBridgeListener } from '../../app/bridge-server.js'
import { heartbeatTick } from '../../app/bridge-heartbeat.js'
import { registry, type SessionInfo } from '../../sessions/registry.js'
import { transport, type BridgeConn } from '../../sessions/bridge-transport.js'
import { engines } from '../../sessions/engine-instances.js'
import { issueSessionToken, REMOTE_CLI_COMMANDS, remoteCliGate } from '../../sessions/cli-caller.js'
import { BRIDGE_MAX_MISSED_PONGS, BRIDGE_SILENCE_LIMIT_MS, daemonLinkHeard, daemonLinkOpened, daemonLinkPinged, daemonSilent, pongFor } from '../../shared/bridge-protocol.js'
import type { HostName } from '../../shared/host-protocol.js'
import './arm-gate.js'

process.stderr.write = (() => true) as any

const MINI = 'mini2' as HostName
let dir: string
let remote: Server
let remoteSock: string
let localSock: string
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bridge-host-link-'))
  remoteSock = join(dir, 'hosts', 'mini2.sock')
  localSock = join(dir, 'd.sock')
  remote = startHostBridgeListener(MINI, remoteSock)
  await Promise.all([new Promise<void>(r => remote.once('listening', () => r())), new Promise<void>(r => socketServer.listen(localSock, r))])
})
afterAll(() => { remote.close(); socketServer.close(); rmSync(dir, { recursive: true, force: true }) })

const ids: string[] = []
afterEach(() => { for (const id of ids.splice(0)) { registry.delete(id); transport.bridges.delete(id) } })

let n = 0
function seed(host: HostName | undefined, id = `hl-${Date.now()}-${++n}`, bridgeToken = true) {
  const { token, hash } = issueSessionToken()
  const info = { sessionId: id, tmuxName: `${id}-tmux`, threadId: `${id}-thread`, topic: '', engine: 'claude', adapter: engines.claude, sessionType: 'thread_owner', createdAt: Date.now(), lastActive: Date.now(), listening: false, sessionTokenHash: hash, ...(bridgeToken ? { bridgeToken: true } : {}), ...(host ? { host } : {}) } as unknown as SessionInfo
  registry.set(id, info)
  ids.push(id)
  return { info, token, id }
}

/** Send lines on `sock`; resolve with what came back (up to the first line containing `until`, or the close). */
function talk(sock: string, lines: unknown[], until: string): Promise<{ received: string; closed: boolean }> {
  return new Promise(resolve => {
    const s = connect(sock)
    let buf = ''
    let done = false
    const finish = (closed: boolean) => { if (!done) { done = true; s.destroy(); resolve({ received: buf, closed }) } }
    s.on('connect', () => s.write(lines.map(l => JSON.stringify(l)).join('\n') + '\n'))
    s.on('data', d => { buf += d.toString(); if (buf.includes(until)) finish(false) })
    s.on('close', () => finish(true))
    s.on('error', () => finish(true))
    setTimeout(() => finish(false), 1500)
  })
}
const register = (sock: string, sessionId: string, sessionToken?: string) => talk(sock, [{ type: 'register', sessionId, ...(sessionToken ? { sessionToken } : {}) }], '"registered"')
const accepted = (r: { received: string }) => r.received.includes('"registered"')
const cli = (sock: string, command: string, params: Record<string, unknown>, caller?: unknown) =>
  talk(sock, [{ type: 'cli', command, id: 'c1', params, ...(caller ? { caller } : {}) }], '"cli-response"').then(r => JSON.parse(r.received.split('\n')[0] || '{}'))

describe('host listener', () => {
  test('binds a 0700 socket in a 0700 directory', () => {
    expect(statSync(join(dir, 'hosts')).mode & 0o777).toBe(0o700)
    expect(statSync(remoteSock).mode & 0o777).toBe(0o700)
  })
})

describe('remote register gate', () => {
  test('main is refused even with a record and a valid token on the remote host (a remote host never takes main)', async () => {
    const main = seed(MINI, 'main')
    expect(accepted(await register(remoteSock, 'main', main.token))).toBe(false)
  })
  test('a session of another host: its token is refused on this host\'s listener, but accepted on its own host\'s', async () => {
    const s = seed(undefined) // runs on local
    expect(accepted(await register(remoteSock, s.id, s.token))).toBe(false)
    expect(accepted(await register(localSock, s.id, s.token))).toBe(true)
  })
  test('a refused remote register leaves the session\'s live local bridge as it was', async () => {
    const s = seed(undefined)
    const live = connect(localSock)
    let got = ''
    live.on('data', d => { got += d.toString() })
    live.write(JSON.stringify({ type: 'register', sessionId: s.id, sessionToken: s.token }) + '\n')
    for (let i = 0; i < 100 && !got.includes('"registered"'); i++) await Bun.sleep(20)
    const incumbent = transport.get(s.id)
    expect(incumbent).toBeDefined()
    const before = { ...s.info }
    expect(accepted(await register(remoteSock, s.id, s.token))).toBe(false)
    expect(transport.get(s.id)).toBe(incumbent)
    expect(s.info).toEqual(before)
    live.destroy()
  })
  test('this host\'s session with its token is accepted; without a token, a wrong token, or no record, refused', async () => {
    const s = seed(MINI)
    expect(accepted(await register(remoteSock, s.id, s.token))).toBe(true)
    const t = seed(MINI)
    expect(accepted(await register(remoteSock, t.id))).toBe(false)
    expect(accepted(await register(remoteSock, t.id, 'not-the-token'))).toBe(false)
    expect(accepted(await register(remoteSock, 'hl-stray-no-record', issueSessionToken().token))).toBe(false)
  })
})

describe('remote register gate, older record', () => {
  test('a record from before bridge tokens (hash, no bridgeToken flag) takes a missing token on the local socket but never on a remote one', async () => {
    const s = seed(MINI, undefined, false)
    expect(accepted(await register(remoteSock, s.id))).toBe(false)
    const l = seed(undefined, undefined, false)
    expect(accepted(await register(localSock, l.id))).toBe(true)
  })
})

describe('remote cli gate', () => {
  test('no token: refused on the remote listener, while the same request on the local socket is still the operator\'s', async () => {
    expect(await cli(remoteSock, 'held', { action: 'list' })).toMatchObject({ ok: false, error: expect.stringContaining('refused') })
    expect(await cli(localSock, 'list', {})).toMatchObject({ ok: true })
  })
  test('a session claim without its token (inSession, or a named callerSessionId) is refused, not read as the operator', async () => {
    expect(await cli(remoteSock, 'held', { action: 'list' }, { inSession: true })).toMatchObject({ ok: false, error: expect.stringContaining('refused') })
    expect(await cli(remoteSock, 'held', { action: 'list', callerSessionId: 'x' })).toMatchObject({ ok: false, error: expect.stringContaining('refused') })
  })
  test('a session token of this host: `hydra progress` keeps working with the session\'s own authority', async () => {
    const s = seed(MINI)
    transport.set(s.id, { sessionId: s.id, socket: { destroyed: false, write: () => true } } as any) // live: the daemon takes its token
    const res = await cli(remoteSock, 'progress', { sessionId: s.id, progress: { in_flight: 'merging', next: 'confirm', needs_you: [], holder: 'me' } }, { token: s.token })
    expect(res).toMatchObject({ ok: true })
    expect(s.info.progress).toMatchObject({ inFlight: 'merging' })
  })
  test('a session token of another host is refused on this host\'s listener', async () => {
    const s = seed(undefined)
    transport.set(s.id, { sessionId: s.id, socket: { destroyed: false, write: () => true } } as any)
    expect(await cli(remoteSock, 'progress', { sessionId: s.id, progress: {} }, { token: s.token })).toMatchObject({ ok: false, error: expect.stringContaining('not mini2') })
  })
})

describe('remote cli gate', () => {
  test('a remote session\'s token must belong to a live session of this host and run an allowed command', () => {
    const s = seed(MINI)
    transport.set(s.id, { sessionId: s.id, socket: { destroyed: false, write: () => true } } as any)
    expect([...REMOTE_CLI_COMMANDS].sort()).toEqual(['config-propose', 'config-void', 'held', 'progress'])
    for (const command of REMOTE_CLI_COMMANDS) {
      expect(remoteCliGate({ command, caller: { token: s.token } }, MINI)).toEqual({ ok: true })
    }
    expect(remoteCliGate({ command: 'progress', caller: { token: s.token } }, 'other' as any)).toMatchObject({ ok: false })
    expect(remoteCliGate({ command: 'progress', caller: { token: 'wrong' } }, MINI)).toMatchObject({ ok: false })
    expect(remoteCliGate({ command: 'progress' }, MINI)).toMatchObject({ ok: false })
    for (const command of ['spawn', 'kill', 'relaunch', 'deliver', undefined]) {
      expect(remoteCliGate({ command, caller: { token: s.token } }, MINI), String(command)).toMatchObject({ ok: false, reason: expect.stringContaining('allowed:') })
    }
    expect(remoteCliGate({ command: 42, caller: { token: s.token } }, MINI)).toMatchObject({ ok: false, reason: expect.stringContaining('non-string') })
  })
  test('over the remote listener, disallowed commands are refused even with a valid session token on this host', async () => {
    const s = seed(MINI)
    transport.set(s.id, { sessionId: s.id, socket: { destroyed: false, write: () => true } } as any)
    for (const command of ['spawn', 'kill', 'relaunch', 'deliver']) {
      expect(await cli(remoteSock, command, {}, { token: s.token }), command).toMatchObject({ ok: false, error: expect.stringContaining('not allowed from a remote host') })
    }
  })
})

describe('LocalHost isolation', () => {
  test('LocalHost module graph never imports infra/config.ts (so it loads without gateway tokens)', async () => {
    const root = join(import.meta.dir, '..', '..')
    const configPath = realpathSync(resolve(root, 'infra/config.ts'))
    const hits: string[] = []
    const res = await Bun.build({
      entrypoints: [resolve(root, 'infra/host/local-host.ts')],
      target: 'bun',
      plugins: [{
        name: 'no-infra-config',
        setup(build) {
          build.onResolve({ filter: /config(\.[jt]s)?$/ }, args => {
            if (args.kind !== 'import-statement' && args.kind !== 'require-call' && args.kind !== 'dynamic-import') return null
            const target = resolve(args.resolveDir, args.path).replace(/\.js$/, '.ts')
            const resolved = target === configPath || `${target}.ts` === configPath
            let realMatch = false
            if (!resolved) {
              try { realMatch = realpathSync(target) === configPath || realpathSync(`${target}.ts`) === configPath } catch {}
            }
            if (resolved || realMatch) {
              hits.push(`${args.importer} -> ${args.path}`)
            }
            return null
          })
        },
      }],
    })
    expect(res.success).toBe(true)
    expect(hits).toEqual([])
  })
})

describe('heartbeat', () => {
  function conn(): BridgeConn & { sent: any[]; destroyedWith?: Error } {
    const sent: any[] = []
    const c: any = { sessionId: 's', buf: '', sourceHost: 'local', sent, socket: { destroyed: false, write: (l: string) => { sent.push(JSON.parse(l)); return true }, destroy: (e?: Error) => { c.socket.destroyed = true; c.destroyedWith = e } } }
    return c
  }
  const pong = (c: BridgeConn, seq = 1) => bridgeServerTest!.handleBridgeMessage(c, JSON.stringify({ type: 'pong', seq }))

  test('a bridge that answered once and then stops is destroyed after 3 unanswered pings, not before', () => {
    const c = conn()
    heartbeatTick([c]); pong(c)
    for (let i = 0; i < BRIDGE_MAX_MISSED_PONGS; i++) { heartbeatTick([c]); expect(c.socket.destroyed).toBe(false) }
    heartbeatTick([c])
    expect(c.socket.destroyed).toBe(true)
    expect(c.sent.map(m => m.type)).toEqual(Array(1 + BRIDGE_MAX_MISSED_PONGS).fill('ping'))
  })
  test('a pong clears the count: pings can go unanswered twice, then a pong, then twice again, without a drop', () => {
    const c = conn()
    heartbeatTick([c]); pong(c)
    for (let round = 0; round < 3; round++) { heartbeatTick([c]); heartbeatTick([c]); pong(c) }
    heartbeatTick([c]); heartbeatTick([c])
    expect(c.socket.destroyed).toBe(false)
  })
  test('a bridge from before the heartbeat never answers and is never dropped, however long it is pinged', () => {
    const c = conn()
    for (let i = 0; i < 50; i++) heartbeatTick([c])
    expect(c.socket.destroyed).toBe(false)
    expect(c.sent).toHaveLength(50)
  })
  test('ping and pong are not session activity: lastActive stays put', () => {
    const s = seed(undefined)
    const c = conn()
    ;(c as any).sessionId = s.id
    s.info.lastActive = 1000
    heartbeatTick([c]); pong(c); heartbeatTick([c])
    expect(s.info.lastActive).toBe(1000)
  })
  test('over a real socket the dropped bridge leaves the transport and the daemon keeps running (close path runs once)', async () => {
    const s = seed(undefined)
    const sock = connect(localSock)
    await new Promise<void>(r => sock.on('connect', () => r()))
    sock.write(JSON.stringify({ type: 'register', sessionId: s.id, sessionToken: s.token }) + '\n')
    await new Promise<void>(r => sock.on('data', d => { if (d.toString().includes('"registered"')) r() }))
    const c = transport.get(s.id)!
    c.answeredOnce = true
    c.unanswered = BRIDGE_MAX_MISSED_PONGS
    heartbeatTick([c])
    await new Promise(r => sock.on('close', r))
    expect(transport.get(s.id)).toBeUndefined()
  })
})

describe('bridge side', () => {
  const T = 10 * BRIDGE_SILENCE_LIMIT_MS
  test('silence reconnects only after a ping has been seen: an older daemon that never pings is not left', () => {
    expect(daemonSilent(daemonLinkOpened(0), T)).toBe(false)
    expect(daemonSilent({ pinged: true, lastFrameAt: T - BRIDGE_SILENCE_LIMIT_MS + 1 }, T)).toBe(false)
    expect(daemonSilent({ pinged: true, lastFrameAt: T - BRIDGE_SILENCE_LIMIT_MS }, T)).toBe(true)
  })
  test('a ping marks the daemon as pinging and owes a pong with its seq', () => {
    const r = daemonLinkPinged(daemonLinkOpened(0), { type: 'ping', seq: 7 })
    expect(r.link.pinged).toBe(true)
    expect(r.reply).toEqual({ type: 'pong', seq: 7 })
    expect(pongFor({ type: 'ping', seq: 9 })).toEqual({ type: 'pong', seq: 9 })
  })
  test('any frame from the daemon refreshes the silence clock', () => {
    const pinged = daemonLinkPinged(daemonLinkOpened(0), { type: 'ping', seq: 1 }).link
    expect(daemonSilent(pinged, T)).toBe(true)
    expect(daemonSilent(daemonLinkHeard(pinged, T - 1), T)).toBe(false)
  })
})

describe('host listener directory', () => {
  test('a hosts/ directory that already exists with looser permissions is tightened to 0700', async () => {
    const d = mkdtempSync(join(tmpdir(), 'bridge-host-dir-'))
    mkdirSync(join(d, 'hosts'), { mode: 0o755 })
    const srv = startHostBridgeListener(MINI, join(d, 'hosts', 'x.sock'))
    await new Promise<void>(r => srv.once('listening', () => r()))
    expect(statSync(join(d, 'hosts')).mode & 0o777).toBe(0o700)
    srv.close(); rmSync(d, { recursive: true, force: true })
  })
})
