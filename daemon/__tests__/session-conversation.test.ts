// A conversation's own session carries its identity on its record (`conversation`: the specialist and the conversation), so its
// name can be anything (a schedule's session_name). Every start writes it, every path a session starts or continues on keeps it,
// and every reader takes it from the record, the `<specialist>_<conversation>` name only for a record written before it was kept.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { doSpawnSession } from '../../app/session-lifecycle.js'
import { carryOver } from '../../app/lifecycle/channel.js'
import * as spawnModule from '../../app/lifecycle/spawn.js'
import { tryResume } from '../../app/lifecycle/revive.js'
import { emitSessionDeath } from '../../app/lifecycle/kill.js'
import { markDead, registry, threadRegistry, type SessionInfo, type ThreadMetadata } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { engines } from '../../sessions/engine-instances.js'
import { _resetRecoveryDeps, _setRecoveryDeps, reviveThread } from '../../app/recovery.js'
import { _resetBackoff } from '../../infra/recovery-backoff.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { conversationOf, sendsToOf, specialistOf } from '../../sessions/specialists.js'
import { declaredSpecialist } from '../../config/types.js'
import { currentHydraConfig } from '../../infra/hydra-config.js'
import { on } from '../../infra/event-bus.js'
import { hydra } from '../../connectors/slack/__tests__/slack-config.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'

process.stderr.write = (() => true) as any

const CFG = hydra(`operator = "op"\n[people.op]\naddresses = ["slack:UOP"]\n[specialists.rev]\nworkdir = "/w"\nkickoff = "Weekly review."\nsessions = "per-conversation"\nrenamed_from = ["oldrev"]\nrestricted = true\nsends_to = ["ops"]\n[specialists.ops]\nworkdir = "/w"\nkickoff = "k"\n`)
const CONV = { specialist: 'rev', id: 'clock:jobs-rev-2026-12-04T19:00:00.000Z' }

describe('every start writes it, and every continuation keeps it (real doSpawnSession, fake engine)', () => {
  const fakeClaude = {
    provider: 'claude', channel: 'bridge',
    launch: async () => ({ provider: 'claude', model: 'claude-x', identity: { claudeSessionId: 'c1' } }),
    stop: async () => ({ status: 'stopped' }), liveness: () => 'dead', surface: () => null,
  }
  const orig: Record<string, any> = {}
  let fake: FakeTmux
  const THREAD = 'thread-sc'
  beforeAll(() => {
    fake = withFakeTmux()
    orig.claude = engines.claude; orig.send = gateway.send; orig.fetchChannel = gateway.fetchChannel
    orig.getThreadUrl = gateway.getThreadUrl; orig.createThread = gateway.createThread; orig.has = transport.has; orig.sendOrQueue = transport.sendOrQueue
    orig.persist = registry.persist; orig.tpersist = threadRegistry.persist; orig.cwd = process.env.SPAWN_CWD
    engines.claude = fakeClaude as any
    ;(gateway as any).send = async (c: string) => ({ id: 'anchor-1', channelId: c })
    ;(gateway as any).createThread = async () => ({ id: THREAD })
    ;(gateway as any).fetchChannel = async (id: string) => ({ isThread: id !== 'P', isDM: false, parentId: 'P' })
    ;(gateway as any).getThreadUrl = async () => 'https://x/thread'
    ;(transport as any).has = () => false
    ;(transport as any).sendOrQueue = () => {}
    ;(registry as any).persist = () => {}
    ;(threadRegistry as any).persist = () => {}
    process.env.SPAWN_CWD = process.cwd()
  })
  afterEach(() => {
    for (const s of [...registry.values()]) registry.delete(s.sessionId)
    registry.deleteThread(THREAD)
    threadRegistry.threads.delete(THREAD)
  })
  afterAll(() => {
    engines.claude = orig.claude
    for (const k of ['send', 'fetchChannel', 'getThreadUrl', 'createThread'] as const) (gateway as any)[k] = orig[k]
    ;(transport as any).has = orig.has; (transport as any).sendOrQueue = orig.sendOrQueue
    ;(registry as any).persist = orig.persist; (threadRegistry as any).persist = orig.tpersist
    if (orig.cwd === undefined) delete process.env.SPAWN_CWD; else process.env.SPAWN_CWD = orig.cwd
    fake.restore()
  })

  test('a birth that names it (a fill) writes it on the record and on the thread\'s history entry, under the name it was given', async () => {
    const r = await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, name: 'review-w49', conversation: CONV })
    expect(registry.get(r.sessionId)).toMatchObject({ tmuxName: 'review-w49', conversation: CONV })
    expect(threadRegistry.get(THREAD)!.sessionHistory.at(-1)).toMatchObject({ tmuxName: 'review-w49', conversation: CONV })
  })

  test('a continuation given the dead record\'s carry-over (a handoff, a revive whose record is gone) keeps it', async () => {
    const r = await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, carryOver: carryOver({ conversation: CONV } as SessionInfo) })
    expect(registry.get(r.sessionId)?.conversation).toEqual(CONV)
  })

  test('a spawn into the thread that continues nothing (no carry-over, none named) is no conversation\'s session', async () => {
    const dead = { sessionId: 'sc-dead', tmuxName: 'review-w49', threadId: THREAD, createdAt: 1, lastActive: 1, listening: false, engine: 'claude', sessionType: 'thread_owner',
      deadAt: Date.now(), conversation: CONV, adapter: { stop: async () => ({ status: 'stopped' }), liveness: () => 'dead', isConnected: () => false } } as unknown as SessionInfo
    registry.set(dead.sessionId, dead)
    registry.threadToSession.set(THREAD, dead.sessionId)
    const r = await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD })
    expect(registry.get(r.sessionId)?.conversation).toBeUndefined()
  })
})

describe('a revive keeps it on every tier, from the record or, a kill having deleted that, the history entry', () => {
  let asked: Array<{ tier: string; opts: any }> = []
  const thread = (entry: Record<string, unknown>): ThreadMetadata => ({ threadId: 'sc-rev-thread', topic: 't', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0,
    sessionHistory: [{ sessionId: 'sc-gone', tmuxName: 'review-w49', originType: 'spawn', engine: 'claude', startedAt: 1, endedAt: 2, messageCount: 0, claudeSessionId: 'cs-1', ...entry }] } as any)
  afterEach(() => { _resetRecoveryDeps(); _resetBackoff(); _setHydraConfigForTesting(undefined); asked = []; registry.delete('sc-gone') })
  const stub = () => _setRecoveryDeps({
    tryResume: (async (d: any) => { asked.push({ tier: 'resume', opts: d }); return null }) as any,
    doSpawnSession: (async (_t: string, _c: unknown, _m: unknown, o: any) => { asked.push({ tier: o.forkFrom ? 'fork' : 'spawn', opts: o }); throw new Error('no') }) as any,
    tryRespawn: (async (_th: string, _t: string, _f: string, _m: string, extra: any) => { asked.push({ tier: 'respawn', opts: extra }); return null }) as any,
  })

  test('history entry only (the record is gone): resume, then respawn, each told the conversation', async () => {
    _setHydraConfigForTesting(CFG); stub()
    await reviveThread({ thread: thread({ conversation: CONV }) })
    expect(asked.map(a => a.tier)).toContain('resume')
    expect(asked.map(a => a.tier)).toContain('respawn')
    for (const a of asked) expect(a.opts.conversation).toEqual(CONV)
  })

  test('the dead record: its conversation wins; a fill names it explicitly', async () => {
    _setHydraConfigForTesting(CFG); stub()
    registry.set('sc-gone', { sessionId: 'sc-gone', tmuxName: 'review-w49', threadId: 'sc-rev-thread', createdAt: 1, lastActive: 1, engine: 'claude', sessionType: 'thread_owner', conversation: CONV,
      adapter: { stop: async () => ({ status: 'stopped' }), liveness: () => 'dead', isConnected: () => false } } as any)
    await reviveThread({ thread: thread({}) })
    for (const a of asked) expect(a.opts.conversation).toEqual(CONV)
    asked = []
    registry.delete('sc-gone')
    const named = { specialist: 'rev', id: 'clock:other' }
    await reviveThread({ thread: thread({}), conversation: named })
    for (const a of asked) expect(a.opts.conversation).toEqual(named)
  })

  test('the resume tier hands it on to the start it makes', async () => {
    const spy = spyOn(spawnModule, 'doSpawnSession').mockImplementation((async () => { throw new Error('stop here') }) as any)
    try {
      expect(await tryResume({ topic: 't', threadId: 'sc-rev-thread', claudeSessionId: 'cs-1', reuseName: 'review-w49', conversation: CONV })).toBeNull()
      expect(spy.mock.calls[0]![3]).toMatchObject({ resumeFrom: 'cs-1', conversation: CONV })
    } finally { spy.mockRestore() }
  })

  test('a legacy entry (no conversation): the tiers are told none, as before', async () => {
    _setHydraConfigForTesting(CFG); stub()
    await reviveThread({ thread: thread({ tmuxName: 'rev_clock-k' }) })
    expect(asked.length).toBeGreaterThan(0)
    for (const a of asked) expect(a.opts.conversation).toBeUndefined()
  })
})

describe('whose it is, read from the record; the name only for a record from before', () => {
  afterEach(() => _setHydraConfigForTesting(undefined))

  test('a named session acts for its specialist: sends_to, tools, Slack rights; a renamed specialist\'s through renamed_from', () => {
    _setHydraConfigForTesting(CFG)
    const s = { tmuxName: 'review-w49', threadId: 't-x', conversation: CONV }
    expect(conversationOf(s)).toEqual({ specialist: 'rev', id: CONV.id })
    expect(specialistOf(s)).toBe('rev')
    expect(sendsToOf(s)).toEqual(['ops'])
    expect(conversationOf({ tmuxName: 'review-w48', conversation: { specialist: 'oldrev', id: 'clock:k' } })).toEqual({ specialist: 'rev', id: 'clock:k' })
    // A record from before: its name says whose; the conversation cannot be read back from it.
    expect(conversationOf({ tmuxName: 'rev_clock-k' })).toEqual({ specialist: 'rev' })
    expect(conversationOf({ tmuxName: 'oldrev_c0x' })).toEqual({ specialist: 'rev' })
    // Not a per-conversation specialist's, or not declared: none.
    expect(conversationOf({ tmuxName: 'x', conversation: { specialist: 'ops', id: 'c' } })).toBeUndefined()
    expect(conversationOf({ tmuxName: 'x', conversation: { specialist: 'gone', id: 'c' } })).toBeUndefined()
    expect(conversationOf({ tmuxName: 'ops' })).toBeUndefined()
  })

  test('revert walk: the build before this reads a new record by its name only, so it sees no specialist: no sends_to, no answer rights as the specialist, not counted against max_sessions; its confinement is its stored policy, which that build reads as before', () => {
    _setHydraConfigForTesting(CFG)
    // sessions/specialists.ts conversationSpecialistOf at the parent commit, verbatim but for its config read.
    const before = (tmuxName: string | undefined): string | undefined => {
      const i = tmuxName?.indexOf('_') ?? -1
      if (!tmuxName || i <= 0) return undefined
      const s = declaredSpecialist(currentHydraConfig(), tmuxName.slice(0, i))
      return s?.sessions === 'per-conversation' ? s.id : undefined
    }
    expect(before('review-w49')).toBeUndefined()            // no sends_to, no Slack answer rights, not counted against max_sessions
    expect(before('rev_clock-k')).toBe('rev')               // a legacy record still reads as it did
    // A record JSON from this build round-trips through a plain parse: the old loader keeps the unknown field and ignores it.
    const rec = JSON.parse(JSON.stringify({ sessionId: 's', tmuxName: 'review-w49', conversation: CONV }))
    expect(rec.conversation).toEqual(CONV)
  })

  test('a session\'s end, killed or found dead, says whose it was, so the Slack connector can wake that specialist\'s waiting conversations', () => {
    const seen: unknown[] = []
    const off = on('session:death', e => { seen.push(e) }, 'test: capture')
    const offDead = on('session:marked-dead', e => { seen.push(e) }, 'test: capture')
    emitSessionDeath({ sessionId: 'sc-d', threadId: 't', tmuxName: 'review-w49', sessionType: 'thread_owner', conversation: CONV } as SessionInfo)
    const found = { sessionId: 'sc-md', threadId: 't', tmuxName: 'review-w49', sessionType: 'thread_owner', conversation: CONV, adapter: { stop: async () => ({}) } } as unknown as SessionInfo
    markDead(found, 'died from crash')   // found dead (a crash, an idle end the health poll sees)
    off(); offDead()
    expect(seen).toEqual([expect.objectContaining({ tmuxName: 'review-w49', conversation: CONV }), expect.objectContaining({ sessionId: 'sc-md', conversation: CONV })])
  })
})
