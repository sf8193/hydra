// A specialist's session answers to nobody. A session that opens a placeholder thread for a specialist is the thread's parent while it is
// the only one there; once the specialist fills the thread, its record must not keep that parent, or /home shows the specialist as a child
// of whoever opened the thread. (That it then owes no report, and its thread names no spawner, is held in spawn-into-ended-thread.test.ts.)
// The one place is reviveThread, which every fill goes through.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { registry, threadRegistry, type SessionInfo, type ThreadMetadata } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { _setRecoveryDeps, _resetRecoveryDeps, reviveThreadForDelivery } from '../../app/recovery.js'
import { _resetBackoff } from '../../infra/recovery-backoff.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { fakeAdapter } from './test-harness.js'
import { ensureSpecialist, specialistDeps } from '../../app/specialist-deliver.js'
import { setSpecialistThread } from '../../sessions/specialists.js'
import type { HydraConfig, Specialist } from '../../config/types.js'

process.stderr.write = (() => true) as any

let n = 0
const ids: string[] = []
const threads: string[] = []
const realDeps = { ...specialistDeps }
let spawns: Array<{ opts: Record<string, any> }> = []

function configure(name: string) {
  _setHydraConfigForTesting({
    operator: 'op', connectors: {}, gateways: {}, slackApps: {}, places: {}, schedules: {}, rules: [],
    people: { op: { id: 'op', addresses: ['discord:100000000000000001'], roles: [], name: 'op' } },
    specialists: { [name]: { id: name, workdir: '/srv/ops', kickoff: 'be the helper', homePlace: '555', reachableBy: ['people'], sessions: 'shared', maxSessions: 20, renamedFrom: [], restricted: false, handoffProtocol: 'letter', handoffAtPct: 25, ...({} as Partial<Specialist>) } as Specialist },
  } as unknown as HydraConfig)
}

/** A live record of the session that spawned the placeholder. */
function spawner(): SessionInfo {
  const sessionId = `tk-par-${++n}`
  ids.push(sessionId)
  const info = { sessionId, tmuxName: `par${n}`, threadId: `tk-par-thread-${n}`, topic: 'pm', engine: 'claude', createdAt: Date.now(), lastActive: Date.now(), sessionType: 'thread_owner', adapter: fakeAdapter({ liveness: () => 'alive' }) } as SessionInfo
  registry.set(sessionId, info)
  return info
}

/** A thread whose only session ended: the placeholder `parent` spawned, answering to it, with `reportOwedSince` on it. */
function placeholderThread(thread: string, parent: SessionInfo): void {
  threads.push(thread)
  threadRegistry.set(thread, {
    threadId: thread, topic: 'Placeholder thread', respawnCount: 0, createdAt: Date.now(), lastActive: Date.now(), totalMessages: 1,
    sessionHistory: [{ sessionId: `tk-gone-${n}`, tmuxName: 'placeholder', originType: 'spawn', originFrom: parent.tmuxName, parentId: parent.sessionId, engine: 'claude', startedAt: Date.now() - 5000, endedAt: Date.now() - 1000, messageCount: 1 }],
  } as ThreadMetadata)
}

async function spawn(_topic: string, _chat: unknown, _msg: unknown, opts: Record<string, any>) {
  spawns.push({ opts })
  const sessionId = `tk-new-${++n}`
  ids.push(sessionId)
  const info = { sessionId, tmuxName: opts.name ?? 'unnamed', threadId: opts.existingThreadId, topic: 't', engine: 'claude', createdAt: Date.now(), lastActive: Date.now(), sessionType: 'thread_owner', adapter: fakeAdapter({ liveness: () => 'alive' }) } as SessionInfo
  registry.set(sessionId, info)
  registry.threadToSession.set(opts.existingThreadId, sessionId)
  return { name: info.tmuxName, sessionId, threadId: info.threadId, url: '' }
}

beforeEach(() => {
  spawns = []
  specialistDeps.threadExists = async () => true
  _setRecoveryDeps({
    tryResume: (async () => null) as any,
    doSpawnSession: spawn as any,
    tryRespawn: ((threadId: string, topic: string, resurrectFrom: string | undefined, model: string | undefined, extra: any) =>
      spawn(topic, undefined, undefined, { ...extra, existingThreadId: threadId, resurrectFrom, model })) as any,
  })
})

afterEach(() => {
  Object.assign(specialistDeps, realDeps)
  _resetRecoveryDeps()
  _resetBackoff()
  _setHydraConfigForTesting(undefined)
  for (const s of ids.splice(0)) { registry.delete(s); transport.bridges.delete(s) }
  for (const t of threads.splice(0)) { registry.threadToSession.delete(t); threadRegistry.threads.delete(t) }
})

// Guards: the specialist's record keeping the parent of the placeholder it took over (the entry's parent was carried onto every tier).
test('a specialist that fills a thread a session spawned answers to nobody: no parent', async () => {
  const name = `tk-ops-${++n}`
  configure(name)
  const parent = spawner()
  placeholderThread('tk-thread-1', parent)
  setSpecialistThread(name, 'tk-thread-1')

  const { info, spawned } = await ensureSpecialist(name)

  expect(spawned).toBe(true)
  expect(info.threadId).toBe('tk-thread-1')
  expect(spawns).toHaveLength(1)
  const carry = spawns[0]!.opts.carryOver
  expect(carry.parentId).toBeNull()
  expect(spawns[0]!.opts).toMatchObject({ specialist: name })
})

// The control: the same history entry on a thread no specialist fills still gives its parent to the session that continues it.
test('a thread that is no specialist\'s keeps the parent its history entry names', async () => {
  const parent = spawner()
  placeholderThread('tk-thread-2', parent)

  const r = await reviveThreadForDelivery('tk-thread-2', 'test')

  expect(r.ok).toBe(true)
  expect(spawns).toHaveLength(1)
  expect(spawns[0]!.opts.carryOver.parentId).toBe(parent.sessionId)
})
