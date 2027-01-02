// One persistent record per handoff in <STATE_DIR>/handoffs.jsonl, surviving daemon restarts
// mid-handoff, closing stale automatic asks, and never throwing into or erasing history on error.
import { describe, expect, test, beforeEach, afterEach, setSystemTime } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  HANDOFFS_LOG,
  abandonPendingHandoff,
  bindHandoffLog,
  handoffLogPath,
  readHandoffLog,
  recordHandoffAsked,
  recordHandoffFailed,
  recordHandoffFinished,
  recordHandoffRefusal,
  recordHandoffStarted,
  type HandoffRecord,
} from '../../infra/handoff-log.js'
import { emit } from '../../infra/event-bus.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { gateway, STATE_DIR } from '../../infra/config.js'
import { requestHandoff, handOff, handoffIO, onHandoffRefused, beginWorkerHandoff } from '../../app/lifecycle/handoff.js'
import { autoHandoff, autoHandoffIO } from '../../app/auto-handoff.js'
import { handleHandoffIntercept } from '../../app/commands/thread.js'
import { NotReplaced } from '../../app/specialist-deliver.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import type { HydraConfig } from '../../config/types.js'
import { fakeAdapter } from './test-harness.js'

const ROOT = join(import.meta.dir, '..', '..')

describe('handoff log persistence and schema', () => {
  let dir: string
  const T0 = 1_770_000_000_000

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'handoff-log-'))
    setSystemTime(T0)
  })

  afterEach(() => {
    setSystemTime()
    rmSync(dir, { recursive: true, force: true })
  })

  test('records full letter handoff lifecycle with pre-handoff check refusals, without adding message or letter text', () => {
    const id = recordHandoffAsked({
      session: 'worker-1', sessionId: 'sess-1', threadId: 'T1', engine: 'claude',
      protocol: 'letter', trigger: 'auto-full', contextPct: 42,
    }, dir)

    setSystemTime(T0 + 60_000)
    recordHandoffRefusal(
      { session: 'worker-1', sessionId: 'sess-1', threadId: 'T1', engine: 'claude', contextPct: 43 },
      { ok: false, kind: 'letter', path: '/tmp/secret-letter.md' },
      dir,
    )

    setSystemTime(T0 + 120_000)
    recordHandoffRefusal(
      { session: 'worker-1', sessionId: 'sess-1', threadId: 'T1', engine: 'claude', contextPct: 44 },
      { ok: false, kind: 'hook', output: 'uncommitted changes in worktree\nplease commit first' },
      dir,
    )

    setSystemTime(T0 + 180_000)
    const startedId = recordHandoffStarted({
      session: 'worker-1', sessionId: 'sess-1', threadId: 'T1', engine: 'claude', contextPct: 45,
    }, dir)
    expect(startedId).toBe(id)

    setSystemTime(T0 + 210_000)
    recordHandoffFinished(startedId, dir)

    const records = readHandoffLog(dir)
    expect(records).toHaveLength(1)
    expect(records[0]).toEqual({
      id,
      session: 'worker-1',
      sessionId: 'sess-1',
      threadId: 'T1',
      engine: 'claude',
      protocol: 'letter',
      trigger: 'auto-full',
      contextPct: 42,
      askedAt: new Date(T0).toISOString(),
      startedAt: new Date(T0 + 180_000).toISOString(),
      finishedAt: new Date(T0 + 210_000).toISOString(),
      outcome: 'completed',
      refusals: [
        { at: new Date(T0 + 60_000).toISOString(), kind: 'letter', reason: 'letter missing or empty' },
        { at: new Date(T0 + 120_000).toISOString(), kind: 'hook', reason: 'uncommitted changes in worktree please commit first' },
      ],
      error: null,
    })
    const raw = readFileSync(handoffLogPath(dir), 'utf8')
    expect(raw.trim().split('\n')).toHaveLength(1)
    expect(raw).not.toContain('secret-letter')
  })

  test('asked handoff that never finishes stays pending; newer ask supersedes; session death abandons pending only', () => {
    const id1 = recordHandoffAsked({
      session: 'worker-a', sessionId: 'sess-a', threadId: 'Ta', engine: 'claude',
      protocol: 'letter', trigger: 'auto-full', contextPct: 41,
    }, dir)
    expect(readHandoffLog(dir)).toMatchObject([{ id: id1, outcome: 'pending', startedAt: null, finishedAt: null }])

    // A second ask supersedes the pending one and starts a new record.
    setSystemTime(T0 + 10_000)
    const id2 = recordHandoffAsked({
      session: 'worker-a', sessionId: 'sess-a', threadId: 'Ta', engine: 'claude',
      protocol: 'letter', trigger: 'manual', contextPct: 45,
    }, dir)
    let log = readHandoffLog(dir)
    expect(log).toHaveLength(2)
    expect(log[0]).toMatchObject({ id: id1, outcome: 'superseded', finishedAt: new Date(T0 + 10_000).toISOString() })
    expect(log[1]).toMatchObject({ id: id2, outcome: 'pending', trigger: 'manual', contextPct: 45 })

    // Session dies before calling handoff: pending record is closed as abandoned.
    setSystemTime(T0 + 20_000)
    abandonPendingHandoff('sess-a', undefined, dir)
    log = readHandoffLog(dir)
    expect(log[1]).toMatchObject({ id: id2, outcome: 'abandoned', startedAt: null, finishedAt: new Date(T0 + 20_000).toISOString() })

    // An in-progress handoff is NOT closed as abandoned by the handoff's own killSession.
    setSystemTime(T0 + 30_000)
    const idB = recordHandoffStarted({ session: 'worker-b', sessionId: 'sess-b', threadId: 'Tb', engine: 'codex', contextPct: 60 }, dir)
    abandonPendingHandoff('sess-b', undefined, dir)
    const b = readHandoffLog(dir).find(r => r.id === idB)!
    expect(b).toMatchObject({ trigger: 'self', askedAt: null, outcome: 'in_progress', contextPct: 60 })

    setSystemTime(T0 + 40_000)
    recordHandoffFailed(idB, new Error('spawn failed'), dir)
    expect(readHandoffLog(dir).find(r => r.id === idB)).toMatchObject({
      outcome: 'failed', finishedAt: new Date(T0 + 40_000).toISOString(), error: 'spawn failed',
    })
  })

  test('survives a real daemon restart mid-handoff (fresh subprocess continues the pending record)', () => {
    writeFileSync(join(dir, '.env'), 'DISCORD_BOT_TOKEN=tok\nDEFAULT_SESSION_CHANNEL=000000000000000000\n')
    const askedId = recordHandoffAsked({
      session: 'mid-restart', sessionId: 'sess-mid', threadId: 'T-mid', engine: 'claude',
      protocol: 'letter', trigger: 'manual', contextPct: 55,
    }, dir)

    // Fresh subprocess simulates a daemon restart between ask and tool call (empty memory).
    const script = `
      import { recordHandoffRefusal, recordHandoffStarted, recordHandoffFinished, readHandoffLog } from './infra/handoff-log.ts';
      const dir = process.env.HYDRA_STATE_DIR;
      recordHandoffRefusal(
        { session: 'mid-restart', sessionId: 'sess-mid', threadId: 'T-mid', engine: 'claude', contextPct: 56 },
        { ok: false, kind: 'hook', output: 'dirty tree' },
        dir,
      );
      const id = recordHandoffStarted(
        { session: 'mid-restart', sessionId: 'sess-mid', threadId: 'T-mid', engine: 'claude', contextPct: 57 },
        dir,
      );
      recordHandoffFinished(id, dir);
      console.log(JSON.stringify(readHandoffLog(dir)));
      process.exit(0);
    `
    const p = Bun.spawnSync(['bun', '-e', script], {
      cwd: ROOT,
      env: { ...(process.env as Record<string, string>), HYDRA_STATE_DIR: dir, CHAT_PLATFORM: 'discord' },
      timeout: 30_000,
    })
    expect(p.exitCode, p.stderr.toString()).toBe(0)
    const records = JSON.parse(p.stdout.toString().trim().split('\n').at(-1)!) as HandoffRecord[]
    expect(records).toHaveLength(1)
    expect(records[0].id).toBe(askedId)
    expect(records[0].trigger).toBe('manual')
    expect(records[0].contextPct).toBe(55)
    expect(records[0].askedAt).toBe(new Date(T0).toISOString())
    expect(records[0].refusals).toHaveLength(1)
    expect(records[0].refusals[0].reason).toBe('dirty tree')
    expect(records[0].startedAt).not.toBeNull()
    expect(records[0].finishedAt).not.toBeNull()
    expect(records[0].outcome).toBe('completed')
  }, 30_000)

  test('malformed lines (including null) never throw into callers, survive rewrite, and an unreadable file skips writes without erasing history', () => {
    const id1 = recordHandoffAsked({
      session: 'worker-1', sessionId: 'sess-1', threadId: 'T1', engine: 'claude',
      protocol: 'letter', trigger: 'manual', contextPct: 40,
    }, dir)
    const logPath = handoffLogPath(dir)
    const before = readFileSync(logPath, 'utf8')
    writeFileSync(logPath, `${before}null\n{not-json\n`, { mode: 0o600 })

    // Neither reading nor mutating may throw, and both unparseable lines survive rewrite intact.
    let startedId = ''
    expect(() => {
      startedId = recordHandoffStarted({ session: 'worker-1', sessionId: 'sess-1', threadId: 'T1', engine: 'claude', contextPct: 41 }, dir)
    }).not.toThrow()
    expect(startedId).toBe(id1)
    expect(() => recordHandoffFinished(startedId, dir)).not.toThrow()
    const rawAfter = readFileSync(logPath, 'utf8').trim().split('\n')
    expect(rawAfter).toContain('null')
    expect(rawAfter).toContain('{not-json')
    expect(readHandoffLog(dir)).toHaveLength(1)
    expect(readHandoffLog(dir)[0].outcome).toBe('completed')

    // Unreadable file (chmod 000): recorder must log and skip write rather than truncating history to 1 record.
    chmodSync(logPath, 0o000)
    try {
      expect(() => recordHandoffAsked({
        session: 'worker-2', sessionId: 'sess-2', threadId: 'T2', engine: 'claude',
        protocol: 'letter', trigger: 'manual', contextPct: 50,
      }, dir)).not.toThrow()
    } finally {
      chmodSync(logPath, 0o600)
    }
    const afterUnreadable = readFileSync(logPath, 'utf8').trim().split('\n')
    expect(afterUnreadable).toHaveLength(3)
    expect(readHandoffLog(dir)).toHaveLength(1)
    expect(readHandoffLog(dir)[0].id).toBe(id1)
  })

  test('long pre-handoff hook refusal keeps the tail (last 300 chars) where hooks print their reason', () => {
    const noise = 'x'.repeat(400)
    const tail = 'REFUSAL_REASON_AT_THE_END'
    recordHandoffRefusal(
      { session: 'worker-tail', sessionId: 'sess-tail', threadId: 'T-tail', engine: 'claude', contextPct: 50 },
      { ok: false, kind: 'hook', output: `${noise}\n${tail}` },
      dir,
    )
    const rec = readHandoffLog(dir)[0]!
    expect(rec.refusals[0]!.reason.length).toBeLessThanOrEqual(300)
    expect(rec.refusals[0]!.reason).toContain(tail)
    expect(rec.refusals[0]!.reason.startsWith('…')).toBe(true)
  })
})

describe('handoff log wiring across requestHandoff, autoHandoff, and manual command', () => {
  const createdSessions: string[] = []
  const createdThreads: string[] = []
  const savedEnv: Record<string, string | undefined> = {}
  let origSend: typeof gateway.send
  let origReact: typeof gateway.react
  let origSendOrQueue: typeof transport.sendOrQueue
  let origPersist: typeof registry.persist
  let origSetTimeout: typeof globalThis.setTimeout
  let timers: Array<{ fn: () => void; ms: number }> = []

  beforeEach(() => {
    for (const k of ['AUTO_CONVERGE_PCT', 'AUTO_HANDOFF_FULL', 'AUTO_HANDOFF_FULL_PCT', 'AUTO_HANDOFF_CACHE']) {
      savedEnv[k] = process.env[k]
    }
    try { rmSync(join(STATE_DIR, HANDOFFS_LOG)) } catch {}
    origSend = gateway.send
    origReact = gateway.react
    origSendOrQueue = transport.sendOrQueue
    origPersist = registry.persist
    origSetTimeout = globalThis.setTimeout
    ;(gateway as unknown as { send: typeof gateway.send }).send = async (channelId: string) => ({ id: 'm1', channelId })
    ;(gateway as unknown as { react: typeof gateway.react }).react = async () => {}
    transport.sendOrQueue = (() => {}) as typeof transport.sendOrQueue
    ;(registry as unknown as { persist: () => void }).persist = () => {}
    timers = []
    globalThis.setTimeout = ((fn: () => void, ms = 0) => {
      timers.push({ fn, ms })
      return 0 as unknown as ReturnType<typeof setTimeout>
    }) as unknown as typeof setTimeout
  })

  afterEach(() => {
    globalThis.setTimeout = origSetTimeout
    ;(gateway as unknown as { send: typeof gateway.send }).send = origSend
    ;(gateway as unknown as { react: typeof gateway.react }).react = origReact
    transport.sendOrQueue = origSendOrQueue
    ;(registry as unknown as { persist: () => void }).persist = origPersist
    _setHydraConfigForTesting(undefined)
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v
    }
    for (const id of createdSessions) { registry.delete(id); transport.bridges.delete(id) }
    for (const t of createdThreads) threadRegistry.threads.delete(t)
    createdSessions.length = 0
    createdThreads.length = 0
    try { rmSync(join(STATE_DIR, HANDOFFS_LOG)) } catch {}
  })

  function seedWorker(id: string, pct: number, extra: Partial<SessionInfo> = {}): SessionInfo {
    const info: SessionInfo = {
      sessionId: id, topic: 'topic', threadId: `T-${id}`,
      createdAt: 1_770_000_000_000, lastActive: 1_770_000_000_000, tmuxName: id,
      listening: false, engine: 'claude', sessionType: 'thread_owner',
      adapter: fakeAdapter({ turn: () => ({ live: 'idle' }), usage: () => ({ usedTokens: 0, contextWindow: 0, percent: pct }) }),
      ...extra,
    }
    registry.set(info.sessionId, info)
    registry.setThread(info.threadId, info.sessionId)
    transport.bridges.set(info.sessionId, {} as never)
    createdSessions.push(info.sessionId)
    createdThreads.push(info.threadId)
    return info
  }

  test('manual handoff with note records trigger=manual, contextPct, and omits the note text', () => {
    const info = seedWorker('w-manual', 64)
    requestHandoff(info, {
      channelId: info.threadId, threadId: info.threadId, requester: 'the-operator',
      options: { note: 'SECRET_OPERATOR_NOTE_TEXT' },
    })
    const log = readHandoffLog(STATE_DIR)
    expect(log).toHaveLength(1)
    expect(log[0]).toMatchObject({
      session: 'w-manual', sessionId: 'w-manual', protocol: 'letter',
      trigger: 'manual', contextPct: 64, outcome: 'pending',
    })
    expect(readFileSync(handoffLogPath(STATE_DIR), 'utf8')).not.toContain('SECRET_OPERATOR_NOTE_TEXT')
  })

  test('auto-full ask records trigger=auto-full and 3-minute retry does not create a duplicate record', () => {
    process.env.AUTO_HANDOFF_FULL = '1'
    process.env.AUTO_HANDOFF_FULL_PCT = '40'
    delete process.env.AUTO_HANDOFF_CACHE
    delete process.env.AUTO_CONVERGE_PCT

    const info = seedWorker('w-auto', 44)
    autoHandoff(info, 44, 1_770_000_100_000)
    expect(readHandoffLog(STATE_DIR)).toHaveLength(1)
    expect(readHandoffLog(STATE_DIR)[0]).toMatchObject({ trigger: 'auto-full', contextPct: 44, outcome: 'pending' })

    // Fire the 3-minute retry: still exactly one record in handoffs.jsonl.
    expect(timers).toHaveLength(1)
    timers[0].fn()
    expect(readHandoffLog(STATE_DIR)).toHaveLength(1)
  })

  test('automatic ask is abandoned when session marks complete or drops below the line, while a manual ask stays pending', () => {
    process.env.AUTO_HANDOFF_FULL = '1'
    process.env.AUTO_HANDOFF_FULL_PCT = '40'
    delete process.env.AUTO_HANDOFF_CACHE
    delete process.env.AUTO_CONVERGE_PCT

    // Auto-full ask followed by marking phase: complete closes the pending auto-full record as abandoned.
    const autoDone = seedWorker('w-auto-complete', 44)
    autoHandoff(autoDone, 44, 1_770_000_100_000)
    expect(readHandoffLog(STATE_DIR).find(r => r.sessionId === autoDone.sessionId)?.outcome).toBe('pending')
    autoDone.progress = { inFlight: 'done', next: 'none', needsYou: [], at: 1_770_000_110_000, phase: ['complete'] }
    autoHandoff(autoDone, 44, 1_770_000_120_000)
    expect(readHandoffLog(STATE_DIR).find(r => r.sessionId === autoDone.sessionId)?.outcome).toBe('abandoned')

    // Auto-full ask followed by context dropping below 40% also closes it as abandoned, so a later self handoff does not claim it.
    const autoDrop = seedWorker('w-auto-drop', 44)
    autoHandoff(autoDrop, 44, 1_770_000_130_000)
    autoHandoff(autoDrop, 20, 1_770_000_140_000)
    expect(readHandoffLog(STATE_DIR).find(r => r.sessionId === autoDrop.sessionId)?.outcome).toBe('abandoned')

    // A manual ask stays pending even when context drops below the auto line or the session marks complete.
    const manual = seedWorker('w-manual-stay', 44)
    requestHandoff(manual, { channelId: manual.threadId, threadId: manual.threadId, requester: 'the-operator' })
    autoHandoff(manual, 20, 1_770_000_150_000)
    expect(readHandoffLog(STATE_DIR).find(r => r.sessionId === manual.sessionId)?.outcome).toBe('pending')
  })

  test('kill_and_respawn records completed on success and failed on NotReplaced', async () => {
    _setHydraConfigForTesting({
      specialists: {
        router: { workdir: '/w', reachableBy: [], sessions: 'shared', maxSessions: 20, restricted: false, renamedFrom: [], handoffAtPct: 30, handoffProtocol: 'kill_and_respawn' },
      },
    } as unknown as HydraConfig)
    const realKR = autoHandoffIO.killAndRespawn
    autoHandoffIO.killAndRespawn = async () => ({ name: 'router' })
    try {
      const auto = seedWorker('w-kr-auto', 35, { policy: { specialist: 'router', restricted: false, id: 'p1' } })
      autoHandoff(auto, 35, 1_770_000_200_000)
      await Promise.resolve()
      await Promise.resolve()

      const man = seedWorker('w-kr-man', 22, { policy: { specialist: 'router', restricted: false, id: 'p1' } })
      await handleHandoffIntercept({
        channelId: man.threadId, effectiveThreadId: man.threadId, isThread: true, isDM: false,
        id: 'm1', authorId: 'U1', authorUsername: 'op', content: 'handoff', attachments: [],
      } as never)

      autoHandoffIO.killAndRespawn = async () => { throw new NotReplaced({ kind: 'deferred', reason: 'already replacing' }) }
      const refused = seedWorker('w-kr-refused', 36, { policy: { specialist: 'router', restricted: false, id: 'p1' } })
      autoHandoff(refused, 36, 1_770_000_210_000)
      await Promise.resolve()
      await Promise.resolve()

      const log = readHandoffLog(STATE_DIR)
      expect(log).toHaveLength(3)
      expect(log[0]).toMatchObject({ session: 'w-kr-auto', protocol: 'kill_and_respawn', trigger: 'auto-full', contextPct: 35, outcome: 'completed' })
      expect(log[1]).toMatchObject({ session: 'w-kr-man', protocol: 'kill_and_respawn', trigger: 'manual', contextPct: 22, outcome: 'completed' })
      expect(log[2]).toMatchObject({ session: 'w-kr-refused', protocol: 'kill_and_respawn', trigger: 'auto-full', contextPct: 36, outcome: 'failed', error: 'already replacing' })
    } finally {
      autoHandoffIO.killAndRespawn = realKR
    }
  })

  test('worker pre-handoff check refusal -> start -> handOff completion records one full lifecycle, and session death abandons pending only', async () => {
    const unbind = bindHandoffLog()
    const info = seedWorker('w-done', 50)
    const letter = requestHandoff(info, { channelId: info.threadId, threadId: info.threadId, requester: 'op' })
    const errText = onHandoffRefused(info, { ok: false, kind: 'hook', output: 'uncommitted file' })
    expect(errText).toContain('uncommitted file')
    const origKill = handoffIO.killSession
    const origSpawn = handoffIO.doSpawnSession
    handoffIO.killSession = async () => ({ withdrawnItems: [] })
    handoffIO.doSpawnSession = async () => ({ name: 'w-next', sessionId: 'sess-next', threadId: info.threadId, url: 'https://chat/t' })
    try {
      const { recordId } = beginWorkerHandoff(info, letter)
      await handOff(info, letter, recordId)
      const log = readHandoffLog(STATE_DIR)
      expect(log).toHaveLength(1)
      expect(log[0]).toMatchObject({
        id: recordId, trigger: 'manual', outcome: 'completed',
        refusals: [{ kind: 'hook', reason: 'uncommitted file' }],
      })

      // A separate pending handoff whose session dies is marked abandoned via event bus.
      const doomed = seedWorker('w-doomed', 45)
      requestHandoff(doomed, { channelId: doomed.threadId, threadId: doomed.threadId, requester: 'op' })
      emit('session:marked-dead', { sessionId: doomed.sessionId, tmuxName: doomed.tmuxName })
      const doomedRec = readHandoffLog(STATE_DIR).find(r => r.sessionId === doomed.sessionId)!
      expect(doomedRec.outcome).toBe('abandoned')
      expect(doomedRec.finishedAt).not.toBeNull()
    } finally {
      unbind()
      handoffIO.killSession = origKill
      handoffIO.doSpawnSession = origSpawn
    }
  })
})
