// A host that stops answering and then answers again: its sessions are neither declared dead while it is silent nor revived before it speaks.
// On its return the snapshot is taken first, and only what the host then says is dead gets the usual death handling.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { hostListenerSock, observeHosts, startHosts, stopHosts } from '../../app/host-fleet.js'
import { PLATFORM, gateway } from '../../infra/config.js'
import { hosts, type DeclaredHost } from '../../infra/host/pool.js'
import { FORWARD_RETRY_MS, HostUnreachableError, SshHost, forwardArgv, runnerArgv, startForward } from '../../infra/host/ssh-host.js'
import { transport } from '../../sessions/bridge-transport.js'
import { registry, type SessionInfo } from '../../sessions/registry.js'
import type { HostName, SessionLiveness } from '../../shared/host-protocol.js'
import './arm-gate.js'

process.stderr.write = (() => true) as any

const MINI = 'mini2' as HostName
const { send, react } = gateway
const ids: string[] = []

/** A host whose snapshot answers or fails as told, and whose liveness is what the last good snapshot said (unreachable before one, and after a failed one). */
function fakeHost(roots: string[]) {
  const log: string[] = []
  const h = {
    name: MINI, bridgeEndpoint: '/x', up: false, fresh: false, log,
    view: () => ({ liveness: (t: string): SessionLiveness => { log.push('liveness'); return !h.fresh ? 'unreachable' : roots.includes(t) ? 'alive' : 'dead' } }),
    snapshot: async () => {
      log.push('snapshot')
      h.fresh = h.up
      if (!h.up) throw new HostUnreachableError('mini2')
      return { pressure: { freeRamMB: 9000 } }
    },
  }
  return h
}

function seed(id: string) {
  const info = { sessionId: id, tmuxName: `${id}-t`, threadId: `${id}-th`, topic: '', engine: 'claude', sessionType: 'thread_owner', createdAt: Date.now(), lastActive: Date.now(), listening: false, host: MINI } as unknown as SessionInfo
  registry.set(id, info); ids.push(id)
  return info
}

beforeEach(() => { ;(gateway as any).send = async () => ({ id: 'm' }); (gateway as any).react = async () => {} })
afterEach(() => {
  hosts.configure([]); stopHosts()
  for (const id of ids.splice(0)) { registry.delete(id); transport.bridges.delete(id) }
  ;(gateway as any).send = send; (gateway as any).react = react
})

test('down: nothing is stamped dead. Back: the snapshot comes first, the dead one gets death handling, the live and the connected are left as they are', async () => {
  const host = fakeHost(['alive-t', 'conn-t'])
  hosts.configure([host as unknown as DeclaredHost])
  const alive = seed('alive'), gone = seed('gone'), conn = seed('conn')
  transport.set('conn', { sessionId: 'conn', socket: { destroyed: false, write: () => true } } as never)

  await observeHosts()
  await Bun.sleep(30)
  expect([alive, gone, conn].map(s => s.deadAt)).toEqual([undefined, undefined, undefined])

  host.up = true; host.log.length = 0
  await observeHosts()
  await Bun.sleep(50)
  expect(host.log[0]).toBe('snapshot')   // liveness is only ever read from an answer
  expect(gone.deadAt).toBeDefined()
  expect([alive.deadAt, conn.deadAt]).toEqual([undefined, undefined])
})

test('a host that stays up is not reconciled again on the next tick', async () => {
  const host = fakeHost(['live2-t'])
  host.up = true
  hosts.configure([host as unknown as DeclaredHost])
  const gone = seed('gone2'); seed('live2')
  await observeHosts(); await Bun.sleep(50)
  expect(gone.deadAt).toBeDefined()
  expect(host.log).toContain('liveness')
  host.log.length = 0
  await observeHosts(); await Bun.sleep(30)
  expect(host.log).toEqual(['snapshot'])
})

test('the ssh forward is a remote unix-socket forward that ends when it cannot be made; it starts again when ssh ends', async () => {
  const argv = forwardArgv('user@mini2', '/tmp/hydra-bridge-mini2.sock', hostListenerSock(MINI))
  expect(argv.join(' ')).toContain(`-R /tmp/hydra-bridge-mini2.sock:${hostListenerSock(MINI)}`)
  for (const f of ['ExitOnForwardFailure=yes', 'ServerAliveInterval=10', 'ServerAliveCountMax=3', 'BatchMode=yes']) expect(argv).toContain(f)
  expect(argv.at(-1)).toBe('user@mini2')

  const spawned: string[][] = []
  const closers: Array<() => void> = []
  const exits: Array<number | null> = []
  const stop = startForward('m', '/r', '/l', c => exits.push(c), a => { spawned.push(a); return { on: (ev: string, cb: (c?: number) => void) => { if (ev === 'close') closers.push(() => cb(255)) }, kill: () => {} } as never })
  // The far socket is removed first, and it is exactly the path the forward ends at; only when that ends does the forward start.
  expect(spawned).toHaveLength(1)
  expect(spawned[0]!.slice(-3)).toEqual(['rm', '-f', '/r'])
  closers[0]!()
  expect(spawned).toHaveLength(2)
  expect(spawned[1]!).toContain('/r:/l')
  expect(exits).toEqual([])   // the removal ending is not the forward ending
  const timers: Array<() => void> = []
  const set = globalThis.setTimeout
  ;(globalThis as any).setTimeout = (fn: () => void, ms: number) => { expect(ms).toBe(FORWARD_RETRY_MS); timers.push(fn); return { unref() {} } }
  try { closers[1]!() } finally { globalThis.setTimeout = set }
  expect(exits).toEqual([255])
  timers[0]!()
  expect(spawned).toHaveLength(3)   // the retry removes again before it forwards
  expect(spawned[2]!.slice(-3)).toEqual(['rm', '-f', '/r'])
  stop()
})

test('the far command is the configured one, run under a PATH that has the Homebrew folders, with no request data in the argv', async () => {
  const seen: string[][] = []
  const host = new SshHost({ name: MINI, target: 'm', command: '/usr/local/bin/hydra', run: async argv => { seen.push(argv); return { code: 255, signal: null, stdout: '' } } })
  await host.start({ tmuxName: 'secret-name', command: 'echo secret' })
  expect(seen[0]).toEqual(['/usr/local/bin/hydra', 'host', 'start'])
  expect(runnerArgv(['-o', 'X=y'], 'user@m', seen[0]!)).toEqual(['-o', 'X=y', '--', 'user@m', 'env', `CHAT_PLATFORM=${PLATFORM}`, 'PATH=/opt/homebrew/bin:/usr/local/bin:$PATH', '/usr/local/bin/hydra', 'host', 'start'])
})

test('shutdown stops every host\'s forward; a forward\'s end is logged with the host name and exit code', () => {
  const stopped: string[] = [], told: string[] = []
  const written = process.stderr.write
  process.stderr.write = ((m: string) => { told.push(m); return true }) as any
  try {
    startHosts({ mini2: { name: MINI, ssh: 'u@mini2', maxSessions: 3 } }, {
      listen: (() => {}) as never, observe: async () => {},
      forward: ((_t: string, remote: string, _l: string, onExit: (c: number | null) => void) => { onExit(255); return () => stopped.push(remote) }) as never,
    })
    expect(hosts.all().find(h => h.name === MINI)).toMatchObject({ maxSessions: 3 })   // the pool carries the cap placement reads
    expect(stopped).toEqual([])
    stopHosts()
    expect(stopped).toEqual(['/tmp/hydra-bridge-mini2.sock'])   // the host's own endpoint, not a second computation
    expect(told.join('')).toContain('host mini2: ssh forward exited (code 255), restarting in 5 s')
  } finally { process.stderr.write = written }
})

// Regression: an unusable host entry (a target ssh would read as an option) must not stop the daemon booting or the other hosts.
test('a host whose ssh target is refused is left out; the others are still set up', () => {
  const told: string[] = [], written = process.stderr.write
  process.stderr.write = ((m: string) => { told.push(m); return true }) as any
  try {
    startHosts({ bad: { name: 'bad' as HostName, ssh: '-oProxyCommand=x' }, mini2: { name: MINI, ssh: 'u@mini2' } }, { listen: (() => {}) as never, observe: async () => {}, forward: (() => () => {}) as never })
    expect(hosts.all().map(h => h.name).sort()).toEqual(['local' as HostName, MINI])
    expect(told.join('')).toContain('host bad is not used')
  } finally { process.stderr.write = written; stopHosts() }
})
