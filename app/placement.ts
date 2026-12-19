import { LOCAL_HOST, type HostName } from '../shared/host-protocol.js'
import { engineProfile, type EngineName } from '../shared/engines/index.js'
import type { SpawnOpts } from '../sessions/registry.js'
import { registry } from '../sessions/registry.js'
import { hosts } from '../infra/host/pool.js'
import { occupancy } from '../sessions/session-reachability.js'
import { readingOf } from '../infra/host/readings.js'
import type { HostConfig } from '../config/types.js'
import { currentHydraConfig } from '../infra/hydra-config.js'

/** What a Claude session is assumed to take while it starts and no snapshot shows it yet (a session's own RSS is a few hundred MB; its tools and build take more). */
export const PENDING_SPAWN_MB = 2_048
/** A start that never answers stops counting against its host after this. */
export const PENDING_BOUND_MS = 2 * 60_000

/** One host as placement sees it. `freeRamMB` undefined: the host has not said. `sessions`: live records on it; `pending`: starts begun there that no snapshot shows yet. */
export type PlacementHost = { name: HostName; freeRamMB?: number; sessions: number; pending: number; maxSessions?: number; reachable: boolean }
export type Placement = { host: HostName } | { refused: string }

const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`

/**
 * Which machine a new session starts on. Pure: the caller (app/lifecycle/spawn.ts) acts on the answer.
 * Only an engine that `runsOnOtherHost` (Claude) goes to another machine; Codex, agy and omp stay on `local` (they hold a function or a local app server that cannot cross the wire).
 * A host has room when it answers, is under its `max_sessions`, and (when it has said) its free RAM less its pending starts still fits one more session.
 * The most room wins; a host that has not said its RAM competes only when none has, and then `local` is preferred. With `local` alone, `local`.
 */
export function choosePlacement(input: { engine: EngineName; hosts: readonly PlacementHost[]; pendingSpawnMB: number }): Placement {
  const { engine, hosts: all, pendingSpawnMB } = input
  if (!engineProfile(engine).runsOnOtherHost || all.every(h => h.name === LOCAL_HOST)) return { host: LOCAL_HOST }
  const room = (h: PlacementHost) => h.freeRamMB === undefined ? undefined : h.freeRamMB - h.pending * pendingSpawnMB
  const open = all.filter(h => h.reachable && (h.maxSessions === undefined || h.sessions + h.pending < h.maxSessions) && (room(h) ?? Infinity) >= pendingSpawnMB)
  const known = open.filter(h => room(h) !== undefined)
  const best = known.length > 0
    ? known.reduce((a, b) => (room(b)! > room(a)! ? b : a))
    : open.find(h => h.name === LOCAL_HOST) ?? open[0]
  if (best) return { host: best.name }
  const why = all.map(h => `${h.name}: ${!h.reachable ? 'not answering' : h.maxSessions !== undefined && h.sessions + h.pending >= h.maxSessions ? `at its ${h.maxSessions} sessions` : `${gb(room(h) ?? 0)} free`}`)
  return { refused: `no machine has room for a new session (${why.join('; ')}). Free memory on one, or retry when a host answers.` }
}

/** Starts begun and not yet answered, by host. */
const starting = new Map<HostName, number>()

/** The hosts placement chooses among, each as the daemon last read it. */
function placementHosts(declared: Readonly<Record<string, HostConfig>>): PlacementHost[] {
  return hosts.all().map(({ name }) => {
    const reading = readingOf(name)
    return {
      name,
      // `local` answers by being the daemon; its RAM is read by the vitals tick.
      reachable: name === LOCAL_HOST || reading?.reachable === true,
      ...(reading?.reachable && reading.freeRamMB !== undefined && { freeRamMB: reading.freeRamMB }),
      sessions: [...registry.values()].filter(s => hosts.nameOf(s) === name && occupancy(s) !== 'dead').length,
      pending: starting.get(name) ?? 0,
      ...(declared[name]?.maxSessions !== undefined && { maxSessions: declared[name]!.maxSessions }),
    }
  })
}

/** The machine this spawn starts on, and the call that says its start has answered (idempotent; the bound ends it otherwise). Or the refusal's text. */
export type SpawnHost = { host: HostName; started: () => void } | { refused: string }

/**
 * The machine a spawn runs on. A session that continues another (a revive, a recovery, a handoff: `carryOver`) stays on the machine its predecessor ran on, whether or not
 * that machine answers now, so it is never started a second time elsewhere. A fork starts where its parent's conversation is. Anything else is placed.
 */
export function hostForSpawn(opts: SpawnOpts | undefined, engine: EngineName): SpawnHost {
  const parent = opts?.forkFrom ? registry.findByName(opts.forkFrom.parentName) : undefined
  const stays = opts?.carryOver?.host ?? (parent && hosts.nameOf(parent))
  if (stays) return { host: stays, started: () => {} }
  const fleet = placementHosts(currentHydraConfig().hosts ?? {})
  const placed = choosePlacement({ engine, hosts: fleet, pendingSpawnMB: PENDING_SPAWN_MB })
  if ('refused' in placed) return placed
  const host = placed.host
  if (fleet.length === 1) return { host, started: () => {} }   // `local` alone: nothing to rank, so nothing to count
  starting.set(host, (starting.get(host) ?? 0) + 1)
  let done = false
  const started = () => {
    if (done) return
    done = true
    const n = (starting.get(host) ?? 1) - 1
    if (n <= 0) starting.delete(host); else starting.set(host, n)
  }
  setTimeout(started, PENDING_BOUND_MS).unref()
  return { host, started }
}
