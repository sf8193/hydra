// Step 4 regression tests: fast remote bridge race, confined placement, critic co-location,
// host persistence (history / predecessor / protocol runs), remote fork tasks, remote worktree
// path normalization, deferred remote guest kills, and host-scoped boot recovery.
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test'
import { EventEmitter } from 'events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { cancelWaitingRun, startProtocolRun } from '../../app/protocol-runner.js'
import { __test as bridgeServerTest } from '../../app/bridge-server.js'
import { drainPendingRemoteGuestKills, observeHosts, setHostRecoveryHandler, stopHosts } from '../../app/host-fleet.js'
import { predecessorOf } from '../../app/lifecycle/channel.js'
import { recordAndAnnounceSpawn } from '../../app/lifecycle/spawn-stages.js'
import { prepareSpawnWorkspace, type WorkspaceParams } from '../../app/lifecycle/spawn-workspace.js'
import { choosePlacement, hostForSpawn, PENDING_SPAWN_MB } from '../../app/placement.js'
import { snapshotRun } from '../../app/protocol/persist.js'
import { resumeRuns, resumeWaitingRunsForHost } from '../../app/protocol/resume.js'
import { spawnRole } from '../../app/protocol/spawn-role.js'
import { runnerLifecycle, runs, sessionToRun, threadToRun, waitingRuns, type ProtocolRun } from '../../app/protocol/state.js'
import { onRunDisconnect, type resumeParticipant } from '../../app/protocol/transitions.js'
import { _resetRecoveryDeps, _setRecoveryDeps, autoRecoverAfterBoot, autoRecoverHost, bootHandledHosts } from '../../app/recovery.js'
import { sessionsUsing, worktreeSuccession } from '../../app/session-worktrees.js'
import { forkDeps, forkFrom } from '../../app/web-fork.js'
import { ClaudeEngine } from '../../engines/claude-engine.js'
import { gateway, STATE_DIR } from '../../infra/config.js'
import { on } from '../../infra/event-bus.js'
import { hosts, type DeclaredHost } from '../../infra/host/pool.js'
import reviewProto from '../../protocols/review.js'
import { transport, type BridgeConn } from '../../sessions/bridge-transport.js'
import { clearPendingSessionToken, issueSessionToken, notePendingSessionToken } from '../../sessions/cli-caller.js'
import { engines } from '../../sessions/engine-instances.js'
import { dispatchDisconnect, isProtocolParticipant, isThreadOccupied } from '../../sessions/protocol-registry.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { keepGuest, removeRunRecord, RUN_FILE_VERSION, takePendingRemoteGuestKills, writeRunRecord } from '../../sessions/run-store.js'
import { getToolsForSession, isToolAllowed, noteDeclaredRestrictions, predecessorAsker } from '../../sessions/tool-surface.js'
import { LOCAL_HOST, type HostName } from '../../shared/host-protocol.js'
import { decodeRpcRequest, decodeRpcValue } from '../../shared/host-wire.js'
import { nowMs } from '../../shared/clock.js'
import './arm-gate.js'

const MINI = 'mini-s4' as HostName
const OTHER = 'mini-s4b' as HostName

// Checked by tsc: a caller that could leave `host` out would start a remote session on this machine without a word.
const _HOST_REQUIRED: [
  {} extends Pick<WorkspaceParams, 'host'> ? false : true,
  Parameters<typeof resumeParticipant>['length'] extends 5 ? true : false,
] = [true, true]
void _HOST_REQUIRED

function fakeConn(sourceHost: HostName): BridgeConn {
  const ee = new EventEmitter()
  const sock = Object.assign(ee, {
    destroyed: false,
    writableEnded: false,
    write: () => true,
    end() { this.writableEnded = true; ee.emit('end') },
    destroy() { this.destroyed = true; ee.emit('end') },
  })
  return { sessionId: '', socket: sock as never, buf: '', sourceHost }
}

function seedSession(id: string, over: Partial<SessionInfo> = {}): SessionInfo {
  const info = {
    sessionId: id,
    tmuxName: `${id}-tmux`,
    threadId: `${id}-thread`,
    topic: 'test',
    engine: 'claude',
    adapter: engines.claude,
    sessionType: 'thread_owner',
    createdAt: nowMs(),
    lastActive: nowMs(),
    listening: false,
    ...over,
  } as unknown as SessionInfo
  registry.set(id, info)
  return info
}

function cleanState(ids: string[], threads: string[], runIds: string[] = []): void {
  for (const id of ids) {
    registry.delete(id)
    transport.bridges.delete(id)
    clearPendingSessionToken(id)
    sessionToRun.delete(id)
  }
  for (const th of threads) {
    threadRegistry.threads.delete(th)
    threadToRun.delete(th)
  }
  for (const rid of runIds) {
    runs.delete(rid)
    removeRunRecord(rid)
  }
}

afterEach(() => {
  hosts.configure([])
  stopHosts()
  _resetRecoveryDeps()
  takePendingRemoteGuestKills(MINI)
  takePendingRemoteGuestKills(OTHER)
})

describe('Step 4: placement & fast remote bridge race', () => {
  // Guards: confined specialists spilling onto a remote host with more RAM, or explicit host pins being ignored.
  test('confined placement stays local; explicit opts.host pins and refuses non-remote engines on remote owners', () => {
    const fleet = [
      { name: LOCAL_HOST, freeRamMB: 1024, sessions: 0, pending: 0, reachable: true },
      { name: MINI, freeRamMB: 64 * 1024, sessions: 0, pending: 0, reachable: true },
    ]
    expect(choosePlacement({ engine: 'claude', hosts: fleet, pendingSpawnMB: PENDING_SPAWN_MB })).toEqual({ host: MINI })
    expect(choosePlacement({ engine: 'claude', hosts: fleet, pendingSpawnMB: PENDING_SPAWN_MB, confined: true })).toEqual({ host: LOCAL_HOST })

    const remote = { name: MINI, bridgeEndpoint: '/s', view: () => ({ liveness: () => 'alive' }), reading: () => ({ freeRamMB: 4096 }), cachedSnapshot: () => undefined } as unknown as DeclaredHost
    hosts.configure([remote])
    const pinned = hostForSpawn({ host: MINI }, 'claude')
    expect(pinned).toMatchObject({ host: MINI })
    if ('started' in pinned) pinned.started()
    const localPinned = hostForSpawn({ cwd: '/local/workdir' }, 'claude')
    expect(localPinned).toMatchObject({ host: LOCAL_HOST })
    if ('started' in localPinned) localPinned.started()
    expect(hostForSpawn({ host: MINI }, 'claude', true)).toMatchObject({ refused: expect.stringContaining('confined specialists run only on local') })
    expect(hostForSpawn({ host: MINI }, 'codex')).toMatchObject({ refused: expect.stringContaining('runs only on local') })
  })

  // Guards: fast remote bridge connecting before registry.set() being rejected as unknown OR double-emitting session:bridge-registered.
  test('fast remote bridge authenticates against pendingSession and flushes bridge-registered exactly once', () => {
    const sid = 's4-fast-1'
    const th = 's4-fast-thread-1'
    const { token, hash } = issueSessionToken()
    const events: string[] = []
    const off = on('session:bridge-registered', e => { if (e.sessionId === sid) events.push(e.threadId) }, 'test-fast-bridge')
    notePendingSessionToken(sid, hash, MINI)
    transport.messageQueues.set(sid, [{ type: 'notification', content: 'held' }])
    try {
      const wrongHost = fakeConn(OTHER)
      bridgeServerTest!.handleBridgeMessage(wrongHost, JSON.stringify({ type: 'register', sessionId: sid, sessionToken: token }))
      expect(wrongHost.socket.destroyed).toBe(true)
      expect(transport.get(sid)).toBeUndefined()

      // Pending sessions must get zero tools and must not flush queued messages before registry.set() / Stage 5, even when declaring restrictions.
      noteDeclaredRestrictions(sid, { restricted: true, writeConfined: true } as never)
      expect(getToolsForSession(sid)).toEqual([])
      expect(isToolAllowed(sid, 'spawn_session')).toBe(false)
      expect(isToolAllowed(sid, 'reply')).toBe(false)

      const rightConn = fakeConn(MINI)
      bridgeServerTest!.handleBridgeMessage(rightConn, JSON.stringify({ type: 'register', sessionId: sid, sessionToken: token, claudeSessionId: 'cl-early-1' }))
      // Reconnect without claudeSessionId must preserve the earlier ID.
      bridgeServerTest!.handleBridgeMessage(rightConn, JSON.stringify({ type: 'register', sessionId: sid, sessionToken: token }))
      expect(rightConn.socket.destroyed).toBe(false)
      expect(transport.get(sid)).toBe(rightConn)
      expect(transport.messageQueues.get(sid)?.length).toBe(1)
      expect(events).toEqual([])

      seedSession(sid, { threadId: th, host: MINI, sessionTokenHash: hash, bridgeToken: true, createdAt: nowMs() - 120_000 })
      clearPendingSessionToken(sid)
      // It reconnects while Stage 5 still checks the launch: recorded by now, but not yet to be flushed or told of.
      const again = fakeConn(MINI)
      bridgeServerTest!.handleBridgeMessage(again, JSON.stringify({ type: 'register', sessionId: sid, sessionToken: token }))
      expect(transport.get(sid)).toBe(again)
      expect(events).toEqual([])
      expect(transport.messageQueues.get(sid)?.length).toBe(1)
      recordAndAnnounceSpawn({
        sessionId: sid, tmuxName: `${sid}-tmux`, topic: 't', engine: 'claude', adapter: engines.claude,
        launched: { provider: 'claude', model: 'claude-sonnet-4-6', identity: {} },
        url: '', originType: 'spawn', isJoin: false, armFirstReply: false, quiet: true,
        thread: { threadId: th, hydraMadeThread: false, ownerSpawnsInto: false, respawnCount: 0, resumeCount: 0 },
        carry: { actingRecords: [] },
        opts: { quiet: true },
      } as never)
      expect(events).toEqual([th])
      expect(registry.get(sid)?.claudeSessionId).toBe('cl-early-1')
      expect(threadRegistry.get(th)?.sessionHistory.at(-1)?.claudeSessionId).toBe('cl-early-1')
      expect(threadRegistry.get(th)?.sessionHistory.at(-1)?.host).toBe(MINI)
      expect(transport.messageQueues.get(sid)?.length ?? 0).toBe(0)

      // Calling recordAndAnnounceSpawn again after flush must not double-emit.
      recordAndAnnounceSpawn({
        sessionId: sid, tmuxName: `${sid}-tmux`, topic: 't', engine: 'claude', adapter: engines.claude,
        launched: { provider: 'claude', model: 'claude-sonnet-4-6', identity: {} },
        url: '', originType: 'spawn', isJoin: false, armFirstReply: false,
        thread: { threadId: th, hydraMadeThread: false, ownerSpawnsInto: false, respawnCount: 0, resumeCount: 0 },
        carry: { actingRecords: [] },
        opts: { quiet: true },
      } as never)
      expect(events).toEqual([th])
    } finally {
      off()
      cleanState([sid], [th])
    }
  })
})

describe('Step 4: host persistence & critic co-location', () => {
  // Guards: ThreadSessionEntry dropping host at close, Predecessor dropping host, or ask_fork hitting hosts.local for a remote predecessor.
  test('persists host on history entry and predecessor, and routes ask_fork to predecessor.host', async () => {
    const sid = 's4-hist-1'
    const th = 's4-hist-th-1'
    const askCalls: unknown[] = []
    const remote = {
      name: MINI,
      bridgeEndpoint: '/s',
      view: () => ({ liveness: () => 'alive' }),
      reading: () => ({ freeRamMB: 4096 }),
      cachedSnapshot: () => undefined,
      runTask: async (task: unknown) => { askCalls.push(task); return { ok: true, text: 'from-remote' } },
    } as unknown as DeclaredHost
    hosts.configure([remote])

    const info = seedSession(sid, {
      threadId: th, host: MINI, claudeSessionId: 'cl-remote-1', launchCwd: '/remote/work',
      sessionMetadata: { role: 'worker', tools: [], model: 'claude-sonnet-4-6', cwd: '/remote/work', platform: 'web' },
    })
    threadRegistry.recordSpawn(th, {
      topic: 't', respawnCount: 0, sessionId: sid, tmuxName: info.tmuxName,
      originType: 'spawn', model: 'claude-sonnet-4-6', engine: 'claude', label: undefined, continuesThread: false,
    })
    try {
      threadRegistry.closeHistoryEntry(th, info, 'killed by hydra')
      expect(threadRegistry.get(th)?.sessionHistory.at(-1)?.host).toBe(MINI)

      const pred = predecessorOf(info)
      expect(pred).toMatchObject({ host: MINI, cwd: '/remote/work' })

      const asker = predecessorAsker({ engine: 'claude', predecessor: pred })
      expect(await asker!('what happened?', 5_000)).toBe('from-remote')
      expect(askCalls).toEqual([{ kind: 'ask_fork', claudeSessionId: 'cl-remote-1', cwd: '/remote/work', question: 'what happened?', model: 'claude-sonnet-4-6', timeoutMs: 5_000 }])

      const direct = await new ClaudeEngine(transport).askFork({ ...pred!.fork, host: pred!.host }, pred!.cwd, 'hi', 5_000)
      expect(direct).toBe('from-remote')
    } finally {
      cleanState([sid], [th])
    }
  })

  // Guards: protocol critic spawning on a different machine than its owner, or resumed guest losing its persisted host.
  test('spawnRole pins guest to owner.host and snapshotRun + resumeRuns persist and forward participant host', async () => {
    const ownerId = 's4-owner-1'
    const guestId = 's4-guest-1'
    const runId = '00000000-0000-4000-8000-000000000044'
    const th = 's4-proto-th-1'
    const spawned: Array<Record<string, unknown>> = []
    const origSpawn = runnerLifecycle.doSpawnSession
    const origWait = runnerLifecycle.waitForBridge
    runnerLifecycle.doSpawnSession = (async (_t, _c, _m, opts) => {
      spawned.push((opts ?? {}) as Record<string, unknown>)
      const sid = guestId
      seedSession(sid, { threadId: th, sessionType: 'thread_guest', host: opts?.host })
      return { name: 'critic', sessionId: sid, threadId: th, url: '' }
    }) as typeof runnerLifecycle.doSpawnSession
    runnerLifecycle.waitForBridge = async () => true
    try {
      seedSession(ownerId, { threadId: th, host: MINI })
      const run = {
        id: runId, protocol: reviewProto, threadId: th, ownerSessionId: ownerId,
        phase: 'critic_turn', currentRound: 1, rounds: 1, startedAt: nowMs(),
        params: {}, participants: new Map([['owner', ownerId]]), sessionToRole: new Map([[ownerId, 'owner']]),
        protocolChildren: new Map(), _extensions: 0, _phaseStartedAt: nowMs(), _begun: true,
        disconnectTimers: new Map(), decisions: [], strike: false, messageIds: [], statusHistory: [],
      } as ProtocolRun
      await spawnRole(run, 'critic', {})
      expect(spawned[0]?.host).toBe(MINI)

      const rec = snapshotRun(run)
      expect(rec.participants.find(p => p.role === 'critic')?.host).toBe(MINI)

      // Simulate restart where owner is alive on MINI and guest is gone — resumeRuns must forward host: MINI.
      registry.delete(guestId)
      spawned.length = 0
      writeRunRecord({
        ...rec,
        v: RUN_FILE_VERSION,
        participants: [
          { role: 'owner', sessionId: ownerId, host: MINI },
          { role: 'critic', sessionId: guestId, claudeSessionId: 'cl-critic-1', host: MINI },
        ],
      })
      // Keep guest marked heldAtBoot via keepGuest with remote host (queues orphan kill only if unclaimed; claimed stays).
      expect(keepGuest({ sessionId: guestId, tmuxName: `${guestId}-tmux`, claudeSessionId: 'cl-critic-1', host: MINI }, false)).toBe(true)
      const origSend = (gateway as any).send
      ;(gateway as any).send = async () => ({ id: 'm' })
      try {
        // While MINI cannot say what runs there (connected, but its tmux did not answer), resumeRuns defers instead of failing/cancelling the run.
        hosts.configure([{ name: MINI, bridgeEndpoint: '/s', view: () => ({ liveness: () => 'unreachable' }), reading: () => ({}), cachedSnapshot: () => undefined } as unknown as DeclaredHost])
        await resumeRuns()
        expect(spawned).toEqual([])
        // Its thread stays taken while it waits: a second run there would end this one when the host returns.
        await expect(startProtocolRun(reviewProto, th, ownerId, {})).rejects.toThrow('already running')
        // `destroy`, `pause`, a new spike and the cancel command all ask this first.
        expect(isThreadOccupied(th)).toBe('review')
        // Its owner is the run's still, not to be disowned or relaunched under a new id; but its death is not the run's to handle.
        expect(isProtocolParticipant(ownerId)).toBe(true)
        expect(dispatchDisconnect(ownerId)).toBe(false)
        hosts.configure([{ name: MINI, bridgeEndpoint: '/s', view: () => ({ liveness: () => 'alive' }), reading: () => ({ freeRamMB: 4096 }), cachedSnapshot: () => undefined } as unknown as DeclaredHost])
        await resumeWaitingRunsForHost(MINI)
        expect(spawned[0]?.host).toBe(MINI)

        // It dies again mid-run, and its record is gone before the resume timer fires: still back on MINI, not here.
        spawned.length = 0
        registry.get(guestId)!.claudeSessionId = 'cl-critic-1'
        jest.useFakeTimers()
        try {
          onRunDisconnect(guestId)
          registry.delete(guestId)
          jest.advanceTimersByTime(3_000)
        } finally { jest.useRealTimers() }
        expect(spawned).toMatchObject([{ host: MINI, resumeFrom: 'cl-critic-1' }])
        await Bun.sleep(0)   // the resume settles before the run is taken apart below

        // The operator can cancel one that waits: the thread is free again, and the host's return starts nothing.
        const resumedRun = runs.get(runId)!
        for (const t of [resumedRun.timeout, resumedRun._warningTimeout, resumedRun._totalTimeout]) clearTimeout(t)
        clearInterval(resumedRun._healthMonitor)
        runs.delete(runId); threadToRun.delete(th); registry.delete(guestId); sessionToRun.clear()
        hosts.configure([])
        await resumeRuns()
        expect(threadToRun.get(th)).toBe(runId)
        expect(await cancelWaitingRun(th, 'spike')).toBe(false)
        expect(await cancelWaitingRun(th, 'review')).toBe(true)
        expect(isThreadOccupied(th)).toBeNull()
        expect(isProtocolParticipant(ownerId)).toBe(false)
        spawned.length = 0
        await resumeWaitingRunsForHost(MINI)
        expect(spawned).toEqual([])
      } finally {
        ;(gateway as any).send = origSend
      }
    } finally {
      runnerLifecycle.doSpawnSession = origSpawn
      runnerLifecycle.waitForBridge = origWait
      cleanState([ownerId, guestId], [th], [runId])
    }
  })
})

describe('runs that wait for a host', () => {
  const host = (name: HostName, up: boolean) => ({ name, bridgeEndpoint: '/s', view: () => ({ liveness: () => (up ? 'dead' : 'unreachable') }), reading: () => ({ freeRamMB: 4096 }), cachedSnapshot: () => undefined }) as unknown as DeclaredHost
  const ids = ['a1', 'a2'], spawned: string[] = []
  const runId = (id: string) => `00000000-0000-4000-8000-0000000000${id}`   // a run file's id must be a UUID
  const orig = { ...runnerLifecycle }, send = (gateway as any).send
  let onSpawn: () => Promise<void> = async () => {}
  /** A saved review whose critic, last on `criticHost`, is gone. */
  const record = (id: string, criticHost = MINI, over: object = {}) => {
    const owner = `${id}-owner`, critic = `${id}-critic`
    seedSession(owner, { threadId: `${id}-th` })
    transport.set(owner, fakeConn(LOCAL_HOST))
    const rec = {
      v: RUN_FILE_VERSION, id: runId(id), protocol: 'review', threadId: `${id}-th`, ownerSessionId: owner, phase: 'critic_turn', currentRound: 1, rounds: 1,
      startedAt: nowMs(), savedAt: nowMs(), phaseStartedAt: nowMs(), begun: true, extensions: 0, params: {}, decisions: [], messageIds: [], statusHistory: [], strike: false,
      participants: [{ role: 'owner', sessionId: owner, host: LOCAL_HOST }, { role: 'critic', sessionId: critic, claudeSessionId: `c-${id}`, host: criticHost }],
    }
    writeRunRecord(rec as never)
    keepGuest({ sessionId: critic, tmuxName: `${critic}-t`, claudeSessionId: `c-${id}`, host: criticHost }, false)   // the boot saw it in the run's file
    return { ...rec, ...over } as never
  }
  const wait = (id: string, rec: never) => { waitingRuns.set(runId(id), { rec, host: MINI }); threadToRun.set(`${id}-th`, runId(id)) }
  beforeEach(() => {
    spawned.length = 0; onSpawn = async () => {}
    ;(gateway as any).send = async () => ({ id: 'm' })
    runnerLifecycle.waitForBridge = async () => true
    runnerLifecycle.doSpawnSession = (async (_t: string, _c: unknown, _m: unknown, o: { joinThread: string; host: HostName }) => {
      spawned.push(o.joinThread); await onSpawn()
      seedSession(`${o.joinThread}-new`, { threadId: o.joinThread, sessionType: 'thread_guest', host: o.host })
      return { name: 'c', sessionId: `${o.joinThread}-new`, threadId: o.joinThread, url: '' }
    }) as never
  })
  afterEach(() => {
    for (const r of runs.values()) { for (const t of [r.timeout, r._warningTimeout, r._totalTimeout, ...r.disconnectTimers.values()]) clearTimeout(t); clearInterval(r._healthMonitor) }
    Object.assign(runnerLifecycle, orig); (gateway as any).send = send
    waitingRuns.clear(); sessionToRun.clear()
    cleanState(ids.flatMap(i => [`${i}-owner`, `${i}-critic`, `${i}-th-new`]), ids.map(i => `${i}-th`), ids.map(runId))
  })

  // Regression: every due run stopped being "waiting" at once, so while the first resumed the second could not be cancelled and its thread read as free.
  test('one can be cancelled while another resumes', async () => {
    hosts.configure([host(MINI, true)])
    for (const id of ids) wait(id, record(id))
    let go!: () => void, began!: () => void
    const gate = new Promise<void>(r => { go = r }), started = new Promise<void>(r => { began = r })
    onSpawn = () => { began(); return gate }
    const resuming = resumeWaitingRunsForHost(MINI)
    await started
    expect(isThreadOccupied('a2-th')).toBe('review')
    expect(await cancelWaitingRun('a2-th', 'review')).toBe(true)
    go()
    await resuming
    expect(spawned).toEqual(['a1-th'])
    expect(isThreadOccupied('a2-th')).toBeNull()
  })

  // Regression: one run that cannot be taken up must be ended and must not keep the others from going on.
  test('one that throws is ended, and the next still resumes', async () => {
    hosts.configure([host(MINI, true)])
    wait('a1', record('a1', MINI, { children: 5 })); wait('a2', record('a2'))
    await resumeWaitingRunsForHost(MINI)
    expect(isThreadOccupied('a1-th')).toBeNull()
    expect(spawned).toEqual(['a2-th'])
  })

  test('one that needs a second host waits for that one next', async () => {
    hosts.configure([host(MINI, true), host(OTHER, false)])
    wait('a1', record('a1', OTHER))
    await resumeWaitingRunsForHost(MINI)
    expect(waitingRuns.get(runId('a1'))?.host).toBe(OTHER)
    expect(spawned).toEqual([])
  })

  // Regression: a second saved run of one thread took the thread from the first, which then waited where nothing could find or cancel it.
  test('of two saved runs in one thread the first waits and the second is ended', async () => {
    hosts.configure([host(MINI, false)])
    type Rec = { ownerSessionId: string; participants: object[] }
    const first = record('a1') as Rec, second = record('a2') as Rec
    writeRunRecord({ ...second, threadId: 'a1-th', ownerSessionId: first.ownerSessionId, participants: [first.participants[0], second.participants[1]], startedAt: nowMs() + 1_000 } as never)
    await resumeRuns()
    expect([...waitingRuns.keys()]).toEqual([runId('a1')])
    expect(threadToRun.get('a1-th')).toBe(runId('a1'))
    expect(await cancelWaitingRun('a1-th', 'review')).toBe(true)
    expect(waitingRuns.size).toBe(0)
  })

  // Regression: beside a run file that cannot be read, a waiting run's gone critic was taken for that file's guest, ended, and its thread told the run was lost.
  test('its gone guest is not ended for another run file that cannot be read', async () => {
    hosts.configure([host(MINI, false)])
    record('a1')
    // Gone although its host is silent: a later session has its name.
    seedSession('a1-critic', { tmuxName: 'reused', threadId: 'a1-th', sessionType: 'thread_guest', host: MINI, deadAt: nowMs(), createdAt: 1 })
    seedSession('a1-th-new', { tmuxName: 'reused', host: MINI })
    transport.set('a1-th-new', fakeConn(MINI))
    const bad = join(STATE_DIR, 'runs', 'unreadable.json')
    writeFileSync(bad, '{not json')
    const ended: string[] = []
    runnerLifecycle.killSession = (async (i: SessionInfo) => { ended.push(i.sessionId) }) as never
    try {
      await resumeRuns()
      expect(waitingRuns.has(runId('a1'))).toBe(true)
      expect(ended).toEqual([])
    } finally { rmSync(bad, { force: true }); rmSync(`${bad}.bad`, { force: true }) }
  })
})

describe('Step 4: remote fork tasks, worktrees, deferred kills & boot recovery', () => {
  // Guards: wire schema rejecting new fork tasks or web-fork calling local disk/cut instead of source host.
  test('host-wire validates inspect_fork/cut_fork/drop_cut and forkFrom routes them to the source host', async () => {
    expect(decodeRpcRequest('task', { kind: 'inspect_fork', claudeSessionId: 'c1', cwd: '/r' }).ok).toBe(true)
    expect(decodeRpcRequest('task', { kind: 'cut_fork', from: 'c1', at: 'u1', cwd: '/r' }).ok).toBe(true)
    expect(decodeRpcRequest('task', { kind: 'drop_cut', id: 'c2' }).ok).toBe(true)
    expect(decodeRpcValue('task', { ok: true, cwd: '/r', trusted: true, claudeConfigDir: '/cfg' }, 'inspect_fork').ok).toBe(true)
    expect(decodeRpcValue('task', { ok: false, kind: 'cwd_missing', reason: 'gone' }, 'inspect_fork').ok).toBe(true)
    expect(decodeRpcValue('task', { ok: false, reason: 'gone' }, 'inspect_fork').ok).toBe(false)
    expect(decodeRpcValue('task', { ok: false, kind: 'bad_kind', reason: 'gone' }, 'inspect_fork').ok).toBe(false)
    expect(decodeRpcValue('task', { ok: true, id: 'c2', at: '2026-01-01T00:00:00.000Z' }, 'cut_fork').ok).toBe(true)
    expect(decodeRpcValue('task', { ok: true }, 'drop_cut').ok).toBe(true)
    expect(decodeRpcValue('task', { ok: false }, 'drop_cut').ok).toBe(false)

    const th = 's4-fork-th'
    const calls: string[] = []
    threadRegistry.threads.set(th, {
      threadId: th, topic: 'topic', anchorChannelId: 'ch',
      sessionHistory: [{ sessionId: 'sf-1', tmuxName: 'sage', host: MINI, engine: 'claude', originType: 'spawn', startedAt: 1, messageCount: 0 }],
    } as never)
    const msg = { id: '5', at: '2026-01-02T03:04:05.000Z', cut: 'u1', from: { who: 'session' }, text: '', files: [] }
    try {
      const res = await forkFrom(th, '5', 'sam', {
        ...forkDeps,
        records: () => [{ sessionId: 'sf-1', claudeSessionId: 'c1', engine: 'claude', tmuxName: 'sage' }] as never,
        engine: () => ({ chat: () => ({ messages: [msg] }) }) as never,
        inspect: async (host, id) => { calls.push(`inspect:${host}:${id}`); return { ok: true, cwd: '/far/cwd', trusted: true, claudeConfigDir: '/far/.claude' } },
        cut: async (host, from, at, cwd) => { calls.push(`cut:${host}:${from}:${at}:${cwd}`); return { ok: true, id: 'cut-9', at: '2026-01-02T03:04:05.000Z' } },
        discardCut: async (host, id) => { calls.push(`drop:${host}:${id}`); return { ok: true } },
        spawn: async (_t, _c, _m, opts) => { calls.push(`spawn:${opts?.host}:${opts?.launchCwd}`); throw new Error('boom') },
      })
      expect(res).toEqual({ error: 'boom' })
      expect(calls).toEqual([
        `inspect:${MINI}:c1`,
        `cut:${MINI}:c1:u1:/far/cwd`,
        `spawn:${MINI}:/far/cwd`,
        `drop:${MINI}:cut-9`,
      ])
    } finally {
      cleanState([], [th])
    }
  })

  // Guards: Step 3 deferred item — remote paths with trailing slashes must match siblings without local stat/realpath.
  test('sessionsUsing and worktreeSuccession match remote paths without local filesystem checks', () => {
    const a = seedSession('s4-wt-a', { host: MINI, worktree: { repo: '/far/repo', path: '/far/wt/', branch: 'wt/a' } })
    const b = seedSession('s4-wt-b', { host: MINI, adoptedWorktrees: [{ repo: '/far/repo', path: '/far/wt', branch: 'wt/a', birthtimeMs: 1 }] })
    const c = seedSession('s4-wt-c', { host: OTHER, worktree: { repo: '/far/repo', path: '/far/wt', branch: 'wt/c' } })
    try {
      expect(sessionsUsing(MINI, '/far/wt', a, { liveOnly: true })).toEqual([b])
      expect(sessionsUsing(OTHER, '/far/wt', c, { liveOnly: true })).toEqual([])
      expect(worktreeSuccession(a.worktree!, a)?.heir).toBe(b)
    } finally {
      cleanState(['s4-wt-a', 's4-wt-b', 's4-wt-c'], [])
    }
  })

  // Guards: remote orphan guest kill calling local tmux during boot, and unset SPAWN_CWD blocking remote boot recovery.
  test('defers remote orphan guest kills to host connect, and recovers dead remote sessions with SPAWN_CWD unset', async () => {
    const stopped: string[] = []
    let stopOutcome: 'stopped' | 'unreachable' | 'still running' = 'still running'
    const remote = {
      name: MINI,
      bridgeEndpoint: '/s',
      view: () => ({ liveness: () => 'dead' }),
      reading: () => ({ freeRamMB: 8192 }),
      cachedSnapshot: () => undefined,
      stop: async (name: string) => { stopped.push(name); return stopOutcome },
      snapshot: async () => { throw new Error('offline') },
    } as unknown as DeclaredHost
    hosts.configure([remote])

    // Unclaimed remote guest is queued (never killed locally); 'still running' re-queues for retry.
    expect(keepGuest({ sessionId: 's4-orphan-g', tmuxName: 'orphan-g-tmux', host: MINI }, false)).toBe(false)
    drainPendingRemoteGuestKills(MINI)
    await Bun.sleep(10)
    expect(stopped).toEqual(['orphan-g-tmux'])
    // 'still running' put it back: the next connect tries again with nobody asking for it anew.
    drainPendingRemoteGuestKills(MINI)
    await Bun.sleep(10)
    expect(stopped.splice(1)).toEqual(['orphan-g-tmux'])
    // Live session reusing (host, tmuxName) must be skipped instead of killed.
    const liveReuse = seedSession('s4-reuse-1', { host: MINI, tmuxName: 'orphan-g-tmux' })
    transport.set(liveReuse.sessionId, fakeConn(MINI))
    stopOutcome = 'stopped'
    drainPendingRemoteGuestKills(MINI)
    await Bun.sleep(10)
    expect(stopped).toEqual(['orphan-g-tmux'])
    transport.bridges.delete(liveReuse.sessionId)
    registry.delete(liveReuse.sessionId)
    // Once live reuse is gone, a re-queued kill runs on the next drain.
    expect(keepGuest({ sessionId: 's4-orphan-g', tmuxName: 'orphan-g-tmux', host: MINI }, false)).toBe(false)
    drainPendingRemoteGuestKills(MINI)
    await Bun.sleep(10)
    expect(stopped).toEqual(['orphan-g-tmux', 'orphan-g-tmux'])

    // Nor is one being launched under that name stopped, before it has a record.
    keepGuest({ sessionId: 's4-orphan-g', tmuxName: 'orphan-g-tmux', host: MINI }, false)
    notePendingSessionToken('s4-launching', 'hash', MINI, 'orphan-g-tmux')
    drainPendingRemoteGuestKills(MINI)
    clearPendingSessionToken('s4-launching')
    await Bun.sleep(10)
    expect(stopped).toHaveLength(2)

    // Dead remote worker recovers via autoRecoverAfterBoot and autoRecoverHost even when local SPAWN_CWD is unset.
    const savedAuto = process.env.HYDRA_AUTO_RECOVER
    const savedCwd = process.env.SPAWN_CWD
    const revived: string[] = []
    const origSend = (gateway as any).send
    ;(gateway as any).send = async () => ({ id: 'm' })
    const th = 's4-rec-th'
    const sid = 's4-rec-1'
    const info = seedSession(sid, { threadId: th, host: MINI, deadAt: nowMs(), claudeSessionId: 'cl-rec-1' })
    threadRegistry.threads.set(th, {
      threadId: th, topic: 'rec', respawnCount: 0, createdAt: nowMs(), lastActive: nowMs(), totalMessages: 0,
      sessionHistory: [{ sessionId: sid, tmuxName: info.tmuxName, host: MINI, engine: 'claude', originType: 'spawn', startedAt: nowMs(), endedAt: nowMs(), messageCount: 0, claudeSessionId: 'cl-rec-1' }],
    } as never)
    _setRecoveryDeps({
      tryResume: async (req) => { revived.push(`${req.carryOver?.host}:${req.threadId}`); return { name: 'r', sessionId: 'r-1', threadId: req.threadId, url: '' } },
    })
    process.env.HYDRA_AUTO_RECOVER = '1'
    delete process.env.SPAWN_CWD
    const notifySpy = spyOn(gateway, 'sendDM').mockResolvedValue({ id: 'dm' } as never)
    try {
      // Remote prepareSpawnWorkspace must succeed even when local SPAWN_CWD is unset.
      const ws = await prepareSpawnWorkspace({
        threadId: th, tmuxName: 'rem-ws', sessionName: 'rem-ws', continuing: true,
        initialLaunchCwd: '/far/cwd', host: MINI, opts: { host: MINI },
      })
      expect(ws.effectiveCwd).toBe('/far/cwd')

      await autoRecoverAfterBoot(1_000, undefined, nowMs())
      expect(revived).toEqual([`${MINI}:${th}`])
      expect(bootHandledHosts().has(MINI)).toBe(true)

      revived.length = 0
      info.deadAt = nowMs()
      await autoRecoverHost(MINI, 1_000, nowMs())
      expect(revived).toEqual([`${MINI}:${th}`])

      // Verify setHostRecoveryHandler skips hosts already handled at boot.
      const seen: HostName[] = []
      setHostRecoveryHandler(async name => { seen.push(name); return true }, bootHandledHosts())
      expect(seen).toEqual([])
    } finally {
      notifySpy.mockRestore()
      ;(gateway as any).send = origSend
      if (savedAuto === undefined) delete process.env.HYDRA_AUTO_RECOVER; else process.env.HYDRA_AUTO_RECOVER = savedAuto
      if (savedCwd === undefined) delete process.env.SPAWN_CWD; else process.env.SPAWN_CWD = savedCwd
      cleanState([sid], [th])
    }
  })
})
