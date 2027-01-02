// Regressions for the reviveThread split (decide → tear down → run) and tagged ReviveFailure union:
// - @dcetlin PR #1541 should-fix: unstoppedPane persisted on ThreadMetadata, stopped first, refused while still running
// - Audit #1: tmux name-reuse guard avoids stopping an unrelated live session
// - B3: UnconfirmedStopError halts across tier 2, tier 3, and newThreadIn
// - B4: respawnOnly pins both local and remote worktrees and preflights the effective host
// - B5: warnUnstoppedPane warns thread + operator once on fresh unstopped panes, never on retries, no duplicate reportTools post
// - B6: foreign req.model is stripped before hostEngineRefusal runs
import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { registry, threadRegistry, type SessionInfo, type ThreadMetadata } from '../../sessions/registry.js'
import { engines } from '../../sessions/engine-instances.js'
import { UnconfirmedStopError } from '../../engines/engine-adapter.js'
import { codexStateDir, codexStateFile } from '../../engines/codex-session.js'
import { gateway } from '../../infra/config.js'
import { hosts } from '../../infra/host/pool.js'
import { clearBackoff } from '../../infra/recovery-backoff.js'
import * as worktreeManager from '../../infra/worktree-manager.js'
import * as access from '../../sessions/access.js'
import * as placement from '../../app/placement.js'
import * as relaunch from '../../app/relaunch.js'
import { reviveThread, _setRecoveryDeps, _resetRecoveryDeps, warnUnstoppedPane } from '../../app/revive-thread.js'
import { reviveThreadForDelivery, reviveSpecialist, handleRecoverIntercept, reviveDeps } from '../../app/recovery.js'
import { handleResumeIntercept, handleRespawnIntercept } from '../../app/commands/thread.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { setSpecialistThread } from '../../sessions/specialists.js'
import * as sessionReachability from '../../sessions/session-reachability.js'
import type { InboundMessage } from '../../gateways/gateway.js'
import { killThenResume } from '../../app/unstopped-pane.js'
import { killSessionCommand } from '../../infra/tmux.js'
import { withFakeTmux } from './fake-tmux.js'
import { LOCAL_HOST } from '../../shared/host-protocol.js'

let seq = 0
const createdThreads: string[] = []
const createdSessions: string[] = []
const createdStateFiles: string[] = []

function makeThread(overrides: Partial<ThreadMetadata> = {}): ThreadMetadata {
  const threadId = `rt-${++seq}`
  const t: ThreadMetadata = {
    threadId,
    topic: 'revive-thread test',
    respawnCount: 0,
    createdAt: 1,
    lastActive: 1,
    totalMessages: 0,
    sessionHistory: [],
    ...overrides,
  }
  threadRegistry.set(threadId, t)
  createdThreads.push(threadId)
  return t
}

function seedSession(thread: ThreadMetadata, overrides: Partial<SessionInfo> = {}): SessionInfo {
  const sessionId = overrides.sessionId ?? `s-${++seq}`
  const tmuxName = overrides.tmuxName ?? `t-${seq}`
  const engine = overrides.engine ?? 'claude'
  const info = {
    sessionId,
    tmuxName,
    threadId: thread.threadId,
    topic: thread.topic,
    createdAt: 1,
    lastActive: 1,
    listening: false,
    sessionType: 'thread_owner',
    engine,
    adapter: engines[engine],
    deadAt: 2,
    ...overrides,
  } as SessionInfo
  registry.set(sessionId, info)
  registry.setThread(thread.threadId, sessionId)
  thread.sessionHistory.push({
    sessionId,
    tmuxName,
    originType: 'spawn',
    startedAt: 1,
    endedAt: 2,
    messageCount: 0,
    engine,
    ...(info.claudeSessionId && { claudeSessionId: info.claudeSessionId }),
  })
  createdSessions.push(sessionId)
  return info
}

function seedCodexHook(sessionId: string, threadId: string, homeName?: string): void {
  mkdirSync(codexStateDir(), { recursive: true, mode: 0o700 })
  const file = codexStateFile(sessionId)
  writeFileSync(file, JSON.stringify({ threadId, transcriptPath: '/tmp/r.jsonl', live: 'idle', ...(homeName ? { homeName } : {}) }))
  createdStateFiles.push(file)
}

describe('reviveThread split regressions', () => {
  const sent: Array<{ to: string; text: string }> = []
  let origSend: typeof gateway.send
  let origThreadExists: typeof reviveDeps.threadExists

  beforeEach(() => {
    sent.length = 0
    origSend = gateway.send
    origThreadExists = reviveDeps.threadExists
    ;(gateway as any).send = async (to: string, text: string) => {
      sent.push({ to, text })
      return { id: `m-${sent.length}` }
    }
    reviveDeps.threadExists = async () => true
  })

  afterEach(() => {
    _resetRecoveryDeps()
    ;(gateway as any).send = origSend
    reviveDeps.threadExists = origThreadExists
    for (const f of createdStateFiles.splice(0)) rmSync(f, { force: true })
    for (const id of createdSessions.splice(0)) registry.delete(id)
    for (const id of createdThreads.splice(0)) {
      threadRegistry.delete(id)
      clearBackoff(id)
    }
  })

  test('@dcetlin #1: unstoppedPane blocks next revive until stop() confirms stopped, then clears', async () => {
    const fake = withFakeTmux()
    const thread = makeThread()
    const dead = seedSession(thread, { engine: 'codex', codexThreadId: 'T-1', codexHomeName: 'h1' })
    seedCodexHook(dead.sessionId, 'T-1', 'h1')
    const hostStop = spyOn(hosts.local, 'stop').mockResolvedValue('still running')
    let spawnCount = 0
    _setRecoveryDeps({
      doSpawnSession: (async () => {
        spawnCount++
        throw new UnconfirmedStopError('codex resume timed out (stop unconfirmed)', { tmuxName: 'spark', host: LOCAL_HOST })
      }) as any,
      tryRespawn: (async () => ({ sessionId: 'new-1', name: 'new-1', threadId: thread.threadId, url: 'u' })) as any,
    })
    try {
      // 1st revive: UnconfirmedStopError persists unstoppedPane and halts before tier 3 respawn.
      const out1 = await reviveThread({ thread, dead })
      expect(out1.ok).toBe(false)
      expect(spawnCount).toBe(1)
      expect(thread.unstoppedPane).toEqual({ tmuxName: 'spark', host: LOCAL_HOST })
      if (!out1.ok) {
        expect(out1.failure.kind).toBe('unstopped-pane')
        if (out1.failure.kind === 'unstopped-pane') expect(out1.failure.fresh).toBe(true)
        expect(out1.failure.reason).toContain(killThenResume({ tmuxName: 'spark', host: LOCAL_HOST }))
      }

      // 2nd revive: stop() says 'still running' → refuses before spawning anything, fresh=false.
      const out2 = await reviveThread({ thread, dead })
      expect(out2.ok).toBe(false)
      expect(spawnCount).toBe(1)
      expect(hostStop).toHaveBeenCalledWith('spark')
      if (!out2.ok) {
        expect(out2.failure.kind).toBe('unstopped-pane')
        if (out2.failure.kind === 'unstopped-pane') expect(out2.failure.fresh).toBe(false)
        expect(out2.failure.reason).toContain(killThenResume({ tmuxName: 'spark', host: LOCAL_HOST }))
      }

      // Unreachable tmux also refuses without clearing unstoppedPane (Audit Fix #2: M13/M15).
      hostStop.mockResolvedValue('unreachable')
      const outUnreach = await reviveThread({ thread, dead })
      expect(outUnreach.ok).toBe(false)
      expect(spawnCount).toBe(1)
      expect(thread.unstoppedPane).toEqual({ tmuxName: 'spark', host: LOCAL_HOST })
      if (!outUnreach.ok) {
        expect(outUnreach.failure.kind).toBe('unstopped-pane')
        expect(outUnreach.failure.reason).toContain('tmux is not responding')
      }

      // 3rd revive: operator killed spark → stop() returns 'stopped', clears unstoppedPane, proceeds.
      hostStop.mockResolvedValue('stopped')
      _setRecoveryDeps({
        doSpawnSession: (async () => ({ sessionId: 'new-ok', name: 'spark-ok', threadId: thread.threadId, url: 'u' })) as any,
      })
      const out3 = await reviveThread({ thread, dead })
      expect(out3.ok).toBe(true)
      expect(thread.unstoppedPane).toBeUndefined()
    } finally {
      hostStop.mockRestore()
      fake.restore()
    }
  })

  test('audit #1: unstoppedPaneRefusal clears stale record (including legacy missing host) without calling stop() if a live session owns that name', async () => {
    const fake = withFakeTmux()
    const thread = makeThread({ unstoppedPane: { tmuxName: 'reused-name' } })
    const dead = seedSession(thread, { engine: 'claude' })
    const otherThread = makeThread()
    seedSession(otherThread, { tmuxName: 'reused-name', deadAt: undefined, listening: true, host: LOCAL_HOST })
    fake.alive('reused-name')
    const hostStop = spyOn(hosts.local, 'stop').mockResolvedValue('stopped')
    _setRecoveryDeps({
      tryRespawn: (async () => ({ sessionId: 'ok-1', name: 'ok-1', threadId: thread.threadId, url: 'u' })) as any,
    })
    try {
      const out = await reviveThread({ thread, dead })
      expect(out.ok).toBe(true)
      expect(hostStop).not.toHaveBeenCalled()
      expect(thread.unstoppedPane).toBeUndefined()
    } finally {
      hostStop.mockRestore()
      fake.restore()
    }
  })

  test('B3: UnconfirmedStopError halts tier 2 (fork), tier 3 (respawnOnly), and newThreadIn', async () => {
    const thread = makeThread()
    const dead = seedSession(thread, { engine: 'claude', claudeSessionId: 'C-fork-stop' })
    let respawnCalled = false
    _setRecoveryDeps({
      tryResume: (async () => null) as any,
      doSpawnSession: (async () => {
        throw new UnconfirmedStopError('fork stop failed', { tmuxName: 'fork-pane', host: LOCAL_HOST })
      }) as any,
      tryRespawn: (async () => {
        respawnCalled = true
        return { sessionId: 'bad', name: 'bad', threadId: thread.threadId, url: 'u' }
      }) as any,
    })

    // Tier 2 (fork) halts before tier 3 respawn.
    const forkOut = await reviveThread({ thread, dead })
    expect(forkOut.ok).toBe(false)
    expect(respawnCalled).toBe(false)
    if (!forkOut.ok) expect(forkOut.failure.kind).toBe('unstopped-pane')
    expect(thread.unstoppedPane).toEqual({ tmuxName: 'fork-pane', host: LOCAL_HOST })

    // Tier 3 (respawnOnly) reports unstopped-pane and persists pane name.
    delete thread.unstoppedPane
    const hostStop = spyOn(hosts.local, 'stop').mockResolvedValue('stopped')
    _setRecoveryDeps({
      tryRespawn: (async () => {
        throw new UnconfirmedStopError('respawn stop failed', { tmuxName: 'respawn-pane', host: LOCAL_HOST })
      }) as any,
    })
    try {
      const respawnOut = await reviveThread({ thread, dead, respawnOnly: true })
      expect(respawnOut.ok).toBe(false)
      if (!respawnOut.ok) {
        expect(respawnOut.failure.kind).toBe('unstopped-pane')
        expect(respawnOut.failure.reason).toContain(killSessionCommand('respawn-pane'))
      }
      expect(threadRegistry.get(thread.threadId)?.unstoppedPane).toEqual({ tmuxName: 'respawn-pane', host: LOCAL_HOST })

      // newThreadIn reports unstopped-pane and persists pane name + explicit error host (M14).
      delete thread.unstoppedPane
      _setRecoveryDeps({
        doSpawnSession: (async () => {
          throw new UnconfirmedStopError('new-thread stop failed', { tmuxName: 'nt-pane', host: 'mini' as any })
        }) as any,
      })
      const ntOut = await reviveThread({ thread, dead, newThreadIn: 'parent-ch' })
      expect(ntOut.ok).toBe(false)
      if (!ntOut.ok) {
        expect(ntOut.failure.kind).toBe('unstopped-pane')
        expect(ntOut.failure.reason).toContain(killSessionCommand('nt-pane'))
        expect(ntOut.failure.reason).toContain('on mini')
      }
      expect(threadRegistry.get(thread.threadId)?.unstoppedPane).toEqual({ tmuxName: 'nt-pane', host: 'mini' as any })
    } finally {
      hostStop.mockRestore()
    }
  })

  test('B4: respawnOnly pins both remote and local worktrees and preflights effective host', async () => {
    const wtDir = mkdtempSync(join(tmpdir(), 'revive-wt-'))
    const repo = join(wtDir, 'repo')
    mkdirSync(repo)
    const wt = { repo, path: wtDir, branch: 'wt/b4' }
    const reattachSpy = spyOn(worktreeManager, 'reattachWorktree').mockReturnValue('present' as any)
    const nameSpy = spyOn(hosts, 'nameOf').mockImplementation((info: any) => info.host ?? LOCAL_HOST)
    const preflightSpy = spyOn(placement, 'hostEngineRefusal')
    const origStop = engines.claude.stop
    engines.claude.stop = async () => ({ status: 'stopped' })

    try {
      // Case 1: Remote Claude orphan WITHOUT worktree + respawnOnly codex → preflights 'local', NOT 'mini'.
      const t1 = makeThread()
      const o1 = seedSession(t1, { engine: 'claude', deadAt: undefined, host: 'mini' as any })
      preflightSpy.mockReturnValue(undefined)
      let spawnOpts1: any
      _setRecoveryDeps({
        tryRespawn: (async (_tid: string, _p: string, _f: any, _m: any, extra: any) => {
          spawnOpts1 = extra
          return { sessionId: 'b4-1', name: 'b4-1', threadId: t1.threadId, url: 'u' }
        }) as any,
      })
      const r1 = await reviveThread({ thread: t1, orphan: { info: o1, reason: 'stale' }, respawnOnly: true, engine: 'codex' })
      expect(r1.ok).toBe(true)
      expect(preflightSpy).toHaveBeenCalledWith(LOCAL_HOST, 'codex', undefined)
      expect(spawnOpts1.host).toBeUndefined()

      // Case 2: Remote Claude orphan WITH worktree on 'mini' + respawnOnly codex → refuses before teardown.
      const t2 = makeThread()
      const o2 = seedSession(t2, { engine: 'claude', deadAt: undefined, host: 'mini' as any, worktree: wt })
      const wtHostSpy = spyOn(hosts, 'of').mockReturnValue({
        worktree: async () => 'present',
        stop: async () => 'stopped',
        view: () => ({ liveness: () => 'dead' }),
      } as any)
      try {
        preflightSpy.mockReset().mockReturnValue({ refusal: 'Codex runs only on local; this session\'s work is on mini' })
        const r2 = await reviveThread({ thread: t2, orphan: { info: o2, reason: 'stale' }, respawnOnly: true, engine: 'codex' })
        expect(r2.ok).toBe(false)
        expect(preflightSpy).toHaveBeenCalledWith('mini', 'codex', undefined)
        expect(registry.get(o2.sessionId)?.deadAt).toBeUndefined()
      } finally {
        wtHostSpy.mockRestore()
      }

      // Case 3: Local dead session WITH worktree + respawnOnly → passes explicit host: 'local'.
      const t3 = makeThread()
      const d3 = seedSession(t3, { engine: 'claude', worktree: wt })
      let spawnOpts3: any
      _setRecoveryDeps({
        tryRespawn: (async (_tid: string, _p: string, _f: any, _m: any, extra: any) => {
          spawnOpts3 = extra
          return { sessionId: 'b4-3', name: 'b4-3', threadId: t3.threadId, url: 'u' }
        }) as any,
      })
      const r3 = await reviveThread({ thread: t3, dead: d3, respawnOnly: true })
      expect(r3.ok).toBe(true)
      expect(spawnOpts3.host).toBe(LOCAL_HOST)
    } finally {
      engines.claude.stop = origStop
      preflightSpy.mockRestore()
      nameSpy.mockRestore()
      reattachSpy.mockRestore()
      rmSync(wtDir, { recursive: true, force: true })
    }
  })

  test('B5: reviveThreadForDelivery warns thread + operator once on fresh unstopped pane, not on retry', async () => {
    const thread = makeThread()
    const dead = seedSession(thread, { engine: 'codex', codexThreadId: 'T-b5', codexHomeName: 'hb5' })
    seedCodexHook(dead.sessionId, 'T-b5', 'hb5')
    const isThreadSpy = spyOn(gateway, 'isThreadId').mockReturnValue(true)
    const notifyCalls: string[] = []
    const notifySpy = spyOn(access, 'notifyOperator').mockImplementation(async (text: string) => {
      notifyCalls.push(text)
      return true
    })
    const hostStop = spyOn(hosts.local, 'stop').mockResolvedValue('still running')
    _setRecoveryDeps({
      doSpawnSession: (async () => {
        throw new UnconfirmedStopError('stop unconfirmed in delivery', { tmuxName: 'b5-pane', host: LOCAL_HOST })
      }) as any,
    })
    try {
      const r1 = await reviveThreadForDelivery(thread.threadId, 'test')
      expect(r1.ok).toBe(false)
      expect(sent.filter(m => m.to === thread.threadId && m.text.includes(killSessionCommand('b5-pane')))).toHaveLength(1)
      expect(notifyCalls).toHaveLength(1)

      // Clear backoff so the second call hits unstoppedPaneRefusal (fresh=false) rather than backoff refusal.
      clearBackoff(thread.threadId)
      const r2 = await reviveThreadForDelivery(thread.threadId, 'test')
      expect(r2.ok).toBe(false)
      // Still 1 thread warning and 1 operator notification.
      expect(sent.filter(m => m.to === thread.threadId && m.text.includes(killSessionCommand('b5-pane')))).toHaveLength(1)
      expect(notifyCalls).toHaveLength(1)
    } finally {
      hostStop.mockRestore()
      notifySpy.mockRestore()
      isThreadSpy.mockRestore()
    }
  })

  test('B5: warnUnstoppedPane is a no-op when fresh is false', async () => {
    const notifySpy = spyOn(access, 'notifyOperator').mockResolvedValue(true)
    try {
      await warnUnstoppedPane('t-noop', {
        kind: 'unstopped-pane', tmuxName: 'p', host: LOCAL_HOST, tornDown: false, fresh: false, reason: 'stale',
      })
      expect(sent).toHaveLength(0)
      expect(notifySpy).not.toHaveBeenCalled()
    } finally {
      notifySpy.mockRestore()
    }
  })

  test('B5: relaunchInThread (non-tools) warns thread + operator once', async () => {
    const thread = makeThread()
    const info = seedSession(thread, { engine: 'claude', claudeSessionId: 'C-rl', deadAt: undefined, listening: true })
    const notifySpy = spyOn(access, 'notifyOperator').mockResolvedValue(true)
    _setRecoveryDeps({
      tryResume: (async () => null) as any,
      doSpawnSession: (async () => {
        throw new UnconfirmedStopError('fork stop failed during relaunch', { tmuxName: 'rl-unstopped', host: LOCAL_HOST })
      }) as any,
    })
    try {
      const r = await relaunch.relaunchInThread({ tmuxName: info.tmuxName, sessionId: info.sessionId, threadId: thread.threadId }, 'test', 'now')
      expect(r.ok).toBe(false)
      expect(r).toMatchObject({ ok: false, kind: 'torn-down', dropped: 0 })
      if (!r.ok) {
        expect(r.reason).toContain(killSessionCommand('rl-unstopped'))
      }
      expect(sent.filter(m => m.to === thread.threadId && m.text.includes('rl-unstopped'))).toHaveLength(1)
      expect(notifySpy).toHaveBeenCalledTimes(1)
    } finally {
      notifySpy.mockRestore()
    }
  })

  test('dcetlin #1: respawn on disconnected Claude orphan with no worktree/cwd preflights local before teardown', async () => {
    const fake = withFakeTmux()
    const thread = makeThread()
    const orphan = seedSession(thread, { engine: 'claude', deadAt: undefined, host: LOCAL_HOST })
    const preflightSpy = spyOn(placement, 'hostEngineRefusal').mockReturnValue({ refusal: 'claude unavailable' })
    const stopSpy = spyOn(engines.claude, 'stop').mockResolvedValue({ status: 'stopped' })
    try {
      const out = await reviveThread({ thread, orphan: { info: orphan, reason: 'stale' }, respawnOnly: true })
      expect(out.ok).toBe(false)
      expect(preflightSpy).toHaveBeenCalledWith(LOCAL_HOST, 'claude', undefined)
      expect(stopSpy).not.toHaveBeenCalled()
      expect(registry.get(orphan.sessionId)?.deadAt).toBeUndefined()
      if (!out.ok) expect(out.failure.kind).toBe('preflight')
    } finally {
      stopSpy.mockRestore()
      preflightSpy.mockRestore()
      fake.restore()
    }
  })

  test('dcetlin #2: recoverOne posts unstopped-pane warning to thread without DM; reviveSpecialist does not warn directly', async () => {
    const thread = makeThread()
    const dead = seedSession(thread, { engine: 'claude', claudeSessionId: 'C-rec-stop' })
    const notifySpy = spyOn(access, 'notifyOperator').mockResolvedValue(true)
    const occSpy = spyOn(sessionReachability, 'occupancy').mockReturnValue('dead')
    _setRecoveryDeps({
      tryResume: (async () => null) as any,
      doSpawnSession: (async () => {
        throw new UnconfirmedStopError('fork stop failed in recover', { tmuxName: 'rec-pane', host: LOCAL_HOST })
      }) as any,
    })
    try {
      const msg = {
        id: 'm-rec', channelId: 'ch-rec', effectiveThreadId: thread.threadId, isThread: true,
        content: 'recover', authorId: 'op', authorUsername: 'op', timestamp: Date.now(),
      } as unknown as InboundMessage
      await handleRecoverIntercept(msg, dead.tmuxName)
      expect(sent.filter(m => m.to === thread.threadId && m.text.includes('rec-pane'))).toHaveLength(1)
      expect(notifySpy).not.toHaveBeenCalled()

      // reviveSpecialist returns the failure without posting a duplicate warning (its caller posts the thread line).
      sent.length = 0
      const spThread = makeThread()
      const spDead = seedSession(spThread, { engine: 'claude', claudeSessionId: 'C-sp-stop', tmuxName: 'spec-a' })
      _setRecoveryDeps({
        tryResume: (async () => null) as any,
        doSpawnSession: (async () => {
          throw new UnconfirmedStopError('fork stop failed in specialist', { tmuxName: 'sp-pane', host: LOCAL_HOST })
        }) as any,
      })
      const spOut = await reviveSpecialist('spec-a', { threadId: spThread.threadId, channel: 'ch-sp' } as any, true, { key: 'spec-a', ignoreBackoff: true })
      expect(spOut.ok).toBe(false)
      expect(sent).toHaveLength(0)
      expect(notifySpy).not.toHaveBeenCalled()
      void spDead
    } finally {
      occSpy.mockRestore()
      notifySpy.mockRestore()
    }
  })

  test('dcetlin #3: contested and held-elsewhere return exit 3 on deliver --revive and surface directly on resume/respawn', async () => {
    const fake = withFakeTmux()
    const spA = makeThread()
    const spB = makeThread()
    const base = { kickoff: 'k', homePlace: '555', reachableBy: [], maxSessions: 20, renamedFrom: [], sessions: 'shared', restricted: false }
    _setHydraConfigForTesting({
      operator: 'op', connectors: {}, gateways: {}, slackApps: {}, places: {}, schedules: {}, rules: [], mcpServers: {},
      people: { op: { id: 'op', addresses: ['discord:100000000000000001'], roles: [], name: 'op' } },
      specialists: {
        alpha: { id: 'alpha', ...base },
        beta: { id: 'beta', ...base },
      } as any,
    })
    setSpecialistThread('alpha', spA.threadId)
    setSpecialistThread('beta', spB.threadId)
    const isThreadSpy = spyOn(gateway, 'isThreadId').mockReturnValue(true)
    try {
      // Contested: session alpha sits in beta's thread.
      seedSession(spB, { engine: 'claude', tmuxName: 'alpha', policy: { specialist: 'alpha', restricted: false } as any })
      const settle = () => new Promise(r => setTimeout(r, 0))
      const cDel = await reviveThreadForDelivery(spB.threadId, 'test')
      expect(cDel.ok).toBe(false)
      if (!cDel.ok) expect(cDel.failure.kind).toBe('gone')
      await settle()

      const baseMsg = (threadId: string, content: string) => ({
        id: `m-${++seq}`, channelId: threadId, effectiveThreadId: threadId, isThread: true,
        content, authorId: 'op', authorUsername: 'op', timestamp: Date.now(),
      } as unknown as InboundMessage)

      sent.length = 0
      await handleResumeIntercept(baseMsg(spB.threadId, 'resume'))
      expect(sent.map(m => m.text).join('\n')).toContain('acts for specialist alpha')
      expect(sent.map(m => m.text).join('\n')).not.toContain('all recovery methods failed')
      await settle()

      sent.length = 0
      await handleRespawnIntercept(baseMsg(spB.threadId, 'respawn'))
      expect(sent.map(m => m.text).join('\n')).toContain('acts for specialist alpha')
      expect(sent.map(m => m.text).join('\n')).not.toContain('failed to spawn session')
      await settle()

      // Held elsewhere: live session named `alpha` runs in another thread while alpha's thread also tries to claim `alpha`.
      const spOther = makeThread()
      seedSession(spOther, { engine: 'claude', tmuxName: 'alpha', deadAt: undefined, listening: true, host: LOCAL_HOST })
      fake.alive('alpha')
      seedSession(spA, { engine: 'claude', tmuxName: 'alpha', policy: { specialist: 'alpha', restricted: false } as any })
      const hDel = await reviveThreadForDelivery(spA.threadId, 'test')
      expect(hDel.ok).toBe(false)
      if (!hDel.ok) expect(hDel.failure.kind).toBe('gone')
      await settle()

      sent.length = 0
      await handleResumeIntercept(baseMsg(spA.threadId, 'resume'))
      expect(sent.map(m => m.text).join('\n')).toContain('is running in thread')
      expect(sent.map(m => m.text).join('\n')).not.toContain('all recovery methods failed')
      await settle()

      sent.length = 0
      await handleRespawnIntercept(baseMsg(spA.threadId, 'respawn'))
      expect(sent.map(m => m.text).join('\n')).toContain('is running in thread')
      expect(sent.map(m => m.text).join('\n')).not.toContain('failed to spawn session')
    } finally {
      isThreadSpy.mockRestore()
      _setHydraConfigForTesting(undefined)
      fake.restore()
    }
  })

  test('B6: foreign req.model is stripped before hostEngineRefusal preflight', async () => {
    const thread = makeThread()
    const orphan = seedSession(thread, { engine: 'codex', deadAt: undefined })
    const preflightSpy = spyOn(placement, 'hostEngineRefusal').mockReturnValue({ refusal: 'codex CLI missing' })
    try {
      const out = await reviveThread({
        thread,
        orphan: { info: orphan, reason: 'stale' },
        model: 'claude-sonnet-4-6',
      })
      expect(out.ok).toBe(false)
      expect(preflightSpy).toHaveBeenCalledWith(LOCAL_HOST, 'codex', undefined)
      expect(registry.get(orphan.sessionId)?.deadAt).toBeUndefined()
    } finally {
      preflightSpy.mockRestore()
    }
  })
})
