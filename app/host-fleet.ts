import type { HostConfig, HostServerConfig } from '../config/types.js'
import { PLATFORM, STATE_DIR } from '../infra/config.js'
import { hosts } from '../infra/host/pool.js'
import { daemonIdFor, WsHost, WsHostHub, type WsHostHubOptions } from '../infra/host/ws-host.js'
import { registry } from '../sessions/registry.js'
import { occupancy } from '../sessions/session-reachability.js'
import type { HostName } from '../shared/host-protocol.js'
import { checkSessionDeath, serveBridgeConnection } from './bridge-server.js'

/** How often each host is asked for a snapshot: the vitals tick's own interval, so a host's liveness is never older than `SNAPSHOT_FRESH_MS`. */
export const HOST_POLL_MS = 60_000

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

/** Marks `name` as answering; runs `reconcileReturned` only on absent → present. */
function markAnswering(name: HostName): void {
  if (!answering.has(name)) { answering.add(name); reconcileReturned(name) }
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
    markAnswering(name)
  }))
}
/** Hosts whose last snapshot answered: the edge from absent to present is a return. Placement and liveness read the host itself, never this. */
const answering = new Set<HostName>()

export type StartHostsDeps = {
  createHub?: (opts: WsHostHubOptions) => Pick<WsHostHub, 'port' | 'stop'>
  observe?: () => Promise<void>
  daemonId?: string
  stateDir?: string
}

/**
 * Boot, once, after hydra.toml loads: configures `hosts` with `local` plus every declared remote host, starts `WsHostHub`
 * on `hostServer`, and refreshes connected hosts every `HOST_POLL_MS`. With none declared this does nothing.
 */
export function startHosts(
  declared: Readonly<Record<string, HostConfig>>,
  hostServer: HostServerConfig | undefined,
  deps: StartHostsDeps = {},
): Pick<WsHostHub, 'port' | 'stop'> | undefined {
  const configs = Object.values(declared)
  if (configs.length === 0) return undefined
  if (!hostServer) {
    process.stderr.write('daemon: [hosts.*] declared without [host_server]; remote hosts are disabled (fail closed)\n')
    return undefined
  }
  const stateDir = deps.stateDir ?? STATE_DIR
  const daemonId = deps.daemonId ?? daemonIdFor(stateDir, PLATFORM)
  const remote = configs.map(config => new WsHost({ config, daemonId }))
  hosts.configure(remote)

  const createHub = deps.createHub ?? (opts => new WsHostHub(opts))
  const hub = createHub({
    server: hostServer,
    hosts: remote,
    stateDir,
    daemonId,
    onBridgeOpen: (host, sock) => serveBridgeConnection(sock, host),
    onHostConnected: markAnswering,
    onHostDisconnected: name => { answering.delete(name) },
  })
  stops.push(() => hub.stop())
  process.stderr.write(`daemon: WSS host hub listening on ${hostServer.hostname}:${hub.port}/ws (${remote.length} host(s))\n`)

  const observe = deps.observe ?? observeHosts
  let observing = false
  const tick = () => {
    if (observing) return
    observing = true
    observe().catch(err => process.stderr.write(`daemon: host observe failed: ${err}\n`)).finally(() => { observing = false })
  }
  const interval = setInterval(tick, HOST_POLL_MS)
  interval.unref()
  stops.push(() => clearInterval(interval))
  return hub
}

const stops: Array<() => void> = []
/** At shutdown: stops the WSS host hub and the periodic snapshot interval. */
export function stopHosts(): void {
  for (const stop of stops.splice(0)) stop()
  answering.clear()
}
