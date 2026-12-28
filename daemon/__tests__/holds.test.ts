// End-to-end holds: thread storage, sticky survival across updates/nulls/overviews, same-(key,dont) update vs no-op,
// 12-hold limit listing active ids, refusal visibility, guest refusal, ancestor lifting of ended child threads,
// start-context injection across handoff/respawn/recovery/revive/resume/clear, and progress-log audit lines.
import { describe, test, expect, beforeEach, afterEach, setSystemTime, spyOn } from 'bun:test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { gateway, STATE_DIR } from '../../infra/config.js'
import { engines } from '../../sessions/engine-instances.js'
import { withFakeTmux } from './fake-tmux.js'
import type { LaunchInput } from '../../engines/engine-adapter.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { _resetProgressLogForTesting } from '../../infra/progress-log.js'
import { _unbindProgressLogForTesting, bindProgressLog } from '../../app/progress-log.js'
import { applyProgress, recordProgress, refusalLead } from '../../app/progress.js'
import { setProgress } from '../../app/own-record.js'
import { buildInitialPrompt } from '../../app/lifecycle/spawn-stages.js'
import { deliverToAdapter, setDeliveryGate, transport } from '../../sessions/bridge-transport.js'
import { registry, threadRegistry, type SessionInfo, type ThreadMetadata } from '../../sessions/registry.js'
import { endedThreadHolds, activeHoldsKillNote } from '../../app/holds.js'
import { turnOf } from '../../app/turn.js'
import { endedSessions } from '../../sessions/ended-sessions.js'
import { emit } from '../../infra/event-bus.js'
import { onThreadDeleted } from '../../app/destroy.js'
import { __test as bridgeServerTest } from '../../app/bridge-server.js'
import * as claudeEngine from '../../engines/claude-engine.js'
import { reviveThread, _setRecoveryDeps, _resetRecoveryDeps } from '../../app/recovery.js'
import { markToolsDue, relaunchInThread } from '../../app/relaunch.js'
import * as recoveryMod from '../../app/recovery.js'
import { progressLogDir, type ProgressEntry } from '../../shared/progress-log.js'
import { EMPTY_CONFIG } from '../../config/load.js'
import { buildResumedNotice } from '../../shared/prompts/session.js'
import { withHoldsNotice } from '../../shared/holds.js'

const DIR = progressLogDir(STATE_DIR)
const NOW = Date.UTC(2026, 11, 25, 19, 0, 0)

function makeThread(threadId: string, over: Partial<ThreadMetadata> = {}): ThreadMetadata {
  const t: ThreadMetadata = {
    threadId,
    threadUrl: `https://discord.com/channels/100/${threadId}`,
    topic: 'work',
    respawnCount: 0,
    createdAt: NOW,
    lastActive: NOW,
    totalMessages: 0,
    sessionHistory: [],
    ...over,
  }
  threadRegistry.threads.set(threadId, t)
  return t
}

function makeSession(id: string, name: string, over: Partial<SessionInfo> = {}): SessionInfo {
  const threadId = over.threadId ?? `thread-${id}`
  if (!threadRegistry.get(threadId)) makeThread(threadId)
  const s = {
    sessionId: id,
    tmuxName: name,
    threadId,
    threadUrl: `https://discord.com/channels/100/${threadId}`,
    topic: 'work',
    createdAt: NOW,
    lastActive: NOW,
    listening: false,
    engine: 'claude' as const,
    sessionType: 'thread_owner' as const,
    lastOperatorMessageAt: 0,
    adapter: { isConnected: () => true, liveness: () => 'alive', deliver: async () => ({ status: 'accepted', via: 'bridge' }) } as any,
    ...over,
  } as SessionInfo
  registry.set(id, s)
  if (s.sessionType === 'thread_owner') registry.setThread(threadId, id)
  return s
}

const apply = (s: SessionInfo, progress: Record<string, unknown> | null) => applyProgress(s, progress as Parameters<typeof applyProgress>[1])

function readLog(): ProgressEntry[] {
  const file = join(DIR, `${new Date(NOW).toISOString().slice(0, 10)}.jsonl`)
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as ProgressEntry)
}

beforeEach(() => {
  setSystemTime(NOW)
  rmSync(DIR, { recursive: true, force: true })
  _resetProgressLogForTesting()
  _unbindProgressLogForTesting()
  _setHydraConfigForTesting(EMPTY_CONFIG)
  for (const id of [...registry.sessions.keys()]) registry.delete(id)
  for (const id of [...registry.threadToSession.keys()]) registry.deleteThread(id)
  for (const id of [...threadRegistry.threads.keys()]) threadRegistry.threads.delete(id)
  setDeliveryGate(() => undefined)
  bindProgressLog()
})

afterEach(() => {
  setSystemTime()
  _unbindProgressLogForTesting()
  setDeliveryGate(undefined)
  rmSync(DIR, { recursive: true, force: true })
  _setHydraConfigForTesting(undefined)
  for (const id of [...registry.sessions.keys()]) registry.delete(id)
  for (const id of [...registry.threadToSession.keys()]) registry.deleteThread(id)
  for (const id of [...threadRegistry.threads.keys()]) threadRegistry.threads.delete(id)
})

describe('setting, surviving, updating and lifting holds', () => {
  test('holds persist on thread and survive progress updates without hold fields, progress: null, overview rewrites and overview: null', () => {
    const s = makeSession('s1', 'lead')
    const r = apply(s, {
      in_flight: 'tracking', next: 'Watch certs', needs_you: [], holder: 'me',
      overview: { items: [{ key: 'CASE-42', move: 'Patch deploy', holder: 'me' }] },
      add_holds: [
        { key: 'CASE-42', dont: "don't deploy the new certs", until: 'the bank grants the role', by: { external: 'bank' } },
        { key: 'CASE-42', dont: "don't delete the old certs", until: 'a signed test call succeeds', by: 'me' },
      ],
    })
    expect(r.kind).toBe('set')
    const holds = threadRegistry.get(s.threadId)!.holds!
    expect(holds).toHaveLength(2)
    expect(holds[0].id).toMatch(/^h-[0-9a-f]{6}$/)
    if (r.kind === 'set') expect(r.note).toContain(holds[0].id)

    // Subsequent update without add_holds/lift_holds
    setSystemTime(NOW + 60_000)
    apply(s, { in_flight: 'moving on', next: 'Close case', needs_you: [], holder: 'me', overview: { items: [] } })
    expect(threadRegistry.get(s.threadId)!.holds).toHaveLength(2)

    // progress: null and overview: null both leave holds alone
    expect(apply(s, null).kind).toBe('keep')
    expect(threadRegistry.get(s.threadId)!.holds).toHaveLength(2)
    apply(s, { in_flight: 'clearing overview', next: 'Next work', needs_you: [], holder: 'me', overview: null })
    expect(threadRegistry.get(s.threadId)!.holds).toHaveLength(2)
  })

  test('same (key, dont): identical until+by is a no-op with no new log line; changed until or by updates in place, keeps id and logs a set', () => {
    const s = makeSession('s1', 'lead')
    apply(s, {
      in_flight: 'tracking', next: 'Watch', needs_you: [], holder: 'me',
      add_holds: [{ key: 'CASE-1', dont: "don't run the setup task", until: 'the PR is merged', by: 'you' }],
    })
    const id = threadRegistry.get(s.threadId)!.holds![0].id
    const setLogsAfterFirst = readLog().filter(e => e.hold?.action === 'set')
    expect(setLogsAfterFirst).toHaveLength(1)

    // Identical until and by -> no-op, no extra log line
    setSystemTime(NOW + 60_000)
    apply(s, {
      in_flight: 'tracking', next: 'Watch', needs_you: [], holder: 'me',
      add_holds: [{ key: 'case-1', dont: "Don't  run the setup task", until: 'the PR is merged', by: 'you' }],
    })
    expect(threadRegistry.get(s.threadId)!.holds).toHaveLength(1)
    expect(threadRegistry.get(s.threadId)!.holds![0].id).toBe(id)
    expect(readLog().filter(e => e.hold?.action === 'set')).toHaveLength(1)

    // Changed until -> updates in place, keeps id, logs a new set
    setSystemTime(NOW + 120_000)
    apply(s, {
      in_flight: 'tracking', next: 'Watch', needs_you: [], holder: 'me',
      add_holds: [{ key: 'CASE-1', dont: "don't run the setup task", until: 'the PR is merged and deployed', by: 'you' }],
    })
    expect(threadRegistry.get(s.threadId)!.holds).toHaveLength(1)
    expect(threadRegistry.get(s.threadId)!.holds![0]).toMatchObject({ id, until: 'the PR is merged and deployed' })
    expect(readLog().filter(e => e.hold?.action === 'set')).toHaveLength(2)
  })

  test('refusals never hide a hold: bad progress states holds NOT set/lifted; bad hold stores progress and leads with refusal', () => {
    const s = makeSession('s1', 'lead')
    // Progress itself refused (missing holder) -> clearly states holds were NOT set
    const badProg = recordProgress(s, {
      in_flight: 'x', next: 'y', needs_you: [],
      add_holds: [{ dont: "don't ship", until: 'tests pass', by: 'me' }],
    } as any)
    expect(badProg.changed).toBe(false)
    expect(badProg.note).toContain('holds were NOT set')
    expect(threadRegistry.get(s.threadId)!.holds).toBeUndefined()

    // Valid progress + bad hold -> progress IS stored, refusal leads (and setProgress throws)
    expect(() => setProgress(s.sessionId, {
      progress: { in_flight: 'x', next: 'Step 1', needs_you: [], holder: 'me', add_holds: [{ dont: '', until: 'done', by: 'you' }] } as any,
    })).toThrow(/holds were NOT set/)
    expect(s.progress?.next).toBe('Step 1')
  })

  test('12-hold limit refuses the 13th and lists every active hold with its id', () => {
    const s = makeSession('s1', 'lead')
    const twelve = Array.from({ length: 12 }, (_, i) => ({ dont: `don't do action ${i + 1}`, until: `cond ${i + 1}`, by: 'me' as const }))
    apply(s, { in_flight: 'a', next: 'Step', needs_you: [], holder: 'me', add_holds: twelve })
    const active = threadRegistry.get(s.threadId)!.holds!
    expect(active).toHaveLength(12)

    const r = apply(s, {
      in_flight: 'a', next: 'Step 2', needs_you: [], holder: 'me',
      add_holds: [{ dont: "don't do action 13", until: 'cond 13', by: 'me' }],
    })
    expect(r.kind).toBe('set')
    if (r.kind === 'set') {
      expect(r.refused).toContain('max 12')
      expect(r.refused).toContain(active[0].id)
      expect(r.refused).toContain(active[11].id)
    }
    expect(threadRegistry.get(s.threadId)!.holds).toHaveLength(12)
  })

  test('thread_guest cannot set or lift holds on its host thread', async () => {
    const host = makeSession('host', 'lead')
    apply(host, {
      in_flight: 'a', next: 'Step', needs_you: [], holder: 'me',
      add_holds: [{ dont: "don't touch prod", until: 'approved', by: 'you' }],
    })
    const holdId = threadRegistry.get(host.threadId)!.holds![0].id
    const guest = makeSession('guest', 'critic', { threadId: host.threadId, sessionType: 'thread_guest' })

    const r1 = apply(guest, { in_flight: 'reviewing', next: 'Done', needs_you: [], holder: 'me', add_holds: [{ dont: 'x', until: 'y', by: 'me' }] })
    expect(r1.kind === 'set' && r1.refused).toContain('guest')
    const r2 = apply(guest, { in_flight: 'reviewing', next: 'Done', needs_you: [], holder: 'me', lift_holds: [{ id: holdId, reason: 'trying' }] })
    expect(r2.kind === 'set' && r2.refused).toContain('guest')
    expect(threadRegistry.get(host.threadId)!.holds).toHaveLength(1)
    // Guest never inherits host holds in turnOf, buildInitialPrompt, or /clear delivery
    expect(turnOf(guest)).not.toHaveProperty('holds')
    const guestPrompt = buildInitialPrompt({
      sessionId: 'guest', tmuxName: 'critic', threadId: host.threadId, topic: 'review', engine: 'claude',
      effectiveCwd: '/tmp', isHandoff: false, isFork: false, isResurrect: false, isResume: false, sessionType: 'thread_guest', opts: undefined,
    })
    expect(guestPrompt.prompt).not.toContain(holdId)
    const guestDelivered: string[] = []
    guest.holdsUntold = true
    guest.adapter = { isConnected: () => true, liveness: () => 'alive', deliver: async (_i: SessionInfo, m: { content: string }) => { guestDelivered.push(m.content); return { status: 'accepted', via: 'bridge' } } } as any
    await deliverToAdapter(guest, { type: 'notification', content: 'hi guest', meta: {} } as any, { connected: true })
    expect(guestDelivered[0]).toBe('hi guest')
  })

  test('mixed-outcome refusal is atomic on hold batches, surfaces applied hold IDs when overview fails, and restricted callers cannot probe other threads', () => {
    const a = makeSession('sa', 'alpha')
    const restricted = makeSession('sr', 'confined', { policy: { specialist: 's', restricted: true, tools: [], servers: [], id: 'p1' } as any })
    apply(a, {
      in_flight: 'w', next: 'n', needs_you: [], holder: 'me',
      add_holds: [{ dont: 'hold one', until: 'done', by: 'you' }],
    })
    const h1 = threadRegistry.get(a.threadId)!.holds![0].id

    // Atomic: valid lift + invalid add in the same call lifts NOTHING and names BOTH halves
    const atomic = apply(a, {
      in_flight: 'w', next: 'n', needs_you: [], holder: 'me',
      lift_holds: [{ id: h1, reason: 'done' }],
      add_holds: [{ dont: '', until: 'x', by: 'you' }],
    })
    expect(atomic.kind === 'set' && atomic.refused).toContain('holds were NOT set')
    expect(atomic.kind === 'set' && atomic.refused).toContain('holds were NOT lifted')
    expect(threadRegistry.get(a.threadId)!.holds).toHaveLength(1)

    // Reverse atomic: valid add + invalid lift sets NOTHING and names BOTH halves
    const atomicRev = apply(a, {
      in_flight: 'w', next: 'n', needs_you: [], holder: 'me',
      add_holds: [{ dont: 'should not set', until: 'never', by: 'you' }],
      lift_holds: [{ id: h1, reason: '' }],
    })
    expect(atomicRev.kind === 'set' && atomicRev.refused).toContain('holds were NOT lifted')
    expect(atomicRev.kind === 'set' && atomicRev.refused).toContain('holds were NOT set')
    expect(threadRegistry.get(a.threadId)!.holds).toHaveLength(1)

    // Valid add_holds + invalid overview: refusalLead includes the newly set hold id
    const mixed = apply(a, {
      in_flight: 'w', next: 'n', needs_you: [], holder: 'me',
      add_holds: [{ dont: 'hold two', until: 'later', by: 'me' }],
      overview: { items: [{ key: 'BAD', move: 'no holder' }] },
    })
    expect(mixed.kind).toBe('set')
    if (mixed.kind === 'set') {
      expect(mixed.refused).toContain('overview refused')
      const h2 = threadRegistry.get(a.threadId)!.holds![1].id
      expect(refusalLead(mixed)).toContain(h2)
    }

    // Item 6: unknown id refuses the whole batch and lists this thread's active holds;
    // unauthorized caller gets the exact same refusal for a real hold id on another thread as for a fake id
    const badId = apply(a, {
      in_flight: 'w', next: 'n', needs_you: [], holder: 'me',
      lift_holds: [{ id: 'h-doesntexist', reason: 'done' }],
      add_holds: [{ dont: 'must not set', until: 'later', by: 'you' }],
    })
    expect(badId.kind === 'set' && badId.refused).toContain('holds were NOT lifted')
    expect(badId.kind === 'set' && badId.refused).toContain('holds were NOT set')
    expect(badId.kind === 'set' && badId.refused).toContain(h1)
    expect(threadRegistry.get(a.threadId)!.holds).toHaveLength(2)

    const probeReal = apply(restricted, {
      in_flight: 'w', next: 'n', needs_you: [], holder: 'me',
      lift_holds: [{ id: h1, reason: 'probing' }],
    })
    const probeFake = apply(restricted, {
      in_flight: 'w', next: 'n', needs_you: [], holder: 'me',
      lift_holds: [{ id: 'h-fake99', reason: 'probing' }],
    })
    expect(probeReal.kind === 'set' && probeReal.refused).toBeTruthy()
    expect(probeFake.kind === 'set' && probeFake.refused).toBeTruthy()
    if (probeReal.kind === 'set' && probeFake.kind === 'set') {
      expect(probeReal.refused!.replace(h1, '<ID>')).toBe(probeFake.refused!.replace('h-fake99', '<ID>'))
    }
    // Same id twice in one lift_holds counts once (no "not found", one lift log line)
    const dupRes = apply(a, {
      in_flight: 'w', next: 'n', needs_you: [], holder: 'me',
      lift_holds: [{ id: h1, reason: 'done' }, { id: h1, reason: 'done' }],
    })
    expect(dupRes.kind === 'set' && dupRes.refused).toBeUndefined()
    expect(dupRes.kind === 'set' && dupRes.note).toContain(`hold ${h1} lifted`)
    expect(dupRes.kind === 'set' && dupRes.note).not.toContain('not found')
    expect(readLog().filter(e => e.hold?.action === 'lift' && e.hold.id === h1)).toHaveLength(1)
  })

  test('blocker 2 & item 9: /clear delivers holds as separate meta.active_holds (leaving operator text untouched), survives 3 bridge reconnects with launch id, and works when bridge sends no id', async () => {
    const s = makeSession('sr1', 'alpha', { claudeSessionId: 'cc-1' })
    apply(s, { in_flight: 'w', next: 'n', needs_you: [], holder: 'me', add_holds: [{ dont: 'wait for deploy', until: 'PR merges', by: 'you' }] })
    const holdId = threadRegistry.get(s.threadId)!.holds![0].id
    let curConv = 'cc-1'
    const delivered: Array<{ content: string; meta?: Record<string, string> }> = []
    s.adapter = {
      isConnected: () => true, liveness: () => 'alive', currentConversationId: () => curConv,
      deliver: async (_i: SessionInfo, m: { content: string; meta?: Record<string, string> }) => {
        delivered.push({ content: m.content, meta: m.meta ? { ...m.meta } : undefined })
        return { status: 'accepted', via: 'bridge' }
      },
    } as any

    await deliverToAdapter(s, { type: 'notification', content: 'operator msg 0', meta: { user: 'operator' } } as any, { connected: true })
    expect(delivered[0].content).toBe('operator msg 0')
    expect(delivered[0].meta?.active_holds).toBeUndefined()

    // /clear -> conversation moves to cc-2
    curConv = 'cc-2'
    await deliverToAdapter(s, { type: 'notification', content: 'operator msg 1', meta: { user: 'operator' } } as any, { connected: true })
    expect(delivered[1].content).toBe('operator msg 1')
    expect(delivered[1].meta?.active_holds).toContain(holdId)
    expect(delivered[1].meta?.active_holds).toContain('the operator')
    expect(s.claudeSessionId).toBe('cc-1')

    // 3 bridge reconnects sending old launch-time claudeSessionId 'cc-1'
    for (let i = 0; i < 3; i++) {
      const fakeConn: any = { sourceHost: 'local', socket: { write: () => true, end: () => {}, destroy: () => {}, destroyed: false } }
      bridgeServerTest!.handleBridgeMessage(fakeConn, JSON.stringify({ type: 'register', sessionId: s.sessionId, claudeSessionId: 'cc-1' }))
      transport.delete(s.sessionId)
      await deliverToAdapter(s, { type: 'notification', content: `after reconnect ${i}`, meta: { user: 'operator' } } as any, { connected: true })
      expect(delivered[2 + i].meta?.active_holds).toBeUndefined()
    }

    // Bridge sends NO id on reconnect; discovery writes new id 'bb-2' to claudeSessionId before delivery -> STILL told once
    const s2 = makeSession('sr2', 'beta', { claudeSessionId: 'bb-1' })
    apply(s2, { in_flight: 'w', next: 'n', needs_you: [], holder: 'me', add_holds: [{ dont: 'do not delete', until: 'verified', by: 'me' }] })
    const holdId2 = threadRegistry.get(s2.threadId)!.holds![0].id
    let curConv2 = 'bb-1'
    const delivered2: Array<{ content: string; meta?: Record<string, string> }> = []
    s2.adapter = {
      isConnected: () => true, liveness: () => 'alive', currentConversationId: () => curConv2,
      deliver: async (_i: SessionInfo, m: { content: string; meta?: Record<string, string> }) => {
        delivered2.push({ content: m.content, meta: m.meta ? { ...m.meta } : undefined })
        return { status: 'accepted', via: 'bridge' }
      },
    } as any
    await deliverToAdapter(s2, { type: 'notification', content: 'msg 0', meta: {} } as any, { connected: true })
    curConv2 = 'bb-2'
    const discSpy = spyOn(claudeEngine, 'discoverClaudeSessionId').mockReturnValue('bb-2')
    try {
      const fakeConn: any = { sourceHost: 'local', socket: { write: () => true, end: () => {}, destroy: () => {}, destroyed: false } }
      bridgeServerTest!.handleBridgeMessage(fakeConn, JSON.stringify({ type: 'register', sessionId: s2.sessionId }))
      transport.delete(s2.sessionId)
    } finally { discSpy.mockRestore() }
    expect(s2.claudeSessionId).toBe('bb-2')
    await deliverToAdapter(s2, { type: 'notification', content: 'msg after no-id reconnect', meta: {} } as any, { connected: true })
    expect(delivered2[1].content).toBe('msg after no-id reconnect')
    expect(delivered2[1].meta?.active_holds).toContain(holdId2)
    await deliverToAdapter(s2, { type: 'notification', content: 'msg 2', meta: {} } as any, { connected: true })
    expect(delivered2[2].meta?.active_holds).toBeUndefined()
  })

  test('item 5: tools relaunch sets holdsUntold only on resumed, not when falling back to forked', async () => {
    const idleAdapter = {
      isConnected: () => true, liveness: () => 'alive', toolsFixedAtLaunch: true,
      turn: () => ({ live: 'idle', liveSince: NOW - 5 * 60_000 }), pendingWakeup: () => 'none',
    } as any
    const old1 = makeSession('rold1', 'alpha', { adapter: idleAdapter })
    apply(old1, { in_flight: 'w', next: 'n', needs_you: [], holder: 'me', add_holds: [{ dont: 'wait', until: 'done', by: 'you' }] })
    const forked = makeSession('rnew1', 'alpha', { threadId: old1.threadId, adapter: idleAdapter })
    registry.setThread(old1.threadId, old1.sessionId)
    markToolsDue([old1], 'h-tools-fork', NOW - 10 * 60_000)

    const reviveSpy = spyOn(recoveryMod, 'reviveThread').mockResolvedValueOnce({
      ok: true, method: 'forked', lastTmuxName: 'alpha',
      result: { sessionId: forked.sessionId, name: forked.tmuxName, threadId: old1.threadId, url: '' },
    })
    try {
      const resFork = await relaunchInThread({ tmuxName: old1.tmuxName, sessionId: old1.sessionId, threadId: old1.threadId }, 'tools', 'tools')
      expect(resFork.ok).toBe(true)
      expect(forked.holdsUntold).toBeUndefined()

      // Resumed DOES set holdsUntold
      const old2 = makeSession('rold2', 'beta', { adapter: idleAdapter })
      apply(old2, { in_flight: 'w', next: 'n', needs_you: [], holder: 'me', add_holds: [{ dont: 'wait 2', until: 'done', by: 'you' }] })
      const resumed = makeSession('rnew2', 'beta', { threadId: old2.threadId, adapter: idleAdapter })
      registry.setThread(old2.threadId, old2.sessionId)
      markToolsDue([old2], 'h-tools-resume', NOW - 10 * 60_000)
      reviveSpy.mockResolvedValueOnce({
        ok: true, method: 'resumed', lastTmuxName: 'beta',
        result: { sessionId: resumed.sessionId, name: resumed.tmuxName, threadId: old2.threadId, url: '' },
      })
      const resResume = await relaunchInThread({ tmuxName: old2.tmuxName, sessionId: old2.sessionId, threadId: old2.threadId }, 'tools', 'tools')
      expect(resResume.ok).toBe(true)
      expect(resumed.holdsUntold).toBe(true)
    } finally { reviveSpy.mockRestore() }
  })

  test('item 8: ThreadRegistry.boot drops malformed stored holds (logging id and text) and keeps key: null', () => {
    const threadsFile = join(STATE_DIR, 'threads.json')
    const validHold = { id: 'h-good01', dont: 'keep this', until: 'ready', by: 'you' as const, setAt: NOW, setBy: 'alpha' }
    const nullKeyHold = { id: 'h-nullk1', dont: 'keep null key', until: 'ready', by: 'you' as const, key: null, setAt: NOW + 1, setBy: 'alpha' }
    writeFileSync(threadsFile, JSON.stringify([{
      threadId: 'th-corrupt',
      topic: 'work',
      respawnCount: 0,
      createdAt: NOW,
      lastActive: NOW,
      totalMessages: 0,
      sessionHistory: [],
      holds: [
        validHold,
        nullKeyHold,
        null,
        { id: 'h-bad1', dont: 123, until: 'x', by: 'you', setAt: NOW, setBy: 'a' },
        { id: 'h-bad2', dont: 'do not deploy before audit', until: 'y', by: 'bogus', setAt: NOW, setBy: 'a' },
        { id: 'h-bad3', dont: 'check billing first', until: 'y', by: 'you', setAt: 'not-a-num', setBy: 'a' },
      ],
    }]))
    const errs: string[] = []
    const errSpy = spyOn(process.stderr, 'write').mockImplementation((chunk: any) => { errs.push(String(chunk)); return true })
    try {
      threadRegistry.boot(registry)
    } finally { errSpy.mockRestore() }
    const loaded = threadRegistry.get('th-corrupt')
    expect(loaded?.holds).toEqual([
      validHold,
      { id: 'h-nullk1', dont: 'keep null key', until: 'ready', by: 'you', setAt: NOW + 1, setBy: 'alpha' },
    ])
    const logged = errs.join('')
    expect(logged).toContain('dropped 4 malformed hold')
    expect(logged).toContain('h-bad2')
    expect(logged).toContain('do not deploy before audit')
    expect(logged).toContain('h-bad3')
    expect(logged).toContain('check billing first')
  })

  test('item 10: respawnInNewThread through real doSpawnSession passes holds as promptPrefix (no flag parsing, outside <request>, not persisted in topic)', async () => {
    const oldThread = makeThread('th-gone', {
      topic: 'finish the migration',
      waits: [{ id: 'w-move01', at: NOW + 3_600_000, why: 'the backup', setAt: NOW, setBy: 'alpha' }],
      holds: [{ id: 'h-move01', dont: 'never --phase-budget 5m restart', until: 'backup completes', by: 'you', setAt: NOW, setBy: 'alpha' }],
      sessionHistory: [{ sessionId: 'old-s', tmuxName: 'alpha', startedAt: NOW - 10_000, endedAt: NOW - 5_000, originType: 'spawn', messageCount: 0, engine: 'claude' }],
    })
    const fakeTmux = withFakeTmux()
    const launched: LaunchInput[] = []
    const origClaude = engines.claude
    const origGw = { send: (gateway as any).send, react: (gateway as any).react, edit: (gateway as any).edit, fetchChannel: (gateway as any).fetchChannel, getThreadUrl: (gateway as any).getThreadUrl, createThread: (gateway as any).createThread }
    const origCwd = process.env.SPAWN_CWD
    const errs: string[] = []
    const errSpy = spyOn(process.stderr, 'write').mockImplementation((chunk: any) => { errs.push(String(chunk)); return true })
    engines.claude = {
      ...origClaude,
      launch: async (input: LaunchInput) => { launched.push(input); return { provider: 'claude', model: input.model, identity: { claudeSessionId: 'cc-new' } } },
      liveness: () => 'alive',
    } as any
    ;(gateway as any).send = async (c: string) => ({ id: 'm-new', channelId: c })
    ;(gateway as any).react = async () => {}
    ;(gateway as any).edit = async () => {}
    ;(gateway as any).fetchChannel = async () => ({ isThread: true, isDM: false, parentId: 'ch-1' })
    ;(gateway as any).getThreadUrl = async () => 'https://discord.com/channels/100/th-fresh'
    ;(gateway as any).createThread = async () => ({ id: 'th-fresh' })
    process.env.SPAWN_CWD = process.cwd()
    try {
      const outcome = await reviveThread({ thread: oldThread, backoffKey: 'test-move-real', newThreadIn: 'ch-1' })
      expect(outcome.ok).toBe(true)
      expect(launched).toHaveLength(1)
      const prompt = launched[0].prompt
      expect(prompt).toContain('the backup'); expect(oldThread.waits).toBeUndefined()
      expect(outcome.ok && threadRegistry.get(outcome.result.threadId)?.waits?.map(w => w.id)).toEqual(['w-move01'])
      // 1. Hold text is NOT parsed as launch flags: stays verbatim and sets no phase budget
      expect(prompt).toContain('never --phase-budget 5m restart')
      const newSession = outcome.ok ? registry.get(outcome.result.sessionId) : undefined
      expect(newSession?.budgetDeadline).toBeUndefined()
      // 2. Hold text sits outside <request>...</request>
      const reqMatch = prompt.match(/<request>[\s\S]*?<\/request>/)
      expect(reqMatch).toBeTruthy()
      expect(reqMatch![0]).not.toContain('h-move01')
      expect(reqMatch![0]).not.toContain('never --phase-budget 5m restart')
      // 3. Holds moved to new thread with log line, and NOT stored in newThread.topic (so lifting + forking never resurrects them)
      const freshThreadId = outcome.ok ? outcome.result.threadId : ''
      const freshThread = threadRegistry.get(freshThreadId)!
      expect(freshThread.holds).toEqual([expect.objectContaining({ id: 'h-move01' })])
      expect(oldThread.holds).toBeUndefined()
      expect(freshThread.topic).not.toContain('h-move01')
      expect(freshThread.topic).not.toContain('never --phase-budget 5m restart')
      expect(errs.join('')).toContain('moved 1 active hold')

      // Lift the hold, then build a fork prompt from freshThread.topic: lifted hold must NOT come back
      apply(newSession!, { in_flight: 'done', next: 'done', needs_you: [], holder: 'me', lift_holds: [{ id: 'h-move01', reason: 'backup completed' }] })
      expect(freshThread.holds).toBeUndefined()
      const forkPrompt = buildInitialPrompt({
        sessionId: 'fork-s', tmuxName: 'beta', threadId: freshThread.threadId, topic: freshThread.topic,
        engine: 'claude', effectiveCwd: process.cwd(), originFrom: newSession!.tmuxName,
        isHandoff: false, isFork: true, isResurrect: false, isResume: false, opts: undefined,
      })
      expect(forkPrompt.prompt).not.toContain('h-move01')
      expect(forkPrompt.prompt).not.toContain('never --phase-budget 5m restart')
    } finally {
      engines.claude = origClaude
      Object.assign(gateway as any, origGw)
      if (origCwd === undefined) delete process.env.SPAWN_CWD; else process.env.SPAWN_CWD = origCwd
      fakeTmux.restore()
      errSpy.mockRestore()
    }
  })

  test('direct tmux /clear keeps holds pending if first delivery is not accepted, then delivers on retry', async () => {
    const s = makeSession('sc', 'alpha', { claudeSessionId: 'cc-1' })
    apply(s, { in_flight: 'w', next: 'n', needs_you: [], holder: 'me', add_holds: [{ dont: 'wait', until: 'ready', by: 'you' }] })
    const holdId = threadRegistry.get(s.threadId)!.holds![0].id
    const delivered: Array<{ content: string; meta?: Record<string, string> }> = []
    let accept = false
    s.adapter = {
      isConnected: () => true, liveness: () => 'alive', currentConversationId: () => 'cc-2',
      deliver: async (_i: SessionInfo, m: { content: string; meta?: Record<string, string> }) => {
        delivered.push({ content: m.content, meta: m.meta ? { ...m.meta } : undefined })
        return accept ? { status: 'accepted', via: 'bridge' } : { status: 'rejected', retryable: true, reason: 'busy' }
      },
    } as any

    await deliverToAdapter(s, { type: 'notification', content: 'try 1', meta: {} } as any, { connected: true })
    expect(s.claudeSessionId).toBe('cc-1')
    accept = true
    await deliverToAdapter(s, { type: 'notification', content: 'try 2', meta: {} } as any, { connected: true })
    expect(delivered[1].content).toBe('try 2')
    expect(delivered[1].meta?.active_holds).toContain(holdId)
    expect(s.claudeSessionId).toBe('cc-1')
  })

  test('onThreadDeleted drops holds and logs thread destroyed even with decisions disabled', () => {
    const s = makeSession('sd', 'alpha')
    apply(s, { in_flight: 'w', next: 'n', needs_you: [], holder: 'me', add_holds: [{ dont: 'do not run', until: 'approved', by: 'you' }] })
    const holdId = threadRegistry.get(s.threadId)!.holds![0].id
    const t = threadRegistry.get(s.threadId)!
    t.sessionHistory.push({ sessionId: 'sd', tmuxName: 'alpha', startedAt: NOW, endedAt: NOW + 1000, originType: 'spawn', messageCount: 0, engine: 'claude' })
    registry.delete('sd')
    registry.deleteThread(s.threadId)

    setSystemTime(NOW + 5000)
    onThreadDeleted(s.threadId)
    expect(t.holds).toBeUndefined()
    expect(endedThreadHolds()).toEqual([])
    expect(readLog().find(e => e.hold?.id === holdId && e.hold.action === 'lift')).toMatchObject({
      session: 'alpha',
      hold: { action: 'lift', id: holdId, reason: 'thread destroyed' },
    })
  })

  test('an ended child thread keeps its hold on endedThreadHolds, and its parent by authority can lift it while an unrelated session cannot', () => {
    const lead = makeSession('lead', 'lead')
    const unrelated = makeSession('other', 'other')
    const child = makeSession('child', 'alpha', { parentId: 'lead' })
    const childThread = threadRegistry.get(child.threadId)!
    childThread.sessionHistory.push({
      sessionId: 'child', tmuxName: 'alpha', startedAt: NOW, originType: 'spawn', parentId: 'lead', spawnerThreadId: lead.threadId, messageCount: 0, engine: 'claude',
    })

    // Parent follows child for CASE-42 so unkeyed hold logs with `for`
    apply(lead, {
      in_flight: 'coordinating', next: 'Watch', needs_you: [], holder: 'me',
      overview: { items: [{ key: 'CASE-42', builder: 'alpha', move: 'Work' }] },
    })
    apply(child, {
      in_flight: 'working', next: 'Finish', needs_you: [], holder: 'me',
      add_holds: [{ dont: "don't do the real catch-up", until: 'the dry run counts are read', by: 'me' }],
    })
    const holdId = childThread.holds![0].id
    expect(readLog().find(e => e.hold?.action === 'set')).toMatchObject({
      session: 'alpha',
      turn: true,
      for: [{ session: 'lead', key: 'CASE-42' }],
    })

    // Child ends (killed, no live occupant)
    childThread.sessionHistory[0].endedAt = NOW + 60_000
    registry.delete('child')
    registry.deleteThread(child.threadId)

    // Hold stays visible via endedThreadHolds
    expect(endedThreadHolds()).toEqual([
      expect.objectContaining({ id: holdId, session: { name: 'alpha', url: childThread.threadUrl!, ended: true } }),
    ])

    // Unrelated session is refused with the same message as an unknown id (no existence leak)
    setSystemTime(NOW + 120_000)
    const denied = apply(unrelated, {
      in_flight: 'x', next: 'y', needs_you: [], holder: 'me',
      lift_holds: [{ id: holdId, reason: 'not mine' }],
    })
    const deniedFake = apply(unrelated, {
      in_flight: 'x', next: 'y', needs_you: [], holder: 'me',
      lift_holds: [{ id: 'h-000000', reason: 'not mine' }],
    })
    expect(denied.kind === 'set' && denied.refused).toContain('holds were NOT lifted')
    if (denied.kind === 'set' && deniedFake.kind === 'set') {
      expect(denied.refused!.replace(holdId, '<ID>')).toBe(deniedFake.refused!.replace('h-000000', '<ID>'))
    }
    expect(childThread.holds).toHaveLength(1)

    // Parent above by authority lifts it cleanly and progress log records who lifted it
    setSystemTime(NOW + 180_000)
    const lifted = apply(lead, {
      in_flight: 'coordinating', next: 'Done', needs_you: [], holder: 'me',
      lift_holds: [{ id: holdId, reason: 'dry run counts verified by lead' }],
    })
    expect(lifted.kind === 'set' && lifted.refused).toBeUndefined()
    expect(childThread.holds).toBeUndefined()
    expect(endedThreadHolds()).toEqual([])
    const liftEntry = readLog().find(e => e.hold?.action === 'lift')
    expect(liftEntry).toMatchObject({
      session: 'lead',
      hold: { action: 'lift', id: holdId, reason: 'dry run counts verified by lead', of_session: 'alpha', of_thread: child.threadId },
    })
  })
})

describe('start context tells successor active holds across every restart and /clear path', () => {
  test('handoff, respawn/resurrect, fork/recovery, fresh revive, resume notice and /clear all name active holds with id/dont/until/by', async () => {
    const s = makeSession('s1', 'alpha', { claudeSessionId: 'cc-1' })
    apply(s, {
      in_flight: 'working', next: 'Wait', needs_you: [], holder: 'me',
      add_holds: [{ key: 'CASE-7', dont: "don't run the setup task", until: 'the PR is merged and deployed', by: 'you' }],
    })
    const hold = threadRegistry.get(s.threadId)!.holds![0]
    const base = { sessionId: 's2', tmuxName: 'alpha', threadId: s.threadId, topic: 'work', engine: 'claude' as const, effectiveCwd: '/tmp', opts: undefined }

    // 1. Handoff
    const handoff = buildInitialPrompt({ ...base, originFrom: 'alpha', isHandoff: true, isFork: false, isResurrect: false, isResume: false })
    expect(handoff.prompt).toContain(hold.id)
    expect(handoff.prompt).toContain("don't run the setup task")
    expect(handoff.prompt).toContain('the PR is merged and deployed')

    // 2. Respawn / Resurrect
    const resurrect = buildInitialPrompt({ ...base, originFrom: 'alpha', isHandoff: false, isFork: false, isResurrect: true, isResume: false })
    expect(resurrect.prompt).toContain(hold.id)

    // 3. Crash recovery fork
    const fork = buildInitialPrompt({ ...base, originFrom: 'alpha', isHandoff: false, isFork: true, isResurrect: false, isResume: false })
    expect(fork.prompt).toContain(hold.id)

    // 4. Fresh revive in existing thread
    const revive = buildInitialPrompt({ ...base, isHandoff: false, isFork: false, isResurrect: false, isResume: false, opts: { existingThreadId: s.threadId } })
    expect(revive.prompt).toContain(hold.id)

    // 5. Resume (Codex/agy/omp via buildInitialPrompt & Claude via buildResumedNotice + withHoldsNotice)
    const resume = buildInitialPrompt({ ...base, isHandoff: false, isFork: false, isResurrect: false, isResume: true })
    expect(resume.prompt).toContain(hold.id)
    const claudeResume = withHoldsNotice(buildResumedNotice({ sessionId: 's2', threadId: s.threadId }), threadRegistry.get(s.threadId)?.holds)
    expect(claudeResume).toContain(hold.id)

    // 6. /clear via holdsUntold (keys: /clear or quiet relaunch) AND via changed currentConversationId (tmux /clear)
    const delivered: Array<{ content: string; meta?: Record<string, string> }> = []
    let convId = 'cc-1'
    s.adapter = {
      isConnected: () => true,
      liveness: () => 'alive',
      currentConversationId: () => convId,
      deliver: async (_info: SessionInfo, msg: { content: string; meta?: Record<string, string> }) => {
        delivered.push({ content: msg.content, meta: msg.meta ? { ...msg.meta } : undefined })
        return { status: 'accepted', via: 'bridge' }
      },
    } as any

    // Normal message without /clear does NOT repeat holds
    await deliverToAdapter(s, { type: 'notification', content: 'hi', meta: {} } as any, { connected: true })
    expect(delivered[0].content).toBe('hi')
    expect(delivered[0].meta?.active_holds).toBeUndefined()

    // keys: /clear sets holdsUntold -> next message carries active holds once in meta.active_holds
    s.holdsUntold = true
    await deliverToAdapter(s, { type: 'notification', content: 'after keys clear', meta: {} } as any, { connected: true })
    expect(delivered[1].content).toBe('after keys clear')
    expect(delivered[1].meta?.active_holds).toContain(hold.id)
    expect(s.holdsUntold).toBeUndefined()

    // Direct tmux /clear changes currentConversationId -> next message carries active holds once in meta.active_holds without mutating claudeSessionId
    convId = 'cc-2'
    await deliverToAdapter(s, { type: 'notification', content: 'after tmux clear', meta: {} } as any, { connected: true })
    expect(delivered[2].content).toBe('after tmux clear')
    expect(delivered[2].meta?.active_holds).toContain(hold.id)
    expect(s.claudeSessionId).toBe('cc-1')
  })

  test('turnOf, endedSessions, activeHoldsKillNote, and thread:destroyed progress log', () => {
    const s = makeSession('s-list', 'alpha')
    expect(turnOf(s)).not.toHaveProperty('holds')
    expect(activeHoldsKillNote(s.threadId)).toBeUndefined()

    apply(s, {
      in_flight: 'working', next: 'Wait', needs_you: [], holder: 'me',
      add_holds: [{ key: 'CASE-9', dont: "don't run cleanup", until: 'audit finishes', by: { external: 'security' } }],
    })
    const hold = threadRegistry.get(s.threadId)!.holds![0]
    expect(turnOf(s)).toMatchObject({
      holds: [{ id: hold.id, key: 'CASE-9', dont: "don't run cleanup", until: 'audit finishes', by: { external: 'security' } }],
    })
    expect(activeHoldsKillNote(s.threadId)).toContain(hold.id)
    expect(activeHoldsKillNote(s.threadId)).toContain("don't run cleanup")

    // End session -> endedSessions exposes the thread's active holds
    const t = threadRegistry.get(s.threadId)!
    t.sessionHistory.push({ sessionId: 's-list', tmuxName: 'alpha', startedAt: NOW, endedAt: NOW + 1000, originType: 'spawn', messageCount: 0, engine: 'claude' })
    registry.delete('s-list')
    registry.deleteThread(s.threadId)
    const ended = endedSessions(14, NOW + 2000, [t])
    expect(ended).toHaveLength(1)
    expect(ended[0].holds).toEqual([
      expect.objectContaining({ id: hold.id, key: 'CASE-9', dont: "don't run cleanup", until: 'audit finishes', by: { external: 'security' } }),
    ])

    // Destroying the thread logs a lift with reason 'thread destroyed'
    setSystemTime(NOW + 5000)
    emit('thread:destroyed', { threadId: s.threadId, droppedHolds: [hold], lastSession: 'alpha' })
    const destroyedEntry = readLog().find(e => e.hold?.action === 'lift' && e.hold.reason === 'thread destroyed')
    expect(destroyedEntry).toMatchObject({
      session: 'alpha',
      hold: { action: 'lift', id: hold.id, key: 'CASE-9', dont: "don't run cleanup", reason: 'thread destroyed' },
    })
  })
})
