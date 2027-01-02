import { LOCAL_HOST, type HostName } from '../shared/host-protocol.js'
import { engineProfile, type EngineName } from '../shared/engines/index.js'
import { resolveEngineProgram } from '../engines/engine-program.js'
import { resolveEngine } from '../sessions/engine-instances.js'
import type { SpawnOpts } from '../sessions/registry.js'
import { registry } from '../sessions/registry.js'
import { hosts } from '../infra/host/pool.js'
import { occupancy } from '../sessions/session-reachability.js'

/** What a Claude session is assumed to take while it starts and no snapshot shows it yet (a session's own RSS is a few hundred MB; its tools and build take more). */
export const PENDING_SPAWN_MB = 2_048
/** A start that never answers stops counting against its host after this. */
export const PENDING_BOUND_MS = 2 * 60_000

/**
 * Placement picks across `local` and every connected remote host with a fresh snapshot (unconfined Claude sessions only).
 * Confined specialists, non-remote engines, and explicit `opts.host` pins stay on their required machine.
 */

/** One host as placement sees it. `freeRamMB` undefined: the host has not said. `sessions`: live records on it; `pending`: starts begun there that no snapshot shows yet. */
export type PlacementHost = { name: HostName; freeRamMB?: number; sessions: number; pending: number; maxSessions?: number; reachable: boolean }
export type Placement = { host: HostName } | { refused: string }

/**
 * Which machine a new session starts on. Pure: the caller (app/lifecycle/spawn.ts) acts on the answer.
 * Only an engine that `runsOnOtherHost` (Claude) goes to another machine; Codex, agy and omp stay on `local` (they hold a function or a local app server that cannot cross the wire).
 * A host is a candidate when it answers and is under its `max_sessions`. The most free RAM, less its pending starts, wins; a host that has not said its RAM competes only when none has, and then `local` is preferred. With `local` alone, `local`.
 */
export function choosePlacement(input: { engine: EngineName; hosts: readonly PlacementHost[]; pendingSpawnMB: number; confined?: boolean }): Placement {
  const { engine, hosts: all, pendingSpawnMB, confined } = input
  if (confined || !engineProfile(engine).runsOnOtherHost || all.every(h => h.name === LOCAL_HOST)) return { host: LOCAL_HOST }
  const room = (h: PlacementHost) => h.freeRamMB === undefined ? undefined : h.freeRamMB - h.pending * pendingSpawnMB
  const open = all.filter(h => h.reachable && (h.maxSessions === undefined || h.sessions + h.pending < h.maxSessions))
  const known = open.filter(h => room(h) !== undefined)
  const best = known.length > 0
    ? known.reduce((a, b) => (room(b)! > room(a)! ? b : a))
    : open.find(h => h.name === LOCAL_HOST) ?? open[0]
  if (best) return { host: best.name }
  const why = all.map(h => `${h.name}: ${!h.reachable ? 'not answering' : `at its ${h.maxSessions} sessions`}`)
  return { refused: `no machine has room for a new session (${why.join('; ')}). End a session, or retry when a host answers.` }
}

/** Starts begun and not yet answered, by host: one token each. */
const starting = new Map<HostName, Set<object>>()
/** How many starts on `name` have begun and not yet answered. */
export const pendingOn = (name: HostName): number => starting.get(name)?.size ?? 0

/** The hosts placement chooses among, each as the daemon last read it. */
function placementHosts(): PlacementHost[] {
  return hosts.all().map(({ name, host, maxSessions }) => {
    const reading = host.reading()
    return {
      name,
      // `local` answers by being the daemon; its RAM is read by the vitals tick.
      reachable: name === LOCAL_HOST || reading !== undefined,
      ...(reading?.freeRamMB !== undefined && { freeRamMB: reading.freeRamMB }),
      sessions: [...registry.values()].filter(s => hosts.nameOf(s) === name && occupancy(s) !== 'dead').length,
      pending: pendingOn(name),
      ...(maxSessions !== undefined && { maxSessions }),
    }
  })
}

/** The machine this spawn starts on, and the call that says its start has answered (idempotent; the bound ends it otherwise). Or the refusal's text. */
export type SpawnHost = { host: HostName; started: () => void } | { refused: string }

function trackPending(host: HostName): () => void {
  const token = {}
  const pending = starting.get(host) ?? new Set<object>()
  pending.add(token)
  starting.set(host, pending)
  const started = () => { pending.delete(token) }
  setTimeout(started, PENDING_BOUND_MS).unref()
  return started
}

/**
 * The machine a spawn runs on. A session that continues another (a revive, a recovery, a handoff: `carryOver`) stays on the machine its predecessor ran on, whether or not
 * that machine answers now, so it is never started a second time elsewhere. A fork starts where its parent's conversation is. An explicit `opts.cwd` without `opts.host`
 * names a local directory and stays on `local`. Anything else is placed.
 */
/** Single owner of remote-host engine eligibility refusal. */
export const remoteEngineRefusal = (host: HostName, engine: EngineName | undefined): string | undefined =>
  host !== LOCAL_HOST && !engineProfile(engine).runsOnOtherHost
    ? `${engineProfile(engine).label} runs only on ${LOCAL_HOST}; this session's work is on ${host}`
    : undefined

export type EngineRefusal = { readonly refusal: string; readonly transient?: true }

/** Local engine eligibility for spawn and handoff (installed binary + CLI compatibility); Web Settings uses engineProgramRefusal for subprocess-free presence checks. */
export const localEngineRefusal = (engine: EngineName | undefined, model?: string): EngineRefusal | undefined => {
  const program = resolveEngineProgram(engine, model)
  if (!program) return undefined
  if ('refusal' in program) return { refusal: program.refusal }
  return resolveEngine(engine).preflight?.(program)
}

/** Single owner of `(host, engine, model)` eligibility (remote refusal, or local binary + CLI compatibility on `local`). */
export const hostEngineRefusal = (host: HostName, engine: EngineName | undefined, model?: string): EngineRefusal | undefined => {
  const remote = remoteEngineRefusal(host, engine)
  if (remote) return { refusal: remote }
  return host === LOCAL_HOST ? localEngineRefusal(engine, model) : undefined
}

/** Single owner of handoff successor eligibility across `handoff` command and `handOff()`. */
export const successorEligibilityRefusal = (host: HostName, engine: EngineName | undefined, model?: string): string | undefined =>
  hostEngineRefusal(host, engine, model)?.refusal

/** The machine these options leave no choice about, or undefined when placement picks one. */
export function pinnedHost(opts: SpawnOpts | undefined): HostName | undefined {
  const parent = opts?.forkFrom ? registry.findByName(opts.forkFrom.parentName) : undefined
  return opts?.host ?? opts?.carryOver?.host ?? (parent && hosts.nameOf(parent)) ?? (opts?.cwd ? LOCAL_HOST : undefined)
}

export function hostForSpawn(opts: SpawnOpts | undefined, engine: EngineName, confined = false): SpawnHost {
  const stays = pinnedHost(opts)
  if (stays) {
    if (confined && stays !== LOCAL_HOST) return { refused: `confined specialists run only on ${LOCAL_HOST}; this session's work is on ${stays}` }
    // Only Claude's session can live on another machine, and a handoff may change the engine: it cannot take its work elsewhere.
    const engineRefusal = remoteEngineRefusal(stays, engine)
    if (engineRefusal) return { refused: engineRefusal }
    if (stays !== LOCAL_HOST && hosts.of({ host: stays }).reading() === undefined) {
      return { refused: `host ${stays} is not answering; cannot start a session there` }
    }
    return { host: stays, started: trackPending(stays) }
  }
  const placed = choosePlacement({ engine, hosts: placementHosts(), pendingSpawnMB: PENDING_SPAWN_MB, confined })
  if ('refused' in placed) return placed
  return { host: placed.host, started: trackPending(placed.host) }
}
