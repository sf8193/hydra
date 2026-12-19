import { join } from 'path'
import type { HostName } from '../shared/host-protocol.js'
import type { HostConfig } from '../config/types.js'
import { STATE_DIR } from '../infra/config.js'
import { hosts } from '../infra/host/pool.js'
import { record, type HostReading } from '../infra/host/readings.js'
import { SshHost, remoteBridgeSock, startForward } from '../infra/host/ssh-host.js'
import { registry } from '../sessions/registry.js'
import { occupancy } from '../sessions/session-reachability.js'
import { checkSessionDeath, startHostBridgeListener } from './bridge-server.js'

/** How often each host is asked for a snapshot: the vitals tick's own interval, so a host's liveness is never older than `SNAPSHOT_FRESH_MS`. */
export const HOST_POLL_MS = 60_000

/** The socket on the daemon's disk that host `name`'s forward ends at; the listener for that host is on it. */
export const hostListenerSock = (name: HostName): string => join(STATE_DIR, 'hosts', `${name}.sock`)

/**
 * A host is back: it answered, and it was not known to be answering. Its snapshot has already been taken (the host's liveness reads from it), so each session of
 * the host with no bridge now gets its death check against what the host says: `dead` takes the usual death handling, `alive` is left as it is. A session with a
 * connected bridge needs nothing. Nothing here starts a session.
 */
export function reconcileReturned(name: HostName): void {
  const waiting = [...registry.values()].filter(s => hosts.nameOf(s) === name && occupancy(s) !== 'connected')
  if (waiting.length === 0) return
  process.stderr.write(`daemon: host ${name} is answering: checking ${waiting.length} session(s) with no bridge against its snapshot\n`)
  for (const s of waiting) void checkSessionDeath(s.sessionId)
}

/** One snapshot of every declared host: the reading placement ranks by, and, for a host that came back, the reconcile. */
export async function observeHosts(): Promise<void> {
  await Promise.all(hosts.all().filter(h => h.name !== hosts.localName).map(async ({ name, host }) => {
    let reading: HostReading
    try {
      reading = { reachable: true, freeRamMB: (await host.snapshot()).pressure.freeRamMB }
    } catch (err) {
      process.stderr.write(`daemon: host ${name} snapshot failed: ${err instanceof Error ? err.message : String(err)}\n`)
      reading = { reachable: false }
    }
    if (record(name, reading).returned) reconcileReturned(name)
  }))
}

/**
 * Boot, once, after hydra.toml loads: the pool is `local` plus each declared host, each with its bridge listener and its SSH forward, and each asked for a snapshot
 * now and every `HOST_POLL_MS`. A change to `[hosts.*]` takes a restart. With none declared this does nothing.
 */
export function startHosts(declared: Readonly<Record<string, HostConfig>>): void {
  const remote = Object.values(declared).map(h => ({ config: h, host: new SshHost({ name: h.name, target: h.ssh, ...(h.command && { command: h.command }) }) }))
  hosts.configure(remote.map(r => r.host))
  if (remote.length === 0) return
  for (const { config } of remote) {
    startHostBridgeListener(config.name, hostListenerSock(config.name))
    startForward(config.ssh, remoteBridgeSock(config.name), hostListenerSock(config.name))
  }
  const tick = () => { void observeHosts().catch(err => process.stderr.write(`daemon: host observe failed: ${err}\n`)) }
  tick()
  setInterval(tick, HOST_POLL_MS).unref()
}
