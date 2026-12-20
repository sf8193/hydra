import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { on } from '../../infra/event-bus.js'
import { carryOver, doSpawnSession, recoveryCarry } from '../../app/session-lifecycle.js'
import { markOperatorWrote, needsOperator } from '../../infra/home-status.js'
import { parentSessionOf, registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { engines } from '../../sessions/engine-instances.js'
import { _pendingForTesting, _reportsForTesting, _resetDeps, _resetReplyGuardForTesting, _setDeps, handleSilenceEvent, reportSent } from '../../app/reply-guard.js'
import { recordAndAnnounceSpawn } from '../../app/lifecycle/spawn-stages.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'

process.stderr.write = (() => true) as any

// A fresh thread spawn is a request: a text-only first answer must be relayed by the silence escalation.
const fakeClaude = {
  provider: 'claude', channel: 'bridge',
  launch: async () => ({ provider: 'claude', model: 'claude-x', identity: { claudeSessionId: 'c1' } }),
  stop: async () => ({ status: 'stopped' }), liveness: () => 'dead', surface: () => null,
}
const orig: Record<string, any> = {}
let fake: FakeTmux

beforeAll(() => {
  fake = withFakeTmux()
  orig.claude = engines.claude; orig.send = gateway.send; orig.fetchChannel = gateway.fetchChannel
  orig.getThreadUrl = gateway.getThreadUrl; orig.createThread = gateway.createThread; orig.has = transport.has; orig.sendOrQueue = transport.sendOrQueue
  orig.persist = registry.persist; orig.tpersist = threadRegistry.persist; orig.cwd = process.env.SPAWN_CWD
  engines.claude = fakeClaude as any
  ;(gateway as any).send = async (c: string) => ({ id: 'anchor-1', channelId: c })
  ;(gateway as any).createThread = async () => ({ id: 'thread-1' })
  ;(gateway as any).fetchChannel = async (id: string) => ({ isThread: id !== 'P', isDM: false, parentId: 'P' })
  ;(gateway as any).getThreadUrl = async () => 'https://x/thread'
  ;(transport as any).has = () => false
  ;(transport as any).sendOrQueue = () => {}
  ;(registry as any).persist = () => {}
  ;(threadRegistry as any).persist = () => {}
  process.env.SPAWN_CWD = process.cwd()
  _resetReplyGuardForTesting()
})

afterAll(() => {
  engines.claude = orig.claude
  for (const k of ['send', 'fetchChannel', 'getThreadUrl', 'createThread'] as const) (gateway as any)[k] = orig[k]
  ;(transport as any).has = orig.has; (transport as any).sendOrQueue = orig.sendOrQueue
  ;(registry as any).persist = orig.persist; (threadRegistry as any).persist = orig.tpersist
  if (orig.cwd === undefined) delete process.env.SPAWN_CWD; else process.env.SPAWN_CWD = orig.cwd
  _resetReplyGuardForTesting()
  fake.restore()
})

test('spawning a thread session arms the reply guard on the spawn message', async () => {
  const r = await doSpawnSession('t', 'P', 'spawn-msg-1', { initiator: 'sam' })
  const p = [..._pendingForTesting().values()].find(x => x.sessionId === r.sessionId)
  expect(p).toMatchObject({ chatId: r.threadId, messageId: 'spawn-msg-1', user: 'sam' })
  expect(_reportsForTesting().has(r.sessionId)).toBe(false)
  registry.delete(r.sessionId)
})

// A notice held for a thread is told when its owner takes it: a restricted session's bridge registers before that, and is told nothing.
test('the session that owns a spawned thread announces taking it', async () => {
  const claimed: Array<{ threadId: string; sessionId: string }> = []
  const off = on('thread:claimed', e => { claimed.push(e) }, 'test: the thread was taken')
  try {
    const r = await doSpawnSession('t', 'P', 'spawn-msg-c', { initiator: 'sam' })
    expect(claimed).toEqual([{ threadId: r.threadId, sessionId: r.sessionId }])
    registry.delete(r.sessionId)
  } finally { off() }
})

// CLI spawns (weekly-replay-cron) pass no message id: the anchor message the daemon posts stands in.
test('a CLI spawn with no message id arms it on the anchor message', async () => {
  const r = await doSpawnSession('t', 'P', undefined, { initiator: 'cron', trigger: 'CLI' })
  const p = [..._pendingForTesting().values()].find(x => x.sessionId === r.sessionId)
  expect(p).toMatchObject({ chatId: r.threadId, messageId: 'anchor-1', user: 'cron' })
  registry.delete(r.sessionId)
})

test('a resume or respawn into an existing thread does not arm it', async () => {
  for (const o of [{ resumeFrom: 'C-old', existingThreadId: 'thread-1' }, { existingThreadId: 'thread-1' }]) {
    const r = await doSpawnSession('t', undefined, undefined, o)
    expect([..._pendingForTesting().values()].some(x => x.sessionId === r.sessionId)).toBe(false)
    registry.delete(r.sessionId)
    registry.deleteThread('thread-1')
  }
})

// Guards: the operator's progress, or when they last wrote (a resumed record lit as Needs you again), lost when the same conversation goes on (a resume, or recovery's resume after the record is gone), or a new
// conversation (a handoff, recovery's fork or fresh tier) showing the old one's.
test('a resume keeps the progress with its original time, and when the operator last wrote; a handoff or a recovery tier that is not a resume starts blank', async () => {
  const progress = { inFlight: 'd', next: 'n', needsYou: [], at: 5 }
  registry.set('old-1', { sessionId: 'old-1', tmuxName: 'oldname', threadId: 'thread-c', topic: 't', createdAt: 0, lastActive: 0, listening: false, engine: 'claude', sessionType: 'thread_owner', progress, lastOperatorMessageAt: 7, adapter: fakeClaude } as any)
  const old = registry.get('old-1')!
  const runs = [[{ existingThreadId: 'thread-h', handedOffFrom: 'oldname', carryOver: carryOver(old) }, undefined],
    [{ existingThreadId: 'thread-f', carryOver: recoveryCarry(old) }, undefined],
    [{ resumeFrom: 'C-old', existingThreadId: 'thread-r', carryOver: recoveryCarry(old) }, progress]] as const
  for (const [o, want] of runs) {
    const r = await doSpawnSession('t', undefined, undefined, o as any)
    expect(registry.get(r.sessionId)!.progress).toEqual(want as any)
    expect(registry.get(r.sessionId)!.lastOperatorMessageAt).toBe(want ? 7 : 0)   // 0: a record of this build, never answered by anyone's message
    registry.delete(r.sessionId)
    registry.deleteThread(o.existingThreadId)
  }
  registry.setThread('thread-c', 'old-1')
  const resumed = await doSpawnSession('t', undefined, undefined, { resumeFrom: 'C-old', existingThreadId: 'thread-c' })
  expect(registry.get(resumed.sessionId)!.progress).toEqual(progress)
  expect(registry.get(resumed.sessionId)!.lastOperatorMessageAt).toBe(7)
  registry.delete(resumed.sessionId); registry.deleteThread('thread-c'); registry.delete('old-1')
})

// Guards: a record an older build saved (no lastOperatorMessageAt) resumed after the upgrade, showing again a need answered before it.
test("a resumed record from an older build carries its last message from anyone as the operator's answer", async () => {
  registry.set('old-2', { sessionId: 'old-2', tmuxName: 'oldname2', threadId: 'thread-o', topic: 't', createdAt: 0, lastActive: 0, listening: false, engine: 'claude', sessionType: 'thread_owner', lastUserMessageAt: 9, adapter: fakeClaude } as any)
  const old = registry.get('old-2')!
  const viaRecovery = await doSpawnSession('t', undefined, undefined, { resumeFrom: 'C-old', existingThreadId: 'thread-o2', carryOver: recoveryCarry(old) })
  expect(registry.get(viaRecovery.sessionId)!.lastOperatorMessageAt).toBe(9)
  registry.delete(viaRecovery.sessionId); registry.deleteThread('thread-o2')
  registry.setThread('thread-o', 'old-2')
  const inPlace = await doSpawnSession('t', undefined, undefined, { resumeFrom: 'C-old', existingThreadId: 'thread-o' })
  expect(registry.get(inPlace.sessionId)!.lastOperatorMessageAt).toBe(9)
  registry.delete(inPlace.sessionId); registry.deleteThread('thread-o'); registry.delete('old-2')
})

// Guards: a need hydra raised (attentionAt) vanishing from the board on recovery although the operator never answered.
test('a resumed record keeps attentionAt and needsOperator stays true until the operator replies; a handoff or recovery tier that is not a resume starts without it', async () => {
  const mk = (id: string, thread: string) => registry.set(id, { sessionId: id, tmuxName: id, threadId: thread, topic: 't', createdAt: 0, lastActive: 0, listening: false, engine: 'claude', sessionType: 'thread_owner', attentionAt: 50, lastOperatorMessageAt: 10, adapter: fakeClaude } as any)
  mk('old-3', 'thread-a'); const old = registry.get('old-3')!
  const runs = [[{ existingThreadId: 'thread-ah', handedOffFrom: 'old-3', carryOver: carryOver(old) }, false],
    [{ existingThreadId: 'thread-af', carryOver: recoveryCarry(old) }, false],
    [{ resumeFrom: 'C-old', existingThreadId: 'thread-ar', carryOver: recoveryCarry(old) }, true]] as const
  for (const [o, kept] of runs) {
    const r = registry.get((await doSpawnSession('t', undefined, undefined, o as any)).sessionId)!
    expect(r.attentionAt).toBe(kept ? 50 : undefined)
    expect(needsOperator(r, [])).toBe(kept)
    registry.delete(r.sessionId); registry.deleteThread(o.existingThreadId)
  }
  registry.setThread('thread-a', 'old-3')
  const inPlace = registry.get((await doSpawnSession('t', undefined, undefined, { resumeFrom: 'C-old', existingThreadId: 'thread-a' })).sessionId)!
  expect(inPlace.attentionAt).toBe(50)
  expect(needsOperator(inPlace, [])).toBe(true)
  markOperatorWrote(inPlace, 60)
  expect(needsOperator(inPlace, [])).toBe(false)
  registry.delete(inPlace.sessionId); registry.deleteThread('thread-a'); registry.delete('old-3')
})

// A session's spawn by another session owes that session a report, whatever the child says in its own thread (#1065).
test('a spawn a session asked for owes it a report; a spawn by nobody, or a human fork, owes none; a successor owes what its record owed, to the parent it has', async () => {
  registry.set('pm-1', { sessionId: 'pm-1', tmuxName: 'pmname', threadId: 'pm-thread', topic: 't', createdAt: 0, lastActive: 0, listening: false, engine: 'claude' } as any)
  const r = await doSpawnSession('t', 'P', 'spawn-msg-2', { initiator: 'pmname', parentId: 'pm-1', owesReport: true })
  expect(_reportsForTesting().get(r.sessionId)).toMatchObject({ idleTrusted: true })
  // The report answers the spawn prompt: the first-reply guard is not armed beside it (#1067).
  expect([..._pendingForTesting().values()].some(x => x.sessionId === r.sessionId)).toBe(false)
  expect(registry.get(r.sessionId)!.reportOwedSince).toBeNumber()
  registry.delete(r.sessionId)
  registry.delete('pm-1')

  const solo = await doSpawnSession('t', 'P', 'spawn-msg-3', { initiator: 'sam' })
  expect(_reportsForTesting().has(solo.sessionId)).toBe(false)
  registry.delete(solo.sessionId)

  // A human's fork answers to its source (parentId) but was asked for by the human: it owes the source nothing.
  registry.set('pm-1', { sessionId: 'pm-1', tmuxName: 'pmname', threadId: 'pm-thread', topic: 't', createdAt: 0, lastActive: 0, listening: false, engine: 'claude' } as any)
  const humanFork = await doSpawnSession('t', 'P', 'spawn-msg-4', { initiator: 'sam', parentId: 'pm-1' })
  expect(_reportsForTesting().has(humanFork.sessionId)).toBe(false)
  registry.delete(humanFork.sessionId)
  registry.delete('pm-1')

  // A recovery or handoff carries it (carryOver), and the successor owes it from the same moment.
  const next = await doSpawnSession('t', undefined, undefined, { existingThreadId: 'thread-9', carryOver: { parentId: 'pm-1', reportOwedSince: 1234 } })
  expect(_reportsForTesting().get(next.sessionId)).toMatchObject({ owedSince: 1234, idleTrusted: false })
  expect(registry.get(next.sessionId)!.reportOwedSince).toBe(1234)
  registry.delete(next.sessionId)
  registry.deleteThread('thread-9')
})

// #1067: one request, one guard. A spawn that owes its spawner a report is held by the report guard alone; one that owes none
// (an operator's spawn, or a restricted or write-confined session, which cannot owe one) keeps the first-reply guard. Through the
// real spawn and the real guard: the silence that follows is caught once, and a worker that reported hears nothing.
describe('a spawn is held by one silence guard', () => {
  const relayed: Array<{ to: string; content: string }> = []
  const posts: Array<{ channelId: string; text: string }> = []
  const PM = { sessionId: 'pm-g', tmuxName: 'pmg', threadId: 'pm-g-thread', topic: 't', createdAt: 0, lastActive: 0, listening: false, engine: 'claude' }
  let outcome: { confirmedComplete: boolean; answer: () => string | null }
  beforeEach(() => {
    _resetReplyGuardForTesting()
    relayed.length = 0; posts.length = 0
    outcome = { confirmedComplete: true, answer: () => 'done: all green' }
    registry.set(PM.sessionId, { ...PM } as any)
    _setDeps({
      registryGet: (id) => registry.get(id),
      registryValues: () => registry.values(),
      transportHas: () => true,
      occupancy: () => 'connected',
      transportSendOrQueue: (id, msg) => { relayed.push({ to: id, content: msg.content as string }) },
      gatewaySend: async (channelId, text) => { posts.push({ channelId, text }); return { id: 'm' } },
      safeSend: async (channelId, text) => { posts.push({ channelId, text }); return ['m'] },
      capturePaneScreenshot: async () => null,
      capturePaneText: async () => 'pane',
      turnOutcome: () => outcome,
      isWorking: () => false,
      blockedReason: () => null,
      persist: () => {},
      parentOf: (i) => parentSessionOf(i),
      threadOf: (i) => i.threadId,
    })
  })
  afterEach(() => { _resetDeps(); registry.delete(PM.sessionId) })

  // Past the activity backstop, with the turn over: every guard that is armed acts now; a second look finds nothing left.
  const silence = (tmuxName: string) => {
    const later = Date.now() + 10 * 60_000
    return handleSilenceEvent(tmuxName, later) + handleSilenceEvent(tmuxName, later + 10 * 60_000)
  }
  const worker = () => doSpawnSession('t', 'P', 'spawn-msg-g', { initiator: PM.tmuxName, parentId: PM.sessionId, owesReport: true })

  test('a worker that reported to its spawner gets no notice in its own thread', async () => {
    const r = await worker()
    const info = registry.get(r.sessionId)!
    await reportSent(info, registry.get(PM.sessionId)!, 'result', async () => {})
    expect(silence(r.name)).toBe(0)
    expect(posts).toEqual([])
    expect(relayed).toEqual([])
    registry.delete(r.sessionId)
  })

  test('a silent worker: exactly one relay to its spawner and its one ↪ line, nothing else', async () => {
    const r = await worker()
    expect(silence(r.name)).toBe(1)
    expect(relayed).toEqual([{ to: PM.sessionId, content: expect.stringContaining(`[last message from ${r.name}, relayed by hydra`) }])
    expect(posts).toEqual([{ channelId: r.threadId, text: `↪ ${r.name} ended its turn without reporting to its spawner ${PM.tmuxName}; hydra relayed its last message there.` }])
    registry.delete(r.sessionId)
  })

  test('a worker gone still mid-turn: one notice to its spawner and its one ↪ line', async () => {
    const r = await worker()
    outcome = { confirmedComplete: false, answer: () => null }
    const later = Date.now() + 10 * 60_000
    const n = [0, 1, 2, 3].reduce((acc, i) => acc + handleSilenceEvent(r.name, later + i * 2 * 60_000), 0)
    expect(n).toBe(1)
    expect(relayed).toEqual([{ to: PM.sessionId, content: expect.stringContaining(`[hydra] ${r.name} has not reported to you, and its screen has not changed`) }])
    expect(posts).toEqual([{ channelId: r.threadId, text: `↪ ${r.name} has gone still mid-turn without reporting to its spawner ${PM.tmuxName}; hydra told ${PM.tmuxName}.` }])
    registry.delete(r.sessionId)
  })

  test('an operator spawn from chat still gets the first-reply guard: one notice in its thread', async () => {
    const r = await doSpawnSession('t', 'P', 'spawn-msg-op', { initiator: 'sam' })
    expect(silence(r.name)).toBe(1)
    expect(relayed).toEqual([])
    expect(posts).toEqual([{ channelId: r.threadId, text: expect.stringContaining(`⚠️ **${r.name}** has been silent for`) }])
    registry.delete(r.sessionId)
  })

  // A restricted or write-confined session cannot owe a report (mayOweReport): its record's policy, set before the guards arm (spawn.ts
  // registry.set), says so. Asked for by a session or not, it keeps the first-reply guard. The arming stage is called directly: a real
  // restricted start also runs its start check, which restricted-launch.test.ts and write-confinement-lifecycle.test.ts cover.
  for (const [kind, policy] of [['restricted', { specialist: 'ops', restricted: true }], ['write-confined', { specialist: 'gem', restricted: false, canOnlyWriteTo: 'workdir' }]] as const) {
    test(`a ${kind} worker asked for by a session still gets the first-reply guard: one notice in its thread`, () => {
      const id = `held-${kind}`
      const info = { sessionId: id, tmuxName: `held${kind}`, threadId: `${id}-thread`, topic: 't', createdAt: 0, lastActive: 0, listening: false, engine: 'claude', parentId: PM.sessionId, policy } as any as SessionInfo
      registry.set(id, info)
      recordAndAnnounceSpawn({
        sessionId: id, tmuxName: info.tmuxName, topic: 't', engine: 'claude', adapter: fakeClaude as any,
        launched: { provider: 'claude', model: 'claude-x', identity: { claudeSessionId: `c-${id}` } } as any, url: '',
        originType: 'spawn', isJoin: false, armFirstReply: true,
        thread: { threadId: info.threadId, anchorMessageId: `anchor-${id}`, hydraMadeThread: true, ownerSpawnsInto: false, respawnCount: 0, resumeCount: 0 },
        carry: { parentId: PM.sessionId, actingRecords: [] },
        opts: { initiator: PM.tmuxName, parentId: PM.sessionId, owesReport: true },
      })
      expect(_reportsForTesting().has(id)).toBe(false)
      posts.length = 0 // the spawn line
      expect(silence(info.tmuxName)).toBe(1)
      expect(relayed).toEqual([])
      expect(posts).toEqual([{ channelId: info.threadId, text: expect.stringContaining(`⚠️ **${info.tmuxName}** has been silent for`) }])
      registry.delete(id)
      registry.deleteThread(info.threadId)
    })
  }
})
