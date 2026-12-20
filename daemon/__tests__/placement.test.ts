// Which machine a new session starts on: the host that answers, has room, and has the most free memory once its starting sessions are counted.
import { expect, test } from 'bun:test'
import { PENDING_SPAWN_MB, REMOTE_LAUNCH_READY, choosePlacement, hostForSpawn, type PlacementHost } from '../../app/placement.js'
import { hosts, type DeclaredHost } from '../../infra/host/pool.js'
import { LOCAL_HOST, type HostName } from '../../shared/host-protocol.js'

const GB = 1024
const MINI2 = 'mini2' as HostName, MINI3 = 'mini3' as HostName
const h = (name: string, over: Partial<PlacementHost> = {}): PlacementHost => ({ name: name as HostName, sessions: 0, pending: 0, reachable: true, ...over })
const pick = (hosts: PlacementHost[], engine: 'claude' | 'codex' | 'agy' | 'omp' = 'claude') => choosePlacement({ engine, hosts, pendingSpawnMB: PENDING_SPAWN_MB })

test('three hosts with 40, 12 and 30 GB free and two starts pending on the first: the first has 36 GB left, still the most', () => {
  const fleet = [h('local', { freeRamMB: 40 * GB, pending: 2 }), h('mini2', { freeRamMB: 12 * GB }), h('mini3', { freeRamMB: 30 * GB })]
  expect(pick(fleet)).toEqual({ host: LOCAL_HOST })
  // Four more pending there leaves it 28 GB: mini3's 30 GB is now the most.
  expect(pick([{ ...fleet[0]!, pending: 6 }, fleet[1]!, fleet[2]!])).toEqual({ host: MINI3 })
})

test('Codex, agy and omp stay on local whatever the others have free', () => {
  const fleet = [h('local', { freeRamMB: 4 * GB }), h('mini2', { freeRamMB: 40 * GB })]
  for (const engine of ['codex', 'agy', 'omp'] as const) expect(pick(fleet, engine)).toEqual({ host: LOCAL_HOST })
  expect(pick(fleet)).toEqual({ host: MINI2 })
})

test('a host that does not answer, or is at max_sessions (counting its starting ones), is never picked', () => {
  expect(pick([h('local', { freeRamMB: 4 * GB }), h('mini2', { freeRamMB: 40 * GB, reachable: false })])).toEqual({ host: LOCAL_HOST })
  expect(pick([h('local', { freeRamMB: 4 * GB }), h('mini2', { freeRamMB: 40 * GB, sessions: 3, pending: 1, maxSessions: 4 })])).toEqual({ host: LOCAL_HOST })
})

test('a host that has not said its RAM competes only when none has, and then local is preferred', () => {
  expect(pick([h('local'), h('mini2', { freeRamMB: 3 * GB })])).toEqual({ host: MINI2 })
  expect(pick([h('mini2'), h('local')])).toEqual({ host: LOCAL_HOST })
  expect(pick([h('mini2'), h('mini3')])).toEqual({ host: MINI2 })
})

test('a host with little free memory is still chosen when it has the most: there is no memory floor', () => {
  expect(pick([h('local', { freeRamMB: 1 * GB })])).toEqual({ host: LOCAL_HOST })
  expect(pick([h('local', { freeRamMB: 1 * GB }), h('mini2', { freeRamMB: 1.5 * GB })])).toEqual({ host: MINI2 })
})

// Regression: a record naming a declared remote host (carried over by a revive, recovery or handoff) must not launch there while launch writes to the daemon's disk.
test('a session carried over from a remote host is refused while remote launch is not ready', () => {
  expect(REMOTE_LAUNCH_READY).toBe(false)
  expect(hostForSpawn({ carryOver: { host: MINI2 } } as never, 'claude')).toMatchObject({ refused: expect.stringContaining('remote launch is not ready') })
})

test('with no host configured it is local, and when no host answers or has a free session slot the answer is a refusal that names each', () => {
  expect(pick([h('local')])).toEqual({ host: LOCAL_HOST })
  const refused = pick([h('mini2', { reachable: false }), h('mini3', { sessions: 4, maxSessions: 4 })])
  expect(refused).toMatchObject({ refused: expect.stringContaining('mini2: not answering; mini3: at its 4 sessions') })
})

test('while remote launch is not ready, a spawn is placed on local even when a reachable remote has the most free memory', () => {
  const mini = { name: MINI2, bridgeEndpoint: '/x', maxSessions: 4, view: () => ({ liveness: () => 'alive' }), reading: () => ({ freeRamMB: 64 * GB }) } as unknown as DeclaredHost
  hosts.configure([mini])
  try {
    expect(REMOTE_LAUNCH_READY).toBe(false)
    const placed = hostForSpawn(undefined, 'claude')
    expect(placed).toMatchObject({ host: LOCAL_HOST })
    if ('started' in placed) placed.started()
  } finally { hosts.configure([]) }
})
