// R1: auto-handoff climb markers survive daemon restarts on the session record and re-arm on drop below each line.
// R2: a complete session that receives new work from a person or another session counts as working again even with
// progress: null; hydra's own notices (PR watches, bindings, reactions) do not re-arm it.
import { describe, expect, test, beforeEach, afterEach, setSystemTime } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { autoHandoff, automaticHandoffSentence, isSessionComplete } from '../../app/auto-handoff.js'
import { applyProgress, recordProgress } from '../../app/progress.js'
import { deliverToSession } from '../../app/targets.js'
import { REACTION_META } from '../../app/reactions.js'
import { _resetDelivery, _setDeliveryDeps, deliverUserMessage, flushAllHeld } from '../../app/typed-delivery.js'
import { carryOver, recoveryCarry } from '../../app/lifecycle/channel.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { deliverToAdapter, setDeliveryGate, transport } from '../../sessions/bridge-transport.js'
import { noteDeferredWorkStarted } from '../../sessions/message-tally.js'
import { CodexEngine } from '../../engines/codex-engine.js'
import { CodexEngineAdapter, codexLaunchProcess } from '../../engines/codex-engine-adapter.js'
import { CodexPiggyback } from '../../sessions/codex-piggyback.js'
import { nowMs } from '../../shared/clock.js'
import { fakeAdapter } from './test-harness.js'

const ROOT = join(import.meta.dir, '..', '..')

/**
 * Run one fresh daemon boot + autoHandoff poll against `stateDir` in an isolated subprocess,
 * proving that persisted markers on `sessions.json` survive a real process restart (fresh module memory).
 */
function runFreshPoll(
  stateDir: string,
  opts: {
    sessionId: string
    pct: number
    now: number
    working?: boolean
    env?: Record<string, string>
    /** Optional second poll in the same process (e.g. cache handoff's 50-minute idle clock). */
    secondPoll?: { pct: number; now: number }
  },
): { nudges: string[]; asks: string[]; persisted: Record<string, unknown> | undefined } {
  const script = `
    import { readFileSync } from 'fs';
    import { join } from 'path';
    import { registry } from './sessions/registry.ts';
    import { transport } from './sessions/bridge-transport.ts';
    import { autoHandoff } from './app/auto-handoff.ts';
    import { gateway } from './infra/config.ts';

    const opts = JSON.parse(process.env.POLL_OPTS);
    gateway.send = async () => ({ id: 'm1' });
    const info = registry.get(opts.sessionId);
    if (!info) throw new Error('session missing after restart: ' + opts.sessionId);
    info.adapter = {
      ...info.adapter,
      turn: () => ({ live: opts.working ? 'working' : 'idle' }),
      usage: () => ({ usedTokens: 0, contextWindow: 0, percent: opts.pct }),
    };
    const nudges = [];
    const asks = [];
    transport.bridges.set(info.sessionId, {});
    transport.sendOrQueue = (sid, msg) => {
      if (sid !== info.sessionId) return;
      const content = String(msg.content || '');
      if (content.includes('Start converging')) nudges.push(content);
      else if (content.includes('handoff') || content.includes('Handoff')) asks.push(content);
    };
    autoHandoff(info, opts.pct, opts.now);
    if (opts.secondPoll) autoHandoff(info, opts.secondPoll.pct, opts.secondPoll.now);
    const saved = JSON.parse(readFileSync(join(process.env.HYDRA_STATE_DIR, 'sessions.json'), 'utf8'));
    const rec = saved.find(r => r.sessionId === opts.sessionId);
    console.log(JSON.stringify({ nudges, asks, persisted: rec?.autoHandoff }));
    process.exit(0);
  `
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HYDRA_STATE_DIR: stateDir,
    CHAT_PLATFORM: 'discord',
    POLL_OPTS: JSON.stringify(opts),
    ...(opts.env ?? {}),
  }
  const p = Bun.spawnSync(['bun', '-e', script], { cwd: ROOT, env, timeout: 30_000 })
  expect(p.exitCode, p.stderr.toString()).toBe(0)
  const line = p.stdout.toString().trim().split('\n').at(-1)!
  return JSON.parse(line)
}

function seedDiskState(stateDir: string, session: Record<string, unknown>): void {
  writeFileSync(join(stateDir, '.env'), 'DISCORD_BOT_TOKEN=test-tok\nDEFAULT_SESSION_CHANNEL=000000000000000000\n')
  writeFileSync(join(stateDir, 'sessions.json'), JSON.stringify([session], null, 2) + '\n')
  writeFileSync(join(stateDir, 'threads.json'), JSON.stringify([{
    threadId: session.threadId,
    topic: 'topic',
    respawnCount: 0,
    createdAt: session.createdAt,
    lastActive: session.lastActive,
    lastHeard: session.createdAt,
    totalMessages: 0,
    sessionHistory: [{
      sessionId: session.sessionId,
      tmuxName: session.tmuxName,
      originType: 'spawn',
      startedAt: session.createdAt,
      messageCount: 0,
      engine: 'claude',
    }],
  }], null, 2) + '\n')
}

describe('R1: auto-handoff climb markers persist across restarts', () => {
  let dir: string
  const BASE = 1_770_000_000_000
  const MIN = 60_000

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'auto-handoff-r1-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  test('converge nudge fires once across daemon restarts and re-arms after dropping below the line', () => {
    const sid = 'sess-r1-converge'
    seedDiskState(dir, {
      sessionId: sid, topic: 'topic', threadId: 'T-r1-1',
      createdAt: BASE, lastActive: BASE, tmuxName: 'r1-converge',
      listening: false, engine: 'claude', sessionType: 'thread_owner',
    })
    const env = { AUTO_CONVERGE_PCT: '30', AUTO_HANDOFF_FULL: '0', AUTO_HANDOFF_CACHE: '0' }

    const first = runFreshPoll(dir, { sessionId: sid, pct: 35, now: BASE + MIN, env })
    expect(first.nudges).toHaveLength(1)
    expect(first.persisted).toEqual({ convergeTold: true })

    // Simulated daemon restart (fresh process, empty in-memory state): must NOT nudge again.
    const afterRestart = runFreshPoll(dir, { sessionId: sid, pct: 35, now: BASE + 6 * MIN, env })
    expect(afterRestart.nudges).toHaveLength(0)
    expect(afterRestart.persisted).toEqual({ convergeTold: true })

    // Compaction / /clear drops context below 30%: clears mark on disk.
    const dropped = runFreshPoll(dir, { sessionId: sid, pct: 15, now: BASE + 11 * MIN, env })
    expect(dropped.nudges).toHaveLength(0)
    expect(dropped.persisted).toBeUndefined()

    // Restart again, then climb past 30%: nudged once again.
    const reclimb = runFreshPoll(dir, { sessionId: sid, pct: 32, now: BASE + 16 * MIN, env })
    expect(reclimb.nudges).toHaveLength(1)
    expect(reclimb.persisted).toEqual({ convergeTold: true })
  }, 30_000)

  test('full handoff sets convergeTold at/above the converge line, persists across restart (no re-ask and no spurious nudge), and re-arms on drop', () => {
    const sid = 'sess-r1-full'
    seedDiskState(dir, {
      sessionId: sid, topic: 'topic', threadId: 'T-r1-2',
      createdAt: BASE, lastActive: BASE, tmuxName: 'r1-full',
      listening: false, engine: 'claude', sessionType: 'thread_owner',
    })
    const env = { AUTO_CONVERGE_PCT: '30', AUTO_HANDOFF_FULL: '1', AUTO_HANDOFF_FULL_PCT: '40', AUTO_HANDOFF_CACHE: '0' }

    // Jumps straight to 45% while idle: full handoff asks once and sets convergeTold to mute a redundant nudge.
    const first = runFreshPoll(dir, { sessionId: sid, pct: 45, now: BASE + MIN, env })
    expect(first.asks).toHaveLength(1)
    expect(first.nudges).toHaveLength(0)
    expect(first.persisted).toEqual({ fullAsked: true, convergeTold: true })

    // Restart while still at 45%: neither re-asked nor sent a spurious converge nudge.
    const afterRestart = runFreshPoll(dir, { sessionId: sid, pct: 45, now: BASE + 6 * MIN, env })
    expect(afterRestart.asks).toHaveLength(0)
    expect(afterRestart.nudges).toHaveLength(0)
    expect(afterRestart.persisted).toEqual({ fullAsked: true, convergeTold: true })

    // Drop below both lines (15%) clears fullAsked and convergeTold cleanly on disk.
    const dropped = runFreshPoll(dir, { sessionId: sid, pct: 15, now: BASE + 11 * MIN, env })
    expect(dropped.asks).toHaveLength(0)
    expect(dropped.nudges).toHaveLength(0)
    expect(dropped.persisted).toBeUndefined()

    // Climb to 35% while working: converge nudge fires again; climb to 45% idle: full ask fires again.
    const nudgedAgain = runFreshPoll(dir, { sessionId: sid, pct: 35, now: BASE + 16 * MIN, working: true, env })
    expect(nudgedAgain.nudges).toHaveLength(1)
    expect(nudgedAgain.asks).toHaveLength(0)

    const askedAgain = runFreshPoll(dir, { sessionId: sid, pct: 45, now: BASE + 21 * MIN, env })
    expect(askedAgain.asks).toHaveLength(1)
    expect(askedAgain.nudges).toHaveLength(0)
  }, 30_000)

  test('cache handoff persists across restart and re-arms after dropping below 50%', () => {
    const sid = 'sess-r1-cache'
    seedDiskState(dir, {
      sessionId: sid, topic: 'topic', threadId: 'T-r1-3',
      createdAt: BASE, lastActive: BASE, tmuxName: 'r1-cache',
      listening: false, engine: 'claude', sessionType: 'thread_owner',
    })
    const env = { AUTO_CONVERGE_PCT: '', AUTO_HANDOFF_FULL: '0', AUTO_HANDOFF_CACHE: '1' }

    const first = runFreshPoll(dir, {
      sessionId: sid, pct: 55, now: BASE + MIN,
      secondPoll: { pct: 55, now: BASE + 55 * MIN },
      env,
    })
    expect(first.asks).toHaveLength(1)
    expect(first.persisted).toEqual({ cacheAsked: true })

    // Restart and stay idle another 55m at 55%: NOT asked a second time.
    const afterRestart = runFreshPoll(dir, {
      sessionId: sid, pct: 55, now: BASE + 60 * MIN,
      secondPoll: { pct: 55, now: BASE + 115 * MIN },
      env,
    })
    expect(afterRestart.asks).toHaveLength(0)
    expect(afterRestart.persisted).toEqual({ cacheAsked: true })

    // Drop below 50% clears cacheAsked; next climb + 50m idle asks again.
    const dropped = runFreshPoll(dir, { sessionId: sid, pct: 40, now: BASE + 120 * MIN, env })
    expect(dropped.persisted).toBeUndefined()

    const reclimb = runFreshPoll(dir, {
      sessionId: sid, pct: 55, now: BASE + 125 * MIN,
      secondPoll: { pct: 55, now: BASE + 180 * MIN },
      env,
    })
    expect(reclimb.asks).toHaveLength(1)
  }, 30_000)

  test('recoveryCarry preserves autoHandoff and lastWorkAt for resume while carryOver for handoff omits them', () => {
    const dead = {
      sessionId: 'sess-carry', topic: 't', threadId: 'T-carry',
      createdAt: BASE, lastActive: BASE, tmuxName: 'carry-test',
      listening: false, engine: 'claude', sessionType: 'thread_owner',
      adapter: fakeAdapter(),
      lastWorkAt: BASE + 5_000,
      autoHandoff: { convergeTold: true as const, fullAsked: true as const },
    } as SessionInfo
    expect((carryOver(dead) as Record<string, unknown>).autoHandoff).toBeUndefined()
    expect((carryOver(dead) as Record<string, unknown>).lastWorkAt).toBeUndefined()
    expect((recoveryCarry(dead) as Record<string, unknown>).autoHandoff).toEqual({ convergeTold: true, fullAsked: true })
    expect((recoveryCarry(dead) as Record<string, unknown>).lastWorkAt).toBe(BASE + 5_000)
  })

  test('disabling AUTO_* clears persisted marks, and full handoff below 50% does not suppress later 50% cache handoff', () => {
    const sid = 'sess-r1-toggle'
    seedDiskState(dir, {
      sessionId: sid, topic: 'topic', threadId: 'T-r1-4',
      createdAt: BASE, lastActive: BASE, tmuxName: 'r1-toggle',
      listening: false, engine: 'claude', sessionType: 'thread_owner',
    })
    // Full ask at 35% (< 50% cache line) with AUTO_HANDOFF_CACHE=1: sets fullAsked + convergeTold, NOT cacheAsked.
    const lowFull = runFreshPoll(dir, {
      sessionId: sid, pct: 35, now: BASE + MIN,
      env: { AUTO_CONVERGE_PCT: '30', AUTO_HANDOFF_FULL: '1', AUTO_HANDOFF_FULL_PCT: '35', AUTO_HANDOFF_CACHE: '1' },
    })
    expect(lowFull.asks).toHaveLength(1)
    expect(lowFull.persisted).toEqual({ fullAsked: true, convergeTold: true })

    // Climbing past 50% and idling 50m still fires cache handoff (was not suppressed by the 35% full ask).
    const laterCache = runFreshPoll(dir, {
      sessionId: sid, pct: 55, now: BASE + 5 * MIN,
      secondPoll: { pct: 55, now: BASE + 60 * MIN },
      env: { AUTO_CONVERGE_PCT: '30', AUTO_HANDOFF_FULL: '1', AUTO_HANDOFF_FULL_PCT: '35', AUTO_HANDOFF_CACHE: '1' },
    })
    expect(laterCache.asks).toHaveLength(1)
    expect(laterCache.persisted).toEqual({ fullAsked: true, convergeTold: true, cacheAsked: true })

    // Disabling all three AUTO_* knobs clears persisted marks cleanly on disk.
    const disabled = runFreshPoll(dir, {
      sessionId: sid, pct: 55, now: BASE + 65 * MIN,
      env: { AUTO_CONVERGE_PCT: '', AUTO_HANDOFF_FULL: '0', AUTO_HANDOFF_CACHE: '0' },
    })
    expect(disabled.persisted).toBeUndefined()
  }, 30_000)
})

describe('R2: messages from people or sessions re-arm complete sessions; hydra notices do not', () => {
  let seq = 0
  const createdSessions: string[] = []
  const createdThreads: string[] = []
  const savedEnv: Record<string, string | undefined> = {}
  let origSendOrQueue: typeof transport.sendOrQueue
  let origPersist: typeof registry.persist
  let origThreadPersist: typeof threadRegistry.persist
  let notices: Array<{ sid: string; content: string }> = []

  beforeEach(() => {
    for (const k of ['AUTO_CONVERGE_PCT', 'AUTO_HANDOFF_FULL', 'AUTO_HANDOFF_FULL_PCT', 'AUTO_HANDOFF_CACHE']) {
      savedEnv[k] = process.env[k]
    }
    setDeliveryGate(() => undefined)
    origSendOrQueue = transport.sendOrQueue
    origPersist = registry.persist
    origThreadPersist = threadRegistry.persist
    ;(registry as unknown as { persist: () => void }).persist = () => {}
    ;(threadRegistry as unknown as { persist: () => void }).persist = () => {}
    notices = []
    transport.sendOrQueue = ((sid: string, msg: { content?: unknown }) => {
      notices.push({ sid, content: String(msg.content ?? '') })
    }) as typeof transport.sendOrQueue
  })

  afterEach(() => {
    setSystemTime()
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v
    }
    transport.sendOrQueue = origSendOrQueue
    ;(registry as unknown as { persist: () => void }).persist = origPersist
    ;(threadRegistry as unknown as { persist: () => void }).persist = origThreadPersist
    for (const id of createdSessions) { registry.delete(id); transport.bridges.delete(id) }
    for (const t of createdThreads) threadRegistry.threads.delete(t)
    createdSessions.length = 0
    createdThreads.length = 0
  })

  function makeCompleteSession(completeAt: number, extra: Partial<SessionInfo> = {}): SessionInfo {
    const n = ++seq
    const info: SessionInfo = {
      sessionId: `sess-r2-${n}`,
      topic: 'topic',
      threadId: `thread-r2-${n}`,
      createdAt: completeAt - 10_000,
      lastActive: completeAt,
      tmuxName: `r2-${n}`,
      listening: false,
      engine: 'claude',
      adapter: fakeAdapter({
        turn: () => ({ live: 'idle' }),
        isConnected: () => true,
        deliver: async () => ({ status: 'accepted' as const }),
      }),
      sessionType: 'thread_owner',
      progress: { inFlight: 'done', next: 'none', needsYou: [], at: completeAt, phase: ['complete'] },
      ...extra,
    }
    registry.set(info.sessionId, info)
    transport.bridges.set(info.sessionId, {} as never)
    threadRegistry.set(info.threadId, {
      threadId: info.threadId, topic: 'topic', respawnCount: 0,
      createdAt: completeAt - 10_000, lastActive: completeAt, lastHeard: completeAt - 5_000,
      totalMessages: 1, sessionHistory: [],
    })
    createdSessions.push(info.sessionId)
    createdThreads.push(info.threadId)
    return info
  }

  test('hydra notices (PR-watch merged/comment, Slack binding notice, emoji reaction) leave a complete session complete and unasked', async () => {
    process.env.AUTO_CONVERGE_PCT = '30'
    process.env.AUTO_HANDOFF_FULL = '1'
    process.env.AUTO_HANDOFF_FULL_PCT = '40'
    delete process.env.AUTO_HANDOFF_CACHE

    const t1 = 1_770_000_000_000
    setSystemTime(t1)
    const info = makeCompleteSession(t1)
    expect(isSessionComplete(info)).toBe(true)

    // 1. Real PR-watch "PR merged" notice via deliverToSession (and a lowPriority PR review comment).
    setSystemTime(t1 + 5_000)
    const prMerged = await deliverToSession(info, 'PR #1335 was merged.', { initiator: 'pr-watch', source: 'pr-watch', queue: true })
    expect(prMerged.ok).toBe(true)
    const prComment = await deliverToSession(info, 'New review comment on PR #1335.', { initiator: 'pr-watch', source: 'pr-watch', queue: true, lowPriority: true })
    expect(prComment.ok).toBe(true)
    await Bun.sleep(0)
    expect(isSessionComplete(info)).toBe(true)
    // Boot recovery's thread.lastHeard still moved as before.
    expect(threadRegistry.get(info.threadId)!.lastHeard).toBe(t1 + 5_000)

    // 2. Real Slack binding notice (`[system] ...` via source: 'slack-watch').
    setSystemTime(t1 + 10_000)
    const binding = await deliverToSession(info, '[system] Bound to Slack thread C1:123.', { initiator: 'slack-watch', source: 'slack-watch', queue: true })
    expect(binding.ok).toBe(true)
    await Bun.sleep(0)
    expect(isSessionComplete(info)).toBe(true)

    // 3. Real emoji reaction (`meta[REACTION_META]` via deliverToAdapter).
    setSystemTime(t1 + 15_000)
    const rx = await deliverToAdapter(info, {
      type: 'notification',
      content: '[reaction] the operator reacted 👍 to your message',
      meta: { chat_id: info.threadId, message_id: 'm1', user: 'op', user_id: 'U-op', ts: new Date(t1 + 15_000).toISOString(), [REACTION_META]: '👍' },
    }, transport.bridgeState(info.sessionId))
    expect(rx.status).toBe('accepted')
    await Bun.sleep(0)
    expect(isSessionComplete(info)).toBe(true)

    // None of the three notices trigger converge nudge or full handoff.
    autoHandoff(info, 45, t1 + 20_000)
    expect(notices.filter(n => n.sid === info.sessionId)).toHaveLength(0)
  })

  test('operator message + reply(progress: null) makes session working again for converge, full handoff, and context alert', async () => {
    process.env.AUTO_CONVERGE_PCT = '30'
    process.env.AUTO_HANDOFF_FULL = '1'
    process.env.AUTO_HANDOFF_FULL_PCT = '40'
    delete process.env.AUTO_HANDOFF_CACHE

    const t1 = 1_770_000_000_000
    setSystemTime(t1)
    const info = makeCompleteSession(t1)
    expect(isSessionComplete(info)).toBe(true)
    expect(automaticHandoffSentence(info)).toBe('')

    // Operator sends a new task; session replies with progress: null (keeping stale complete progress).
    setSystemTime(t1 + 5_000)
    const delivered = await deliverToAdapter(info, {
      type: 'notification',
      content: 'Now please fix R2 as well.',
      meta: { chat_id: info.threadId, message_id: 'm2', user: 'op', user_id: 'U-op', ts: new Date(t1 + 5_000).toISOString() },
    }, transport.bridgeState(info.sessionId))
    expect(delivered.status).toBe('accepted')
    await Bun.sleep(0)
    const r = recordProgress(info, null)
    expect(r.changed).toBe(false)
    expect(info.progress?.phase).toEqual(['complete'])

    expect(isSessionComplete(info)).toBe(false)
    expect(automaticHandoffSentence(info)).toContain('At 40% hydra asks it to hand off')

    autoHandoff(info, 35, t1 + 6_000)
    expect(notices.filter(n => n.sid === info.sessionId && n.content.includes('Start converging'))).toHaveLength(1)
  })

  test('send_to_thread (and human Slack message) makes session working again, and re-marking complete restores skipped state', async () => {
    const t1 = 1_770_000_000_000
    setSystemTime(t1)
    const parent = makeCompleteSession(t1)
    const worker = makeCompleteSession(t1)
    expect(isSessionComplete(worker)).toBe(true)

    // Another session delivers via send_to_thread shape (`sender` + `user_id: 'session'`, no `reportOwedSince`).
    setSystemTime(t1 + 5_000)
    const res = await deliverToAdapter(worker, {
      type: 'notification',
      sender: parent.sessionId,
      content: `[question from ${parent.tmuxName}] Please handle the follow-up.`,
      meta: { chat_id: worker.threadId, message_id: '', user: parent.tmuxName, user_id: 'session', ts: new Date(t1 + 5_000).toISOString() },
    }, transport.bridgeState(worker.sessionId))
    expect(res.status).toBe('accepted')
    await Bun.sleep(0)
    expect(isSessionComplete(worker)).toBe(false)

    // Re-marking phase: complete at t3 > t2 makes it complete again.
    setSystemTime(t1 + 10_000)
    applyProgress(worker, { in_flight: 'done again', next: 'none', needs_you: [], holder: 'me', phase: 'complete' })
    expect(isSessionComplete(worker)).toBe(true)

    // Human message forwarded from Slack connector (non-[system] slack-watch) also counts as new work.
    setSystemTime(t1 + 15_000)
    const slackMsg = await deliverToSession(worker, 'Can you check the invoice?', { initiator: 'slack-watch', source: 'slack-watch', queue: true })
    expect(slackMsg.ok).toBe(true)
    await Bun.sleep(0)
    expect(isSessionComplete(worker)).toBe(false)
  })

  test('closeout tool activity, progress: null without new inbound work, or crash-resume does not falsely un-complete a finished session', () => {
    const t1 = nowMs() - 60_000
    const info = makeCompleteSession(t1)
    info.lastActive = t1 + 10_000
    recordProgress(info, null)
    expect(isSessionComplete(info)).toBe(true)
  })

  test('a message held mid-turn under typed-delivery hold and flushed via channel after phase: complete stamps lastWorkAt at flush time', async () => {
    const prevMode = process.env.HYDRA_TYPED_DELIVERY_MODE
    const prevUsers = process.env.HYDRA_TYPED_DELIVERY_USER_IDS
    process.env.HYDRA_TYPED_DELIVERY_MODE = 'hold'
    process.env.HYDRA_TYPED_DELIVERY_USER_IDS = 'U-op'
    try {
      const t1 = 1_770_000_000_000
      setSystemTime(t1)
      const info = makeCompleteSession(t1 - 10_000)
      let working = true
      _setDeliveryDeps({
        isWorking: async () => working,
        paste: async () => false,
        now: () => nowMs(),
        getSession: id => registry.get(id),
        occupancy: () => 'connected',
        onOutcome: () => {},
      })
      const meta = { chat_id: info.threadId, user_id: 'U-op', message_id: 'm2', ts: new Date(t1).toISOString() }
      const outcome = await deliverUserMessage(info.sessionId, 'Task B', meta, () => {
        void deliverToAdapter(info, { type: 'notification', content: 'Task B', meta }, transport.bridgeState(info.sessionId))
      })
      expect(outcome.by).toBe('held')

      // At t2 > t1, Task A finishes with phase: complete.
      setSystemTime(t1 + 5_000)
      info.progress = { inFlight: 'Task A done', next: 'none', needsYou: [], at: t1 + 5_000, phase: ['complete'] }
      expect(isSessionComplete(info)).toBe(true)

      // At t3 > t2, session goes idle and held Task B flushes through deliverToAdapter -> countDelivery -> lastWorkAt = t3.
      working = false
      setSystemTime(t1 + 10_000)
      await flushAllHeld()
      await Bun.sleep(0)
      expect(isSessionComplete(info)).toBe(false)
    } finally {
      _resetDelivery()
      if (prevMode === undefined) delete process.env.HYDRA_TYPED_DELIVERY_MODE; else process.env.HYDRA_TYPED_DELIVERY_MODE = prevMode
      if (prevUsers === undefined) delete process.env.HYDRA_TYPED_DELIVERY_USER_IDS; else process.env.HYDRA_TYPED_DELIVERY_USER_IDS = prevUsers
    }
  })

  test('Codex deferred turn queued behind a running turn stamps lastWorkAt when the deferred turn starts (and ignores queued reactions)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'codex-defer-r2-'))
    const engine = new CodexEngine()
    const piggyback = new CodexPiggyback(join(tmpDir, 'piggyback.json'))
    const adapter = new CodexEngineAdapter(engine, codexLaunchProcess, piggyback, registry)
    // Wire the same listener bindCodexRuntime installs in production.
    engine.on('deferredTurnStarted', (sid: string, text: string) => { noteDeferredWorkStarted(sid, text) })
    try {
      const t1 = 1_770_000_000_000
      setSystemTime(t1)
      const info = makeCompleteSession(t1 - 10_000, { engine: 'codex', adapter })

      // Seed a fake live Codex connection with an active turn (`currentTurnId = 'turn-1'`).
      const startedTexts: string[] = []
      const fakeConn = {
        sessionId: info.sessionId,
        threadId: 'codex-thread-1',
        currentTurnId: 'turn-1',
        turnPending: false,
        lastKnownTurnId: 'turn-1',
        deferredTurnQueue: [] as string[],
        retryTimers: new Set<ReturnType<typeof setTimeout>>(),
        messageBuffer: [] as string[],
      }
      ;(engine as unknown as { connections: Map<string, unknown> }).connections.set(info.sessionId, fakeConn)
      ;(engine as unknown as { startTurn: (sid: string, text: string) => Promise<void> }).startTurn = async (_sid, text) => {
        startedTexts.push(text)
      }
      ;(engine as unknown as { reconcileBeforeDeferredDrain: () => void }).reconcileBeforeDeferredDrain = () => {}

      // At t1, operator message is queued behind turn-1 (`deferUntilTurnComplete: true` -> `via: 'queued-turn'`).
      const qWork = await deliverToAdapter(info, {
        type: 'notification',
        content: 'Follow-up Codex task',
        deferUntilTurnComplete: true,
        meta: { chat_id: info.threadId, message_id: 'm-c1', user: 'op', user_id: 'U-op', ts: new Date(t1).toISOString() },
      }, transport.bridgeState(info.sessionId))
      expect(qWork).toEqual({ status: 'accepted', via: 'queued-turn' })
      await Bun.sleep(0)
      expect(info.lastWorkAt).toBe(t1)

      // At t2 > t1, turn-1 finishes and marks phase: complete.
      setSystemTime(t1 + 5_000)
      info.progress = { inFlight: 'turn-1 done', next: 'none', needsYou: [], at: t1 + 5_000, phase: ['complete'] }
      expect(isSessionComplete(info)).toBe(true)

      // At t3 > t2, turn-1 completes and the deferred work turn starts -> deferredTurnStarted re-stamps lastWorkAt = t3 > t2.
      setSystemTime(t1 + 10_000)
      fakeConn.currentTurnId = ''
      ;(engine as unknown as { drainDeferredTurns: (c: unknown) => void }).drainDeferredTurns(fakeConn)
      await Bun.sleep(0)
      expect(startedTexts.some(t => t.includes('Follow-up Codex task'))).toBe(true)
      expect(info.lastWorkAt).toBe(t1 + 10_000)
      expect(isSessionComplete(info)).toBe(false)

      // Re-mark complete at t4, then queue a REACTION behind an active turn: starting that deferred reaction must NOT un-complete.
      setSystemTime(t1 + 15_000)
      applyProgress(info, { in_flight: 'all done', next: 'none', needs_you: [], holder: 'me', phase: 'complete' })
      expect(isSessionComplete(info)).toBe(true)
      fakeConn.currentTurnId = 'turn-2'
      const qRx = await deliverToAdapter(info, {
        type: 'notification',
        content: '[reaction] op reacted 👍',
        deferUntilTurnComplete: true,
        meta: { chat_id: info.threadId, message_id: 'm-c2', user: 'op', user_id: 'U-op', ts: new Date(t1 + 15_000).toISOString(), [REACTION_META]: '👍' },
      }, transport.bridgeState(info.sessionId))
      expect(qRx).toEqual({ status: 'accepted', via: 'queued-turn' })
      setSystemTime(t1 + 20_000)
      fakeConn.currentTurnId = ''
      ;(engine as unknown as { drainDeferredTurns: (c: unknown) => void }).drainDeferredTurns(fakeConn)
      await Bun.sleep(0)
      expect(isSessionComplete(info)).toBe(true)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
