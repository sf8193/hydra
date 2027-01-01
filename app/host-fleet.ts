import type { HostConfig, HostServerConfig } from '../config/types.js'
import { PLATFORM, STATE_DIR } from '../infra/config.js'
import { hosts } from '../infra/host/pool.js'
import { hostReadable } from '../infra/host/session-presence.js'
import { conversationsOf } from '../infra/conversations.js'
import { daemonIdFor, WsHost, WsHostHub, type WsHostHubOptions } from '../infra/host/ws-host.js'
import { createTranscriptCatchup, remoteTranscriptCursorsFor, setRemoteTranscriptStateDir, type TranscriptCatchup } from '../infra/remote-transcripts.js'
import { registry, threadRegistry } from '../sessions/registry.js'
import { requeueRemoteGuestKill, takePendingRemoteGuestKills } from '../sessions/run-store.js'
import { occupancy } from '../sessions/session-reachability.js'
import { nowMs } from '../shared/clock.js'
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

/** Stops remote orphan guests whose kills were deferred during synchronous boot load until `name` answered. */
export function drainPendingRemoteGuestKills(name: HostName): void {
  const due = takePendingRemoteGuestKills(name)
  if (due.length === 0) return
  process.stderr.write(`daemon: host ${name} is answering: stopping ${due.length} orphan remote guest(s)\n`)
  for (const g of due) {
    // Skip if a live session has since reused the same (host, tmuxName).
    if ([...registry.values()].some(s => hosts.nameOf(s) === g.host && s.tmuxName === g.tmuxName && occupancy(s) !== 'dead')) continue
    void hosts.of(g).stop(g.tmuxName).then(outcome => {
      if (outcome === 'stopped') return
      process.stderr.write(`daemon: orphan remote guest ${g.tmuxName} on ${name}: stop returned "${outcome}" (re-queued for next connect)\n`)
      requeueRemoteGuestKill(g)
    }, err => {
      process.stderr.write(`daemon: failed to stop orphan remote guest ${g.tmuxName} on ${name}: ${err}\n`)
      requeueRemoteGuestKill(g)
    })
  }
}

/** Recovers a host's dead sessions; false when the host was not answering by the time it looked. */
type HostRecovery = (name: HostName) => Promise<boolean>
let hostRecoveryHandler: HostRecovery | undefined
let hostResumeRunsHandler: ((name: HostName) => Promise<void>) | undefined
let activeCatchup: TranscriptCatchup | undefined
const pendingHosts = new Set<HostName>()
/** Connected hosts that could not say what runs on them: their sessions are still to be checked. */
const unchecked = new Set<HostName>()
const bootRecoveryDone = new Set<HostName>()
const bootRecoveryRunning = new Set<HostName>()

/** Pure read-only lookup of live conversation IDs on `name` (no disk writes). */
function liveTranscriptIdsOn(name: HostName): Set<string> {
  const ids = new Set<string>()
  for (const s of registry.values()) {
    if (hosts.nameOf(s) !== name || occupancy(s) === 'dead') continue
    if (s.claudeSessionId) ids.add(s.claudeSessionId)
    const cs = hosts.of(s).cachedSnapshot()?.claudeStatus?.[s.tmuxName]
    const nowId = cs?.status?.sessionId ?? cs?.claudeSessionId
    if (nowId) ids.add(nowId)
    for (const id of conversationsOf(s.sessionId)) ids.add(id)
  }
  return ids
}

/** Pure read-only conversation IDs: live sessions plus `threadRegistry` entries on `name` (optionally bounded by `sinceMs`). */
function transcriptIdsOn(name: HostName, sinceMs?: number): Set<string> {
  const ids = liveTranscriptIdsOn(name)
  for (const thread of threadRegistry.values()) {
    for (const h of thread.sessionHistory) {
      if (h.host !== name || (sinceMs !== undefined && h.endedAt !== undefined && h.endedAt < sinceMs)) continue
      if (h.claudeSessionId) ids.add(h.claudeSessionId)
      for (const id of conversationsOf(h.sessionId)) ids.add(id)
    }
  }
  return ids
}

/** Pure read-only lookup of the owning sessionId for `(host, tmuxName)` (live first, then recent history within 24h). */
function sessionIdForTmuxOn(name: HostName, tmuxName: string): string | undefined {
  for (const s of registry.values()) {
    if (hosts.nameOf(s) === name && s.tmuxName === tmuxName && occupancy(s) !== 'dead') return s.sessionId
  }
  const cutoff = nowMs() - 24 * 60 * 60_000
  let latest: { sessionId: string; at: number } | undefined
  for (const thread of threadRegistry.values()) {
    for (const h of thread.sessionHistory) {
      if (h.host !== name || h.tmuxName !== tmuxName) continue
      const at = h.endedAt ?? h.startedAt
      if (h.endedAt !== undefined && h.endedAt < cutoff) continue
      if (!latest || at >= latest.at) latest = { sessionId: h.sessionId, at }
    }
  }
  return latest?.sessionId
}

/** Persists newly observed `conversationNow` IDs during `push_status` (the state-update path, never inside auth checks). */
function recordHostConversations(name: HostName): void {
  for (const s of registry.values()) {
    if (hosts.nameOf(s) !== name || occupancy(s) === 'dead') continue
    const cs = hosts.of(s).cachedSnapshot()?.claudeStatus?.[s.tmuxName]
    const nowId = cs?.status?.sessionId ?? cs?.claudeSessionId
    if (s.claudeSessionId || nowId) conversationsOf(s.sessionId, s.claudeSessionId, nowId)
  }
}

const runResumeRuns = (name: HostName) =>
  hostResumeRunsHandler && void hostResumeRunsHandler(name).catch(err => process.stderr.write(`daemon: host ${name} run resume failed: ${err instanceof Error ? err.message : err}\n`))

function runHostRecovery(name: HostName): void {
  if (!hostRecoveryHandler || bootRecoveryDone.has(name) || bootRecoveryRunning.has(name)) return
  bootRecoveryRunning.add(name)
  void hostRecoveryHandler(name)
    .then(looked => { if (looked) bootRecoveryDone.add(name) }, err => {
      bootRecoveryDone.add(name)   // it looked, and failed: a retry on every reconnect would fail the same way
      process.stderr.write(`daemon: host ${name} recovery failed: ${err instanceof Error ? err.message : err}\n`)
    })
    .finally(() => { bootRecoveryRunning.delete(name) })
}

function markDisconnected(name: HostName): void {
  answering.delete(name)
  unchecked.delete(name)
  pendingHosts.delete(name)
  activeCatchup?.cancelHost(name)
}

/** Binds post-gateway run-resume (every reconnect) and one-shot boot recovery per host, draining queued work. */
export function setHostRecoveryHandler(
  fn: HostRecovery,
  alreadyHandled?: ReadonlySet<HostName>,
  onResumeRuns?: (name: HostName) => Promise<void>,
): void {
  hostRecoveryHandler = fn
  hostResumeRunsHandler = onResumeRuns
  if (alreadyHandled) for (const name of alreadyHandled) bootRecoveryDone.add(name)
  for (const name of [...pendingHosts]) {
    pendingHosts.delete(name)
    reconcileReturned(name)
    runResumeRuns(name)
    runHostRecovery(name)
  }
}

/** Marks `name` as answering; drains orphan kills, reconciles & resumes waiting runs once gateway is up, and runs boot recovery once per host. */
function markAnswering(name: HostName): void {
  if (answering.has(name)) return
  answering.add(name)
  if (!hostReadable(hosts.of({ host: name }))) unchecked.add(name)
  drainPendingRemoteGuestKills(name)
  if (!hostRecoveryHandler) { pendingHosts.add(name); return }
  reconcileReturned(name)
  runResumeRuns(name)
  runHostRecovery(name)
}

/** One snapshot of every declared host: the reading placement ranks by, and, for a host that came back, the reconcile. */
export async function observeHosts(): Promise<void> {
  await Promise.all(hosts.all().filter(h => h.name !== hosts.localName).map(async ({ name, host }) => {
    try {
      await host.snapshot()
    } catch (err) {
      process.stderr.write(`daemon: host ${name} snapshot failed: ${err instanceof Error ? err.message : String(err)}\n`)
      if (answering.has(name) && !hostReadable(host)) unchecked.add(name)
      return   // not a disconnect: a late answer can leave the link up, and a link that went down says so itself (onHostDisconnected)
    }
    if (!answering.has(name)) markAnswering(name)
    else if (!hostReadable(host)) unchecked.add(name)
    else if (hostRecoveryHandler) {
      if (unchecked.delete(name)) reconcileReturned(name)
      // What could not read a host that never stopped answering (its snapshot was being renewed, or its tmux did not answer) has no return to wait for.
      runResumeRuns(name)
      runHostRecovery(name)
    }
  }))
}
/** Hosts that answered since their link came up; only the link going down takes one out. Being added is a return. Placement and liveness read the host itself, never this. */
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
  setRemoteTranscriptStateDir(stateDir)
  const daemonId = deps.daemonId ?? daemonIdFor(stateDir, PLATFORM)
  const remote = configs.map(config => new WsHost({ config, daemonId }))
  hosts.configure(remote)
  const transcriptCatchup = createTranscriptCatchup({
    stateDir,
    isAllowed: (name, id, tmuxName) => transcriptIdsOn(name).has(id) || (tmuxName !== undefined && sessionIdForTmuxOn(name, tmuxName) !== undefined),
    onAttributed: (name, tmuxName, id) => {
      if (transcriptIdsOn(name).has(id)) return
      const sessionId = sessionIdForTmuxOn(name, tmuxName)
      if (sessionId) conversationsOf(sessionId, id)
    },
  })
  activeCatchup = transcriptCatchup

  const createHub = deps.createHub ?? (opts => new WsHostHub(opts))
  const hub = createHub({
    server: hostServer,
    hosts: remote,
    stateDir,
    daemonId,
    transcriptOffsetsFor: name => remoteTranscriptCursorsFor(name, transcriptIdsOn(name, nowMs() - 24 * 60 * 60_000), stateDir),
    onPushTranscript: (name, frame) => {
      const host = hosts.of({ host: name })
      if (host !== hosts.local) transcriptCatchup.handlePush(name, host, frame)
    },
    onPushStatus: name => {
      recordHostConversations(name)
      const host = hosts.of({ host: name })
      if (host !== hosts.local) transcriptCatchup.onStatusUpdated(name, host)
    },
    onBridgeOpen: (host, sock) => serveBridgeConnection(sock, host),
    onHostConnected: markAnswering,
    onHostDisconnected: markDisconnected,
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
  pendingHosts.clear()
  unchecked.clear()
  bootRecoveryDone.clear()
  bootRecoveryRunning.clear()
  activeCatchup?.stop()
  activeCatchup = undefined
  hostRecoveryHandler = undefined
  hostResumeRunsHandler = undefined
}
