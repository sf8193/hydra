// A revived specialist keeps its name (#1052). Every revive that is not a fill (`recover`, `resume`, `respawn`, boot recovery,
// the Home tab's resume) reaches reviveThread with no name or specialist: it must work out who the session is from the thread,
// on every tier. The executors are stubbed through recoveryDeps and capture the SpawnOpts each tier is given; nothing is spawned.
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { autoRecoverAfterBoot, bootRecoveryCandidate, handleRecoverIntercept, reviveThread, _setRecoveryDeps, _resetRecoveryDeps } from '../../app/recovery.js'
import { gateway } from '../../infra/config.js'
import { ensureSpecialist, specialistDeps, SpecialistError } from '../../app/specialist-deliver.js'
import { handleCLIRequest } from '../../app/cli-handler.js'
import type { Specialist } from '../../sessions/specialists.js'
import { doSpawnSession } from '../../app/session-lifecycle.js'
import { bornPolicy, resolvePolicy } from '../../app/restricted.js'
import { registry, threadRegistry } from '../../sessions/registry.js'
import { activeBackoff } from '../../infra/recovery-backoff.js'
import type { SessionInfo, ThreadSessionEntry } from '../../sessions/registry.js'
import { setSpecialistThread } from '../../sessions/specialists.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { isRestrictedPolicy } from '../../shared/policy-record.js'
import { fakeAdapter } from './test-harness.js'
import { withFakeTmux } from './fake-tmux.js'
import { engines } from '../../sessions/engine-instances.js'

const SHARED = 'scout'
const RESTRICTED = 'warden'
const CONVERSATIONAL = 'crm'
const OPEN_CONVERSATIONAL = 'chat'
const T = 'thread-rid-scout'
const OLD = 'thread-rid-scout-old'
const W = 'thread-rid-warden'
const C = 'thread-rid-crm-c1'
const CONV_NAME = `${CONVERSATIONAL}_c1`
const NAMED = { specialist: CONVERSATIONAL, id: 'clock:weekly-review' }

let workdir = ''
let stderrWrite: typeof process.stderr.write
const seeded: string[] = []
const threads = new Set<string>()
type Tier = 'resume' | 'fork' | 'respawn'
/** What each tier was asked to start: the SpawnOpts doSpawnSession would get (tryResume's own request for the resume tier). */
let asked: Array<{ tier: Tier; opts: any }> = []
let resumeOk = true

function declare(): void {
  const base = { kickoff: 'be the helper', homePlace: '555', reachableBy: [], maxSessions: 20, renamedFrom: [] }
  _setHydraConfigForTesting({
    operator: 'op', connectors: {}, gateways: {}, slackApps: {}, places: {}, schedules: {}, rules: [], mcpServers: {},
    people: { op: { id: 'op', addresses: ['discord:100000000000000001'], roles: [], name: 'op' } },
    specialists: {
      [SHARED]: { id: SHARED, workdir, sessions: 'shared', restricted: false, idleMs: 90 * 60_000, ...base },
      [RESTRICTED]: { id: RESTRICTED, workdir, sessions: 'shared', restricted: true, tools: ['Read'], mcpServerNames: [], ...base },
      [CONVERSATIONAL]: { id: CONVERSATIONAL, workdir, sessions: 'per-conversation', restricted: true, tools: ['Read'], mcpServerNames: [], ...base },
      [OPEN_CONVERSATIONAL]: { id: OPEN_CONVERSATIONAL, workdir, sessions: 'per-conversation', restricted: false, ...base },
    } as any,
  })
}

/** A thread whose last session, `tmuxName`, is dead: its history entry, its record and the policy it was born under. */
function deadIn(threadId: string, tmuxName: string, specialist: string, engine: 'claude' | 'agy' | 'omp' = 'claude', conversation?: { specialist: string; id: string }): void {
  const sessionId = `sess-${tmuxName}-${threadId}`
  const policy = bornPolicy(specialist)
  const entry = { sessionId, tmuxName, ...(engine === 'claude' && { claudeSessionId: `C-${tmuxName}` }), originType: 'spawn', engine, startedAt: 1, endedAt: 2,
    messageCount: 3, model: 'sonnet', label: 'build', ...(policy && { policy }), ...(conversation && { conversation }) } as ThreadSessionEntry
  threadRegistry.threads.set(threadId, { threadId, topic: 'the topic', threadUrl: `https://x/${threadId}`, respawnCount: 0, resumeCount: 0,
    createdAt: 1, lastActive: 1, totalMessages: 0, sessionHistory: [entry] } as any)
  threads.add(threadId)
  registry.set(sessionId, { sessionId, tmuxName, threadId, topic: 'the topic', engine, createdAt: 1, lastActive: 1, deadAt: 2,
    claudeSessionId: entry.claudeSessionId, sessionType: 'thread_owner', adapter: fakeAdapter({ liveness: () => 'dead' }), ...(policy && { policy }), ...(conversation && { conversation }) } as unknown as SessionInfo)
  seeded.push(sessionId)
}

/** Each tier answers with a live record, as doSpawnSession would leave one. */
function started(tier: Tier, opts: any) {
  asked.push({ tier, opts })
  const sessionId = `new-${tier}-${asked.length}`
  registry.set(sessionId, { sessionId, tmuxName: opts.name ?? 'catalog', threadId: opts.existingThreadId ?? opts.threadId, engine: 'claude', createdAt: 3, lastActive: 3,
    adapter: fakeAdapter({ liveness: () => 'alive' }) } as unknown as SessionInfo)
  seeded.push(sessionId)
  return { name: opts.name ?? 'catalog', sessionId, threadId: opts.existingThreadId ?? opts.threadId, url: '' } as any
}

beforeAll(() => {
  workdir = mkdtempSync(join(tmpdir(), 'revive-identity-'))
  ;(registry as any).persist = () => {}
  ;(threadRegistry as any).persist = () => {}
})
afterAll(() => rmSync(workdir, { recursive: true, force: true }))

beforeEach(() => {
  asked = []; resumeOk = true
  stderrWrite = process.stderr.write
  process.stderr.write = (() => true) as any
  declare()
  setSpecialistThread(SHARED, T)
  setSpecialistThread(RESTRICTED, W)
  _setRecoveryDeps({
    tryResume: (async (dead: any) => resumeOk ? started('resume', dead) : (asked.push({ tier: 'resume', opts: dead }), null)) as any,
    doSpawnSession: (async (_topic: string, _chat?: string, _msg?: string, opts?: any) => started(opts?.resumeSession || opts?.resumeCodex ? 'resume' : opts?.forkFrom ? 'fork' : 'respawn', opts)) as any,
    tryRespawn: (async (threadId: string, _topic: string, _from?: string, _model?: string, extra?: any) => started('respawn', { ...extra, existingThreadId: threadId })) as any,
  })
})

afterEach(() => {
  process.stderr.write = stderrWrite
  _resetRecoveryDeps()
  for (const id of seeded.splice(0)) registry.delete(id)
  for (const t of threads) { registry.deleteThread(t); threadRegistry.threads.delete(t) }
  threads.clear()
  _setHydraConfigForTesting(undefined)
})

/** Revive the thread the way `recover`, `resume` and boot recovery do: no name, no specialist. */
async function revive(threadId: string, tier: Tier) {
  if (tier === 'fork') resumeOk = false
  const out = await reviveThread({ thread: threadRegistry.get(threadId)!, ...(tier === 'respawn' && { respawnOnly: true }) })
  expect(out.ok).toBe(true)
  const last = asked.at(-1)!
  expect(last.tier).toBe(tier)
  return { out: out as Extract<typeof out, { ok: true }>, opts: last.opts }
}

// A specialist with `idle` ends when quiet, so its revived session is ephemeral from the start: asked for as such, which is what tells it
// it may post `[done]` (#1008; the notice is added where the first prompt is built, shared/prompts/session.ts withDoneNotice).
describe('a revived specialist with an idle limit is started ephemeral', () => {
  for (const tier of ['resume', 'fork', 'respawn'] as const) {
    test(`${tier}: ephemeral, with the specialist's idle limit`, async () => {
      deadIn(T, SHARED, SHARED)
      const { opts } = await revive(T, tier)
      expect(opts.ephemeral).toBe(true)
      expect(opts.idleTtlMs).toBe(90 * 60_000)
    })
  }

  test('a fresh start in a new thread (its old one is gone) is too', async () => {
    deadIn(T, SHARED, SHARED)
    const out = await reviveThread({ thread: threadRegistry.get(T)!, newThreadIn: 'parent-channel' })
    expect(out.ok).toBe(true)
    expect(asked.at(-1)!.opts).toMatchObject({ ephemeral: true, idleTtlMs: 90 * 60_000 })
  })

  test('a specialist with no idle limit is not', async () => {
    deadIn(W, RESTRICTED, RESTRICTED)
    const { opts } = await revive(W, 'respawn')
    expect(opts.ephemeral).toBeUndefined()
  })
})

describe('a revived specialist keeps its name (#1052)', () => {
  for (const tier of ['resume', 'fork', 'respawn'] as const) {
    test(`${tier}: the specialist whose thread this is comes back under its id, acting for it`, async () => {
      deadIn(T, SHARED, SHARED)
      const { out, opts } = await revive(T, tier)
      expect(opts.name).toBe(SHARED)
      expect(opts.specialist).toBe(SHARED)
      expect(opts.reuseName).toBeUndefined()
      expect(out.result.name).toBe(SHARED)
      if (tier === 'respawn') expect(opts.cwd).toBe(workdir)
    })

    test(`${tier}: a per-conversation session keeps its own <id>_<key> name`, async () => {
      deadIn(C, CONV_NAME, CONVERSATIONAL)
      const { opts } = await revive(C, tier)
      expect(opts.name).toBe(CONV_NAME)
      expect(opts.specialist).toBe(CONVERSATIONAL)
    })

    test(`${tier}: a per-conversation session a schedule named (its conversation on its record) keeps that name and its conversation`, async () => {
      deadIn(C, 'review-w49', CONVERSATIONAL, 'claude', NAMED)
      const { opts } = await revive(C, tier)
      expect(opts.name).toBe('review-w49')
      expect(opts.specialist).toBe(CONVERSATIONAL)
      expect(opts.conversation).toEqual(NAMED)
    })
  }

  test("a schedule-named session with no stored policy still acts for its specialist, from its record's conversation, and so is restricted", async () => {
    deadIn(C, 'review-w49', CONVERSATIONAL, 'claude', NAMED)
    delete (registry.get(`sess-review-w49-${C}`) as any).policy
    delete (threadRegistry.get(C)!.sessionHistory[0] as any).policy
    const { opts } = await revive(C, 'respawn')
    expect(opts.specialist).toBe(CONVERSATIONAL)
    const r = resolvePolicy({ named: opts.specialist, records: [opts.carryOver], sits: { threadId: C, tmuxName: opts.name } })
    expect(isRestrictedPolicy(r.current)).toBe(true)
  })

  test("a schedule-named session in an old thread its conversation has left does not claim its name", async () => {
    deadIn(OLD, 'review-w49', CONVERSATIONAL, 'claude', NAMED)
    deadIn(C, 'review-w49', CONVERSATIONAL, 'claude', NAMED)
    threadRegistry.get(C)!.sessionHistory[0]!.startedAt = 5
    threadRegistry.get(C)!.sessionHistory[0]!.endedAt = 6
    const { opts } = await revive(OLD, 'respawn')
    expect(opts.name).toBeUndefined()
  })

  test('a restricted specialist still resolves a restricted policy, as the spawn would', async () => {
    deadIn(W, RESTRICTED, RESTRICTED)
    const { opts } = await revive(W, 'respawn')
    expect(opts.name).toBe(RESTRICTED)
    const r = resolvePolicy({ named: opts.specialist, records: [opts.carryOver], sits: { threadId: W, tmuxName: opts.name } })
    expect(r.specialistId).toBe(RESTRICTED)
    expect(isRestrictedPolicy(r.current)).toBe(true)
  })

  test("a per-conversation session with no stored policy still acts for its specialist, and so is restricted", async () => {
    deadIn(C, CONV_NAME, CONVERSATIONAL)
    const record = registry.get(`sess-${CONV_NAME}-${C}`)!
    delete (record as any).policy
    delete (threadRegistry.get(C)!.sessionHistory[0] as any).policy
    const { opts } = await revive(C, 'respawn')
    const r = resolvePolicy({ named: opts.specialist, records: [opts.carryOver], sits: { threadId: C, tmuxName: opts.name } })
    expect(r.specialistId).toBe(CONVERSATIONAL)
    expect(isRestrictedPolicy(r.current)).toBe(true)
  })

  // A thread another specialist now points at, whose last session is its own specialist's: one would answer the other's messages
  // with the wrong access, in either direction. Refused before any tier runs, whichever tier would have run.
  // [what, the dead session's name, its own specialist, the thread it sits in, whose thread that is now, with a stored policy only]
  const contested: Array<[string, string, string, string, string, boolean]> = [
    ["an open conversation's session in a restricted specialist's thread", `${OPEN_CONVERSATIONAL}_c1`, OPEN_CONVERSATIONAL, W, RESTRICTED, false],
    ["a restricted conversation's session in an open specialist's thread", CONV_NAME, CONVERSATIONAL, T, SHARED, false],
    ["a restricted specialist's session in an open specialist's thread", RESTRICTED, RESTRICTED, T, SHARED, true],
  ]
  for (const [what, tmux, own, threadId, threadSpecialist, storedOnly] of contested) {
    for (const tier of ['resume', 'fork', 'respawn'] as const) {
      for (const stored of storedOnly ? [true] : [false, true]) {
        test(`${what} is not revived (${tier}, ${stored ? 'stored policy' : 'no stored policy'})`, async () => {
          deadIn(threadId, tmux, own)
          if (!stored) {
            delete (registry.get(`sess-${tmux}-${threadId}`) as any).policy
            delete (threadRegistry.get(threadId)!.sessionHistory[0] as any).policy
          }
          if (tier === 'fork') resumeOk = false
          const out = await reviveThread({ thread: threadRegistry.get(threadId)!, backoffKey: threadSpecialist, ...(tier === 'respawn' && { respawnOnly: true }) })
          expect(out).toMatchObject({ ok: false, failure: { kind: 'contested' } })
          expect(activeBackoff(threadSpecialist)).toBeUndefined()
          expect(out.ok).toBe(false)
          if (!out.ok) {
            expect(out.failure.kind).toBe('contested')
            const reason = out.failure.reason
            expect(reason).toContain(`${tmux} acts for specialist ${own}, and this thread is now specialist ${threadSpecialist}'s`)
            expect(reason).toContain(`hydra spawn --specialist ${threadSpecialist}`)
            expect(reason).toContain(`hydra specialist set ${threadSpecialist} --thread <thread>`)
          }
          expect(asked).toHaveLength(0)
        })
      }
    }
  }

  test('`recover` of a contested session tells why, and boot recovery stops trying it', async () => {
    deadIn(W, `${OPEN_CONVERSATIONAL}_c1`, OPEN_CONVERSATIONAL)
    const sent: string[] = []
    const real = { send: gateway.send, react: gateway.react }
    ;(gateway as any).send = async (_c: string, text: string) => { sent.push(text); return { id: `m${sent.length}` } }
    ;(gateway as any).react = async () => {}
    try {
      const name = `${OPEN_CONVERSATIONAL}_c1`
      await handleRecoverIntercept({ id: 'm-rec', channelId: W, authorId: 'u1', authorUsername: 'op', content: `recover ${name}`, isDM: false, isThread: true,
        isBot: false, parentChannelId: 'p', hasExistingThread: false, existingThreadId: null, referenceMessageId: null, effectiveThreadId: W, attachments: [], createdAt: new Date() } as any, name)
      expect(asked).toHaveLength(0)
      expect(sent.join('\n')).toContain(`acts for specialist ${OPEN_CONVERSATIONAL}, and this thread is now specialist ${RESTRICTED}'s`)
      expect(registry.get(`sess-${name}-${W}`)!.suppressAutoRecover).toBe(true)
    } finally {
      ;(gateway as any).send = real.send
      ;(gateway as any).react = real.react
    }
  })

  test("the specialist's own fill of a contested thread is not refused: it names itself", async () => {
    deadIn(W, `${OPEN_CONVERSATIONAL}_c1`, OPEN_CONVERSATIONAL)
    const out = await reviveThread({ thread: threadRegistry.get(W)!, name: RESTRICTED, specialist: RESTRICTED })
    expect(out.ok).toBe(true)
    expect(asked.at(-1)!.opts).toMatchObject({ name: RESTRICTED, specialist: RESTRICTED })
  })

  test('a session with no specialist of its own, revived in a specialist\'s thread, becomes its occupant', async () => {
    deadIn(W, 'otter', RESTRICTED)
    delete (registry.get(`sess-otter-${W}`) as any).policy
    delete (threadRegistry.get(W)!.sessionHistory[0] as any).policy
    const { opts } = await revive(W, 'respawn')
    expect(opts).toMatchObject({ name: RESTRICTED, specialist: RESTRICTED })
    const r = resolvePolicy({ named: opts.specialist, records: [opts.carryOver], sits: { threadId: W, tmuxName: opts.name } })
    expect(isRestrictedPolicy(r.current)).toBe(true)
  })

  test('a dead record in an old thread its specialist has left does not claim the name', async () => {
    deadIn(OLD, SHARED, SHARED)
    for (const tier of ['resume', 'respawn'] as const) {
      const { opts } = await revive(OLD, tier)
      expect(opts.name).toBeUndefined()
      // Not offered as a reuse either: it would only be refused (below) or renamed.
      expect(opts.reuseName).toBeUndefined()
      expect(opts.cwd).toBeUndefined()
    }
  })

  test("a conversation's session in an old thread its conversation has left neither claims nor reuses its name", async () => {
    deadIn(C, CONV_NAME, CONVERSATIONAL)
    const OLD_C = `${C}-old`
    deadIn(OLD_C, CONV_NAME, CONVERSATIONAL)
    // The conversation's record now sits in its new thread (C): the old thread's revive is not the conversation.
    registry.delete(`sess-${CONV_NAME}-${OLD_C}`)
    const { opts } = await revive(OLD_C, 'resume')
    expect(opts.name).toBeUndefined()
    expect(opts.reuseName).toBeUndefined()
  })

  test('a running session holding the name in another thread refuses the revive once, with the fix, and starts nothing', async () => {
    deadIn(T, SHARED, SHARED)
    registry.set('holder', { sessionId: 'holder', tmuxName: SHARED, threadId: OLD, engine: 'claude', createdAt: 3, lastActive: 3,
      adapter: fakeAdapter({ liveness: () => 'alive' }) } as unknown as SessionInfo)
    seeded.push('holder')
    const out = await reviveThread({ thread: threadRegistry.get(T)!, backoffKey: SHARED })
    expect(out).toMatchObject({ ok: false, failure: { kind: 'held-elsewhere', heldIn: OLD } })
    expect(activeBackoff(SHARED)).toBeUndefined()
    expect(out.ok).toBe(false)
    if (!out.ok) {
      expect(out.failure.reason).toContain(`hydra specialist set ${SHARED} --thread ${OLD}`)
    }
    expect(asked).toHaveLength(0)
  })

  test('a plain session keeps reusing its own name', async () => {
    deadIn(OLD, 'otter', SHARED)
    const { opts } = await revive(OLD, 'resume')
    expect(opts.reuseName).toBe('otter')
    expect(opts.name).toBeUndefined()
  })
})

// The same meeting reached without a revive by hand: a conversation's fill into its last thread, a delivery to a specialist whose
// thread a session acting for another holds, and moving a pointer onto such a thread.
describe("one specialist's session never answers in another specialist's thread", () => {
  const CHAT_C1 = `${OPEN_CONVERSATIONAL}_c1`
  const realThreadExists = specialistDeps.threadExists
  beforeEach(() => { specialistDeps.threadExists = async () => true })
  afterEach(() => { specialistDeps.threadExists = realThreadExists })
  const recipe = { kickoff: 'be the helper', workdir, channel: '555', updatedAt: 0 } as unknown as Specialist
  const live = (sessionId: string, tmuxName: string, threadId: string, specialist?: string) => {
    const policy = specialist && bornPolicy(specialist)
    registry.set(sessionId, { sessionId, tmuxName, threadId, engine: 'claude', createdAt: 3, lastActive: 3, sessionType: 'thread_owner',
      adapter: fakeAdapter({ liveness: () => 'alive' }), ...(policy && { policy }) } as unknown as SessionInfo)
    registry.threadToSession.set(threadId, sessionId)
    threads.add(threadId)
    seeded.push(sessionId)
  }
  const refusal = async (p: Promise<unknown>) => { try { await p } catch (e) { return e as SpecialistError } throw new Error('not refused') }

  test("a conversation's fill into its last thread, now a restricted specialist's, is refused, and nothing starts", async () => {
    deadIn(W, CHAT_C1, OPEN_CONVERSATIONAL)
    const err = await refusal(ensureSpecialist(CHAT_C1, 'tester', recipe))
    expect(err).toBeInstanceOf(SpecialistError)
    expect(err.failure.kind).toBe('gone')
    expect(err.message).toContain(`${CHAT_C1} acts for specialist ${OPEN_CONVERSATIONAL}, and this thread is now specialist ${RESTRICTED}'s`)
    expect(asked).toHaveLength(0)
  })

  test("a delivery to a specialist whose thread a session acting for another holds live is refused, not delivered to it", async () => {
    live('live-chat', CHAT_C1, W, OPEN_CONVERSATIONAL)
    const err = await refusal(ensureSpecialist(RESTRICTED, 'tester'))
    expect(err.failure.kind).toBe('gone')
    expect(err.message).toContain(`${CHAT_C1} acts for specialist ${OPEN_CONVERSATIONAL}, and this thread is now specialist ${RESTRICTED}'s, so nothing was delivered to it for ${RESTRICTED}`)
    // Its own conversation still reaches it.
    expect((await ensureSpecialist(CHAT_C1, 'tester', recipe)).info.sessionId).toBe('live-chat')
  })

  const set = (name: string, thread: string) => handleCLIRequest({ type: 'cli', command: 'specialist', id: `set-${thread}`, params: { action: 'set', name, thread } } as any)

  test("a pointer is not moved onto another specialist's thread", async () => {
    const out = await set(RESTRICTED, T)
    expect(out).toMatchObject({ ok: false, exitCode: 3 })
    expect((out as any).error).toContain(`thread ${T} is specialist ${SHARED}'s`)
  })

  test('a pointer is not moved onto a thread where a session acting for another specialist runs', async () => {
    live('live-chat-2', CHAT_C1, 'thread-rid-free', OPEN_CONVERSATIONAL)
    const out = await set(RESTRICTED, 'thread-rid-free')
    expect(out).toMatchObject({ ok: false, exitCode: 3 })
    expect((out as any).error).toContain(`${CHAT_C1} is running in thread thread-rid-free and acts for specialist ${OPEN_CONVERSATIONAL}`)
  })

  test('a pointer still moves onto a thread whose running session acts for no specialist', async () => {
    live('live-otter', 'otter', 'thread-rid-plain')
    expect(await set(RESTRICTED, 'thread-rid-plain')).toMatchObject({ ok: true })
  })
})

describe('backstop: a spawn never renames a specialist it did not claim', () => {
  test("a reuse of a declared specialist's id with no claim is refused, not given a catalog name", async () => {
    await expect(doSpawnSession('topic', undefined, undefined, { existingThreadId: T, reuseName: SHARED })).rejects.toThrow(`session name "${SHARED}" is specialist ${SHARED}'s`)
  })
})

// agy and omp resume at launch (doSpawnSession with resumeSession), not through tryResume: the same identity reaches that tier,
// and boot recovery, which now takes them, refuses them in another specialist's thread as it refuses Claude's.
describe('agy and omp sessions take the same identity on their resume tier', () => {
  for (const engine of ['agy', 'omp'] as const) {
    test(`${engine}: the specialist whose thread this is resumes under its id, claimed, not reused`, async () => {
      deadIn(T, SHARED, SHARED, engine)
      const { opts } = await revive(T, 'resume')
      expect(opts).toMatchObject({ engine, name: SHARED, specialist: SHARED, resumeSession: { fromSessionId: `sess-${SHARED}-${T}` } })
      expect(opts.reuseName).toBeUndefined()
    })

    test(`${engine}: a plain session resumes under its own old name`, async () => {
      deadIn(OLD, 'otter', SHARED, engine)
      delete (registry.get(`sess-otter-${OLD}`) as any).policy
      delete (threadRegistry.get(OLD)!.sessionHistory[0] as any).policy
      const { opts } = await revive(OLD, 'resume')
      expect(opts).toMatchObject({ engine, reuseName: 'otter' })
      expect(opts.name).toBeUndefined()
    })

    test(`${engine}: boot recovery does not revive a conversation's session in another specialist's thread, and stops trying it`, async () => {
      const name = `${OPEN_CONVERSATIONAL}_c1`
      deadIn(W, name, OPEN_CONVERSATIONAL, engine)
      registry.get(`sess-${name}-${W}`)!.adapter = engines[engine]   // its own engine decides whether boot recovery takes it
      const fake = withFakeTmux()
      const env = { a: process.env.HYDRA_AUTO_RECOVER, s: process.env.SPAWN_CWD }
      const real = { send: gateway.send, sendDM: (gateway as any).sendDM }
      ;(gateway as any).send = async () => ({ id: 'm' })
      ;(gateway as any).sendDM = async () => ({ id: 'm' })
      process.env.HYDRA_AUTO_RECOVER = '1'
      process.env.SPAWN_CWD = fake.dir
      try {
        expect(bootRecoveryCandidate(registry.get(`sess-${name}-${W}`)!)).toBe(true)
        await autoRecoverAfterBoot()
        expect(asked).toHaveLength(0)
        expect(registry.get(`sess-${name}-${W}`)!.suppressAutoRecover).toBe(true)
      } finally {
        ;(gateway as any).send = real.send
        ;(gateway as any).sendDM = real.sendDM
        for (const [k, v] of [['HYDRA_AUTO_RECOVER', env.a], ['SPAWN_CWD', env.s]] as const) {
          if (v === undefined) delete process.env[k]; else process.env[k] = v
        }
        fake.restore()
      }
    })
  }
})
