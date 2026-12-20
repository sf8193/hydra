import { join } from 'path'
import type { HostName } from '../shared/host-protocol.js'
import type { HostConfig } from '../config/types.js'
import { STATE_DIR } from '../infra/config.js'
import { hosts } from '../infra/host/pool.js'
import { SshHost, FORWARD_RETRY_MS, startForward } from '../infra/host/ssh-host.js'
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
  for (const s of waiting) checkSessionDeath(s.sessionId).catch(err => process.stderr.write(`daemon: death check of ${s.sessionId} failed: ${err}\n`))
}

/** One snapshot of every declared host: the reading placement ranks by, and, for a host that came back, the reconcile. */
export async function observeHosts(): Promise<void> {
  await Promise.all(hosts.all().filter(h => h.name !== hosts.localName).map(async ({ name, host }) => {
    try {
      await host.snapshot()
    } catch (err) {
      process.stderr.write(`daemon: host ${name} snapshot failed: ${err instanceof Error ? err.message : String(err)}\n`)
      answering.delete(name)
      return
    }
    if (!answering.has(name)) { answering.add(name); reconcileReturned(name) }
  }))
}
/** Hosts whose last snapshot answered: the edge from absent to present is a return. Placement and liveness read the host itself, never this. */
const answering = new Set<HostName>()

/**
 * Boot, once, after hydra.toml loads: the pool is `local` plus each declared host, each with its bridge listener and its SSH forward, and each asked for a snapshot
 * now and every `HOST_POLL_MS`. A change to `[hosts.*]` takes a restart. With none declared this does nothing.
 */
export function startHosts(
  declared: Readonly<Record<string, HostConfig>>,
  deps: { forward: typeof startForward; listen: typeof startHostBridgeListener; observe: () => Promise<void> } = { forward: startForward, listen: startHostBridgeListener, observe: observeHosts },
): void {
  const remote: { config: HostConfig; host: SshHost }[] = []
  for (const config of Object.values(declared)) {
    try { remote.push({ config, host: new SshHost({ name: config.name, target: config.ssh, ...(config.command && { command: config.command }), ...(config.maxSessions !== undefined && { maxSessions: config.maxSessions }) }) }) } catch (err) {
      process.stderr.write(`daemon: host ${config.name} is not used: ${err}\n`)
    }
  }
  hosts.configure(remote.map(r => r.host))
  for (const { config, host } of remote) {
    try { deps.listen(config.name, hostListenerSock(config.name)) } catch (err) {
      process.stderr.write(`daemon: host ${config.name}: no bridge listener, not forwarding to it: ${err}\n`)
      continue
    }
    stops.push(deps.forward(config.ssh, host.bridgeEndpoint, hostListenerSock(config.name),
      code => process.stderr.write(`daemon: host ${config.name}: ssh forward exited (code ${code}), restarting in ${FORWARD_RETRY_MS / 1000} s\n`)))
  }
  if (remote.length === 0) return
  let observing = false
  const tick = () => {
    if (observing) return
    observing = true
    deps.observe().catch(err => process.stderr.write(`daemon: host observe failed: ${err}\n`)).finally(() => { observing = false })
  }
  tick()
  const interval = setInterval(tick, HOST_POLL_MS)
  interval.unref()
  stops.push(() => clearInterval(interval))
}

const stops: Array<() => void> = []
/** At shutdown: ends each host's ssh forward and its snapshot interval, so no forward outlives the daemon (the ssh control masters of `SshHost` stay up to ten minutes and a restarted daemon reuses them). */
export function stopHosts(): void {
  for (const stop of stops.splice(0)) stop()
  answering.clear()
}
