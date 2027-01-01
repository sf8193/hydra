// A host that stops answering and then answers again: its sessions are neither declared dead while it is silent nor revived before it speaks.
// On its return the snapshot is taken first, and only what the host then says is dead gets the usual death handling.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { observeHosts, setHostRecoveryHandler, startHosts, stopHosts } from '../../app/host-fleet.js'
import { gateway } from '../../infra/config.js'
import { HostUnreachableError } from '../../infra/host/errors.js'
import { hosts, type DeclaredHost } from '../../infra/host/pool.js'
import type { WsHostHubOptions } from '../../infra/host/ws-host.js'
import { transport } from '../../sessions/bridge-transport.js'
import { registry, type SessionInfo } from '../../sessions/registry.js'
import type { HostName, SessionLiveness } from '../../shared/host-protocol.js'
import './arm-gate.js'

process.stderr.write = (() => true) as any

const MINI = 'mini2' as HostName
const { send, react } = gateway
const ids: string[] = []

function fakeHost(roots: string[]) {
  const log: string[] = []
  const h = {
    name: MINI, bridgeEndpoint: '/x', up: false, fresh: false, log,
    view: () => ({ liveness: (t: string): SessionLiveness => { if (t) log.push('liveness'); return !h.fresh ? 'unreachable' : roots.includes(t) ? 'alive' : 'dead' } }),
    reading: () => (h.fresh ? { freeRamMB: 9000 } : undefined),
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

beforeEach(() => { ;(gateway as any).send = async () => ({ id: 'm' }); (gateway as any).react = async () => {}; setHostRecoveryHandler(async () => true) })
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
  expect(host.log[0]).toBe('snapshot')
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

test('startHosts configures WsHost pool with maxSessions and stops the hub cleanly', () => {
  let stopped = 0
  let capturedOpts: WsHostHubOptions | undefined
  startHosts(
    { mini2: { name: MINI, tokenEnv: 'HYDRA_HOST_TOKEN_MINI2', maxSessions: 3 } },
    { port: 0, hostname: '127.0.0.1' },
    {
      stateDir: '/tmp/test-fleet-state',
      daemonId: 'test-daemon',
      observe: async () => {},
      createHub: opts => { capturedOpts = opts; return { port: 9999, stop: () => { stopped++ } } },
    },
  )
  expect(hosts.all().find(h => h.name === MINI)).toMatchObject({ maxSessions: 3 })
  expect(capturedOpts?.hosts).toHaveLength(1)
  expect(capturedOpts?.daemonId).toBe('test-daemon')
  stopHosts()
  expect(stopped).toBe(1)
})

test('startHosts fails closed when remote hosts are declared without [host_server]', () => {
  const told: string[] = [], written = process.stderr.write
  process.stderr.write = ((m: string) => { told.push(m); return true }) as any
  try {
    const hub = startHosts({ mini2: { name: MINI, tokenEnv: 'HYDRA_HOST_TOKEN_MINI2' } }, undefined)
    expect(hub).toBeUndefined()
    expect(hosts.all().map(h => h.name)).toEqual(['local' as HostName])
    expect(told.join('')).toContain('without [host_server]')
  } finally { process.stderr.write = written; stopHosts() }
})
