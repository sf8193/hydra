// sampleCpu logic over synthetic process snapshots and fake clock (fast, deterministic), plus one real psAll() smoke check on this machine.

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, setSystemTime } from 'bun:test'
import { mkdirSync, writeFileSync, rmSync } from 'fs'
import { join } from 'path'
import { sampleCpu, getCpuVitals, _setSpinThresholdForTesting } from '../../sessions/cpu-watch.js'
import { psAll } from '../../infra/vitals-snapshot.js'
import type { ProcStat } from '../../infra/cpu-spin.js'
import { STATE_DIR, gateway } from '../../infra/config.js'
import { setHydra } from './test-hydra.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { bridgeLifePath } from '../../shared/bridge-life.js'
import type { SessionInfo } from '../../sessions/registry.js'
import { fakeAdapter } from './test-harness.js'

const PRESSURE = { load1: 1, cores: 10 }
const BASE = 1_760_000_000_000
const CLAUDE_PID = 200
const BRIDGE_PID = 300
const LAUNCHER_PID = 250
const ORPHAN_PID = 400
const DEAD_LAUNCHER_PID = 999
const PANE = { pid: CLAUDE_PID }
const LOW_THRESHOLD = 10

let now = BASE
let bridgeCpu = 0
let dms: string[] = []
let origSendDM: any
const records: string[] = []

function session(id: string, live: 'idle' | 'working' = 'idle'): SessionInfo {
  return {
    sessionId: id, topic: 'topic', threadId: `thread-${id}`, createdAt: 0, lastActive: 0,
    tmuxName: `hydra-cpu-${id}`, listening: false, engine: 'claude', sessionType: 'thread_owner',
    adapter: fakeAdapter({ turn: () => ({ live, activityAt: null, confirmedComplete: false, answer: () => null }) }),
  } as unknown as SessionInfo
}

function record(sessionId: string, pid: number, ppid: number, ts: number): void {
  const path = bridgeLifePath(STATE_DIR, sessionId, pid)
  mkdirSync(join(STATE_DIR, 'bridge-life'), { recursive: true })
  writeFileSync(path, JSON.stringify({ ev: 'start', ts, pid, ppid, sessionId }) + '\n' + JSON.stringify({ ev: 'wake', ts: ts + 1, gapMs: 1 }) + '\n')
  records.push(path)
}

function makeSnap(opts: { bridgePpid?: number; includeBridge?: boolean; orphan?: boolean; claudeCpu?: number } = {}): Map<number, ProcStat> {
  const elapsedSec = Math.floor((now - BASE) / 1000) + 10
  const map = new Map<number, ProcStat>()
  map.set(CLAUDE_PID, { ppid: 1, elapsedSec, cpuSec: opts.claudeCpu ?? 0, comm: 'claude' })
  map.set(LAUNCHER_PID, { ppid: CLAUDE_PID, elapsedSec, cpuSec: 0, comm: 'bun' })
  if (opts.includeBridge !== false) {
    map.set(BRIDGE_PID, { ppid: opts.bridgePpid ?? LAUNCHER_PID, elapsedSec, cpuSec: bridgeCpu, comm: 'bun' })
  }
  if (opts.orphan) {
    map.set(ORPHAN_PID, { ppid: 1, elapsedSec, cpuSec: bridgeCpu, comm: 'bun' })
  }
  return map
}

const advance = (ms = 10_000, cpuDeltaSec = 10) => {
  now += ms
  bridgeCpu += cpuDeltaSec
  setSystemTime(now)
}

beforeAll(() => {
  _setSpinThresholdForTesting(LOW_THRESHOLD)
  origSendDM = gateway.sendDM
  ;(gateway as any).sendDM = async (_u: string, text: string) => { dms.push(text); return { id: 'm', channelId: 'dm' } }
  setHydra({ operators: ['U-op'] })
})

afterAll(() => {
  _setSpinThresholdForTesting(undefined)
  ;(gateway as any).sendDM = origSendDM
  _setHydraConfigForTesting(undefined)
  setSystemTime()
})

beforeEach(() => {
  now = BASE
  bridgeCpu = 0
  setSystemTime(now)
})

afterEach(async () => {
  for (const p of records.splice(0)) rmSync(p, { force: true })
  await sampleCpu(makeSnap({ includeBridge: false }), [], () => undefined, PRESSURE) // forget every session and orphan between cases
  dms = []
  setSystemTime()
})

describe('sampleCpu', () => {
  test('an idle session whose bridge spins is classified from the third sample on and alerted once', async () => {
    const s = session('spin-1')
    record(s.sessionId, BRIDGE_PID, LAUNCHER_PID, BASE - 10_000)
    const s0 = (await sampleCpu(makeSnap(), [s], () => PANE, PRESSURE)).sessions.get(s.sessionId)!
    advance(10_000, 10)
    const s1 = (await sampleCpu(makeSnap(), [s], () => PANE, PRESSURE)).sessions.get(s.sessionId)!
    advance(10_000, 10)
    const s2 = (await sampleCpu(makeSnap(), [s], () => PANE, PRESSURE)).sessions.get(s.sessionId)!
    expect(s0.bridgePid).toBe(BRIDGE_PID)
    expect(s0.claudePid).toBe(CLAUDE_PID)
    expect(s0.bridgePct).toBeUndefined()   // first reading has no percentage
    expect(s1.spinning).toBeNull()         // one hot sample is not enough
    expect(s2.spinning).toBe('bridge')
    expect(getCpuVitals(s.sessionId)?.spinning).toBe('bridge')
    advance(10_000, 10)
    await sampleCpu(makeSnap(), [s], () => PANE, PRESSURE)
    expect(dms.length).toBe(1)
    expect(dms[0]).toContain('1 idle process is spinning')
    expect(dms[0]).toContain(`bridge pid ${BRIDGE_PID}`)
  })

  test('main (byte) is sampled from its `main` records, though it has no registry record, and alerted by name', async () => {
    record('main', BRIDGE_PID, LAUNCHER_PID, BASE - 10_000)
    const main = { tmuxName: 'hydra-cpu-byte', pid: CLAUDE_PID }
    await sampleCpu(makeSnap(), [], () => undefined, PRESSURE, main)
    advance(10_000, 10)
    await sampleCpu(makeSnap(), [], () => undefined, PRESSURE, main)
    advance(10_000, 10)
    const sample = await sampleCpu(makeSnap(), [], () => undefined, PRESSURE, main)
    expect(sample.main).toMatchObject({ bridgePid: BRIDGE_PID, spinning: 'bridge' })
    expect(sample.orphans).toEqual([])
    expect(dms.length).toBe(1)
    expect(dms[0]).toContain('`hydra-cpu-byte (main)`')
  })

  test('a tick with no snapshot (ps failed) yields no readings', async () => {
    const s = session('spin-8')
    record(s.sessionId, BRIDGE_PID, LAUNCHER_PID, BASE - 10_000)
    await sampleCpu(makeSnap(), [s], () => PANE, PRESSURE)
    advance(10_000, 10)
    await sampleCpu(makeSnap(), [s], () => PANE, PRESSURE)
    advance(10_000, 10)
    const v = (await sampleCpu(makeSnap(), [s], () => PANE, PRESSURE)).sessions.get(s.sessionId)
    expect(v!.spinning).toBe('bridge')
    expect((await sampleCpu(undefined, [s], () => PANE, PRESSURE)).sessions.size).toBe(0)
  })

  test('a working session is not spinning, however hot its bridge', async () => {
    const s = session('spin-2', 'working')
    record(s.sessionId, BRIDGE_PID, LAUNCHER_PID, BASE - 10_000)
    await sampleCpu(makeSnap(), [s], () => PANE, PRESSURE)
    advance(10_000, 10)
    await sampleCpu(makeSnap(), [s], () => PANE, PRESSURE)
    advance(10_000, 10)
    const last = (await sampleCpu(makeSnap(), [s], () => PANE, PRESSURE)).sessions.get(s.sessionId)!
    expect(last.bridgePct!).toBeGreaterThanOrEqual(LOW_THRESHOLD)
    expect(last.spinning).toBeNull()
    expect(dms.length).toBe(0)
  })

  test('a record older than its pid (recycled pid) is neither the bridge nor an orphan', async () => {
    const s = session('spin-3')
    record(s.sessionId, BRIDGE_PID, LAUNCHER_PID, BASE - 86_400_000)
    const sample = await sampleCpu(makeSnap(), [s], () => PANE, PRESSURE)
    expect(sample.sessions.get(s.sessionId)!.bridgePid).toBeUndefined()
    expect(sample.orphans).toEqual([])
  })

  test('a live bridge whose launcher still runs is not an orphan, even with no session (the main bridge)', async () => {
    record('main-123', BRIDGE_PID, LAUNCHER_PID, BASE - 10_000)
    expect((await sampleCpu(makeSnap(), [], () => undefined, PRESSURE)).orphans).toEqual([])
  })

  test('a reparented bridge spinning with no launcher is alerted as an orphan', async () => {
    record('gone-session', ORPHAN_PID, DEAD_LAUNCHER_PID, BASE - 10_000)
    await sampleCpu(makeSnap({ includeBridge: false, orphan: true }), [], () => undefined, PRESSURE)
    advance(10_000, 10)
    await sampleCpu(makeSnap({ includeBridge: false, orphan: true }), [], () => undefined, PRESSURE)
    advance(10_000, 10)
    const sample = await sampleCpu(makeSnap({ includeBridge: false, orphan: true }), [], () => undefined, PRESSURE)
    expect(sample.orphans).toEqual([expect.objectContaining({ pid: ORPHAN_PID, key: 'gone-session', spinning: true })])
    expect(dms.length).toBe(1)
    expect(dms[0]).toContain(`orphan bridge pid ${ORPHAN_PID}`)
  })

  test('with no bridge record the pane\'s first child is sampled as Claude', async () => {
    const s = session('spin-4')
    await sampleCpu(makeSnap({ includeBridge: false, claudeCpu: 0 }), [s], () => PANE, PRESSURE)
    advance(10_000, 0)
    const v = (await sampleCpu(makeSnap({ includeBridge: false, claudeCpu: 1 }), [s], () => PANE, PRESSURE)).sessions.get(s.sessionId)!
    expect(v.claudePid).toBe(CLAUDE_PID)
    expect(v.claudePct).toBeGreaterThanOrEqual(0)
    expect(v.bridgePid).toBeUndefined()
  })

  test('a failed pane lookup keeps last tick\'s Claude', async () => {
    const s = session('spin-5')
    await sampleCpu(makeSnap({ includeBridge: false }), [s], () => PANE, PRESSURE)
    expect((await sampleCpu(makeSnap({ includeBridge: false }), [s], () => undefined, PRESSURE)).sessions.get(s.sessionId)!.claudePid).toBe(CLAUDE_PID)
  })

  test('a half-written record is picked up once its start line lands', async () => {
    const s = session('spin-6')
    const path = bridgeLifePath(STATE_DIR, s.sessionId, BRIDGE_PID)
    mkdirSync(join(STATE_DIR, 'bridge-life'), { recursive: true })
    writeFileSync(path, '')
    records.push(path)
    expect((await sampleCpu(makeSnap(), [s], () => PANE, PRESSURE)).sessions.get(s.sessionId)!.bridgePid).toBeUndefined()
    writeFileSync(path, JSON.stringify({ ev: 'start', ts: BASE - 10_000, pid: BRIDGE_PID, ppid: LAUNCHER_PID, sessionId: s.sessionId }) + '\n')
    expect((await sampleCpu(makeSnap(), [s], () => PANE, PRESSURE)).sessions.get(s.sessionId)!.bridgePid).toBe(BRIDGE_PID)
  })

  test('a session no longer live is dropped from the readings', async () => {
    const s = session('spin-7')
    await sampleCpu(makeSnap({ includeBridge: false }), [s], () => PANE, PRESSURE)
    expect(getCpuVitals(s.sessionId)).toBeDefined()
    await sampleCpu(makeSnap({ includeBridge: false }), [], () => undefined, PRESSURE)
    expect(getCpuVitals(s.sessionId)).toBeUndefined()
  })

  test('psAll reads this machine and returns this process with valid cpu and elapsed seconds', async () => {
    setSystemTime()
    const all = await psAll()
    const self = all?.get(process.pid)
    expect(self).toBeDefined()
    expect(self!.ppid).toBe(process.ppid)
    expect(self!.cpuSec).toBeGreaterThanOrEqual(0)
    expect(self!.elapsedSec).toBeGreaterThanOrEqual(0)
  })
})
