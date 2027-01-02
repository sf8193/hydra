// The production router: an operator's message in a specialist's own thread while no session is home there.
// It is held for the specialist, the specialist is started by the rule, and the message lands in its session: never main's.
import { on } from '../../infra/event-bus.js'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { gateway, STATE_DIR } from '../../infra/config.js'
import * as access from '../../sessions/access.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { _setRecoveryDeps, _resetRecoveryDeps, reviveDeps } from '../../app/recovery.js'
import { _resetBackoff } from '../../infra/recovery-backoff.js'
import { _setDaemonStartedAtForTesting } from '../../sessions/occupancy.js'
import { setSpecialistThread } from '../../sessions/specialists.js'
import { _forThreadForTesting, bindSpecialistThreadDrop, _forgetMemory, _resetHeld, drainRestored, heldCount, loadHeld, MAX_HOLD_MS, _restoreHeldForTesting, RETRY_MS, specialistThreadDeps } from '../../app/specialist-thread.js'
import { flushAllHeld, _resetDelivery, _setDeliveryDeps } from '../../app/typed-delivery.js'
import { bindItemClosers, _unbindItemClosersForTesting } from '../../app/item-closers.js'
import { mergeAct } from '../../app/web-merge.js'
import { _resetMergedPrsForTesting } from '../../connectors/github/merged-prs.js'
import { clearIdempotency, listIdempotencyEntries } from '../../infra/idempotency.js'
import { fakeAdapter } from './test-harness.js'
import { setHydra } from './test-hydra.js'
import { needsOperator } from '../../infra/home-status.js'
import { killsInProgress } from '../../app/lifecycle/kill.js'
import { emitSessionDeath } from '../../app/session-lifecycle.js'
import { readFileSync } from 'fs'
import { join } from 'path'

process.stderr.write = (() => true) as any

const CHAN = '300000000000000001'
const OP = '100000000000000001'
// The specialists this test has declared in hydra.toml so far: one table each, rebuilt whenever one is added.
const declared: { name: string; homePlace: boolean; extra?: string }[] = []
const hydra = () => setHydra({ operators: [OP], channels: { [CHAN]: { requireMention: false } }, specialists: declared.map(d => `[specialists.${d.name}]\nworkdir = "/tmp"\nkickoff = "be the specialist"\nreachable_by = ["role:anyone"]\n${d.homePlace ? `home_place = "discord:${CHAN}"\n` : ''}${d.extra ?? ''}`).join('\n') || undefined })

let onMessage: (msg: any) => Promise<any>
const spies: Array<{ mockRestore(): void }> = []
const said: Array<{ threadId: string; text: string }> = []
const landed: Array<{ to: string; content: string }> = []
const spawns: any[][] = []
const timers: Array<() => void> = []
let failSpawn: string | undefined
let refused = false
let engine: Promise<void> | undefined   // set: the engine takes a message only once this resolves
let clock = 1_000_000
let n = 0
const sessions: string[] = []
const threads: string[] = []
const names: string[] = []
const real = { ...specialistThreadDeps, threadExists: reviveDeps.threadExists }

beforeAll(async () => {
  spies.push(spyOn(gateway, 'onMessage').mockImplementation(((cb: any) => { onMessage = cb }) as any))
  spies.push(spyOn(gateway, 'send').mockImplementation((async () => ({ id: 'x' })) as any))
  spies.push(spyOn(gateway, 'typing').mockImplementation((async () => {}) as any))
  spies.push(spyOn(gateway, 'react').mockImplementation((async () => {}) as any))
  spies.push(setHydra({ operators: [OP], channels: { chan: { requireMention: false } } }))
  spies.push(spyOn(transport, 'deliver').mockImplementation((async (to: string, m: any) => { if (m.type === 'notification') landed.push({ to, content: m.content }); await engine; return refused ? { status: 'rejected', reason: 'gone' } : { status: 'accepted', via: 'bridge-socket' } }) as any))
  ;(await import('../../app/router.js')).bindRouter()
})
afterAll(() => { for (const s of spies) s.mockRestore() })

/** A session in `threadId`: alive and bridged unless told otherwise. */
function occupy(threadId: string, o: { alive?: boolean; connected?: boolean; listening?: boolean; tmuxName?: string; createdAt?: number } = {}): SessionInfo {
  const sessionId = `st-sess-${++n}`
  const info = {
    sessionId, tmuxName: o.tmuxName ?? `st-${n}`, topic: 't', threadId, createdAt: o.createdAt ?? Date.now() - 600_000, lastActive: 1, listening: o.listening ?? false,
    engine: 'claude', sessionType: 'thread_owner', adapter: fakeAdapter({ liveness: () => (o.alive ?? true) ? 'alive' : 'dead', usage: () => null }),
  } as unknown as SessionInfo
  registry.set(sessionId, info)
  registry.setThread(threadId, sessionId)
  sessions.push(sessionId); threads.push(threadId)
  return info
}

beforeEach(() => {
  landed.length = 0; said.length = 0; spawns.length = 0; timers.length = 0; failSpawn = undefined; refused = false; engine = undefined; clock = 1_000_000
  reviveDeps.threadExists = async () => true
  _setDaemonStartedAtForTesting(0)
  specialistThreadDeps.now = () => clock
  specialistThreadDeps.after = (_ms, fn) => { timers.push(fn) }
  specialistThreadDeps.say = async (threadId, text) => { said.push({ threadId, text }) }
  const spawn = async (...args: any[]) => {
    spawns.push(args)
    if (failSpawn) throw new Error(failSpawn)
    const threadId = args[3]?.existingThreadId ?? `st-new-${++n}`
    const info = occupy(threadId, { tmuxName: args[3]?.name ?? `st-new-${n}`, connected: false, createdAt: Date.now() })
    return { name: info.tmuxName, sessionId: info.sessionId, threadId, url: '' }
  }
  _setRecoveryDeps({
    doSpawnSession: spawn as any, tryResume: async () => null,
    tryRespawn: ((threadId: string, topic: string, from: string, model: string, extra: any) => spawn(topic, undefined, undefined, { ...extra, existingThreadId: threadId, resurrectFrom: from, model })) as any,
  })
})
afterEach(() => {
  _resetRecoveryDeps(); _resetBackoff(); _resetHeld(); _setDaemonStartedAtForTesting(undefined)
  Object.assign(specialistThreadDeps, real); reviveDeps.threadExists = real.threadExists
  for (const s of sessions.splice(0)) registry.delete(s)
  for (const t of threads.splice(0)) registry.deleteThread(t)
  declared.length = 0; names.length = 0; hydra()
})

const specialist = (threadId: string, extra: Record<string, unknown> = {}) => {
  const name = `stspec${++n}`
  names.push(name)
  declared.push({ name, homePlace: true })
  hydra()
  setSpecialistThread(name, threadId)
  return name
}
const say = (threadId: string, content = 'proceed with it', authorId = OP, tapped?: true, createdAt = new Date()) =>
  onMessage({ id: `m${++n}`, channelId: threadId, authorId, authorUsername: 'u', content, isBot: false, isDM: false, isThread: true, parentChannelId: CHAN, effectiveThreadId: threadId, attachments: [], createdAt, ...(tapped && { tapped }) })
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)) }
const toMain = () => landed.filter(l => l.to === 'main')

test('a vacant specialist thread: the specialist is started, the message lands in its session once, main gets nothing', async () => {
  const name = specialist('st-thread-1')
  await say('st-thread-1')
  await settle()
  expect(spawns).toHaveLength(1)
  expect(spawns[0][3]).toMatchObject({ existingThreadId: 'st-thread-1', specialist: name })
  const started = registry.get(registry.getByThread('st-thread-1')!)!
  expect(landed.map(l => l.to)).toEqual([started.sessionId])
  expect(landed[0].content).toContain('proceed with it')
  expect(toMain()).toHaveLength(0)
  expect(heldCount('st-thread-1')).toBe(0)
  // The operator wrote it: landed, it answers what the session waits on (the Home board's Needs you).
  expect(started.lastOperatorMessageAt).toBeGreaterThan(0)
  // Guards: a held release also stamping lastUserMessageAt, which defers the idle reap and makes the login fallback report busy.
  expect(started.lastUserMessageAt).toBeUndefined()
})

test('an ended session record in a specialist thread is vacant too: started again, not main', async () => {
  specialist('st-thread-2')
  const dead = occupy('st-thread-2', { alive: false, connected: false })
  await say('st-thread-2')
  await settle()
  expect(spawns).toHaveLength(1)
  expect(landed.some(l => l.to === dead.sessionId)).toBe(false)
  expect(toMain()).toHaveLength(0)
  expect(landed).toHaveLength(1)
})

test('an occupied specialist thread is unchanged: straight to its session, nothing started', async () => {
  specialist('st-thread-3')
  const live = occupy('st-thread-3', { listening: true })
  transport.bridges.set(live.sessionId, { sessionId: live.sessionId, socket: { destroyed: false, write: () => true } } as any)
  await say('st-thread-3')
  await settle()
  transport.bridges.delete(live.sessionId)
  expect(spawns).toHaveLength(0)
  expect(landed.map(l => l.to)).toEqual([live.sessionId])
})

test('a message that reaches a session marks its thread in use: boot recovery measures idle from it', async () => {
  const live = occupy('st-plain-heard', { listening: true })
  threadRegistry.set('st-plain-heard', { threadId: 'st-plain-heard', sessionHistory: [], lastHeard: 1 } as any)
  transport.bridges.set(live.sessionId, { sessionId: live.sessionId, socket: { destroyed: false, write: () => true } } as any)
  let heard: number | undefined
  try {
    await say('st-plain-heard'); await settle()
    heard = threadRegistry.get('st-plain-heard')?.lastHeard
  } finally { transport.bridges.delete(live.sessionId); threadRegistry.delete('st-plain-heard') }
  expect(landed.map(l => l.to)).toEqual([live.sessionId])
  expect(heard).toBeGreaterThan(1)
})

// Guards: a teammate's message in a listening thread clearing the operator's Needs you on the Home board, or the operator's not clearing it.
// Only the operator's message takes the route that stamps (deliverToSession, under isAllowed); a guest's is queued by another that
// never reaches markUserMessaged, so the route is what this checks.
test("a chat message from the operator answers what waits on them; a guest's reaches the session by a route that answers nothing", async () => {
  const live = occupy('st-plain-op', { listening: true })
  const rec = () => registry.get(live.sessionId)!
  Object.assign(rec(), { lastOperatorMessageAt: 5, progress: { inFlight: 'd', next: 'n', needsYou: ['pick one'], at: 10 } })
  transport.bridges.set(live.sessionId, { sessionId: live.sessionId, socket: { destroyed: false, write: () => true } } as any)
  try {
    await say('st-plain-op', 'a teammate chimes in', 'someone-else'); await settle()
    expect(landed.map(l => l.to)).toEqual([live.sessionId])
    expect(rec().lastUserMessageAt).toBeUndefined()   // never reached markUserMessaged
    expect(needsOperator(rec(), [])).toBe(true)
    await say('st-plain-op'); await settle()
    expect(rec().lastOperatorMessageAt).toBeGreaterThan(5)
    expect(needsOperator(rec(), [])).toBe(false)
  } finally { transport.bridges.delete(live.sessionId) }
})

// Guards: Merge on Home, which posts "Merged" for the operator, answering a question the session still has open (operator:replied closes it).
test('what a tap says for the operator ends the turn and is no reply, to a live session or held for a specialist', async () => {
  const replied: (string | undefined)[] = [], off = on('operator:replied', e => { replied.push(e.messageId) }, 'test')
  const live = occupy('st-plain-tap', { listening: true })
  transport.bridges.set(live.sessionId, { sessionId: live.sessionId, socket: { destroyed: false, write: () => true } } as any)
  specialist('st-thread-tap')
  try {
    for (const thread of ['st-plain-tap', 'st-thread-tap']) {
      await say(thread, 'Merged', OP, true); await settle()
      expect(registry.get(registry.getByThread(thread)!)!.lastOperatorMessageAt).toBeGreaterThan(0)
    }
    expect(replied).toEqual([])
    await say('st-plain-tap'); await settle()
    expect(replied).toHaveLength(1)
  } finally { off(); transport.bridges.delete(live.sessionId) }
})

// Guards: a message sent before a question was asked, and delivered after it, answering it: the event must carry when it was sent.
test('a reply counts from when it was sent, to a live session or held for a specialist', async () => {
  const at: number[] = [], off = on('operator:replied', e => { at.push(e.at) }, 'test')
  const live = occupy('st-plain-sent', { listening: true })
  transport.bridges.set(live.sessionId, { sessionId: live.sessionId, socket: { destroyed: false, write: () => true } } as any)
  specialist('st-thread-sent')
  try {
    for (const thread of ['st-plain-sent', 'st-thread-sent']) { await say(thread, 'yes', OP, undefined, new Date(5_000)); await settle() }
    expect(at).toEqual([5_000, 5_000])
  } finally { off(); transport.bridges.delete(live.sessionId) }
})

// Guards: the router saying a session took a message its engine refused, which leaves a merge from Home told to nobody.
test('a message to a session says whether it was taken; one held for a specialist is', async () => {
  occupy('st-plain-took', { listening: true })
  specialist('st-thread-took')
  const took = async (thread: string) => await (await say(thread))?.took
  expect([await took('st-plain-took'), await took('st-thread-took')]).toEqual([true, true])
  await settle()
  const replied: unknown[] = [], off = on('operator:replied', e => { replied.push(e) }, 'test')
  refused = true
  try { expect(await took('st-plain-took')).toBe(false) } finally { off() }
  expect(replied).toEqual([])   // and words nobody took close no question
})

// Guards: a merge from Home counted as told for a week, or a question closed, while the message is only in memory, where a restart loses it.
test('a message held in memory until the session is idle is not taken yet', async () => {
  occupy('st-plain-hold', { listening: true })
  const env = { ...process.env }, replied: unknown[] = [], off = on('operator:replied', e => { replied.push(e) }, 'test')
  let working = true
  Object.assign(process.env, { HYDRA_TYPED_DELIVERY_MODE: 'hold', HYDRA_TYPED_DELIVERY_USER_IDS: OP })
  _setDeliveryDeps({ isWorking: async () => working, occupancy: () => 'connected' })
  try {
    expect(await (await say('st-plain-hold'))?.took).toBe(false)
    expect([landed, replied]).toEqual([[], []])
    working = false
    await flushAllHeld(); await settle()
    expect([landed.length, replied.length]).toEqual([1, 1])
  } finally { off(); process.env = env; _resetDelivery() }
})

// Guards: a merge from Home told twice. Its message was held until the session was idle, so hydra told the session too; and one that goes past a held message takes it along, untyped.
test('a merge tapped on Home reaches a working session now though typed messages are held, and it is told once', async () => {
  occupy('st-plain-tap', { listening: true })
  const env = { ...process.env }, PR = 'https://github.com/o/r/pull/42', hydraTold: string[] = []
  let working = true
  Object.assign(process.env, { HYDRA_TYPED_DELIVERY_MODE: 'hold', HYDRA_TYPED_DELIVERY_USER_IDS: OP })
  _setDeliveryDeps({ isWorking: async () => working, occupancy: () => 'connected' })
  bindItemClosers({ deliver: async ({ to }) => { hydraTold.push(to); return { ok: true, status: 'queued', sessionId: 's', sessionName: 's', threadId: to, revived: false } }, readHead: () => new Promise(() => {}) })
  try {
    expect(await (await say('st-plain-tap', 'typed'))?.took).toBe(false)
    expect(await mergeAct('st-plain-tap', { kind: 'merge', askId: 'n', sha: 'aaa', base: 'main', url: PR, failed: false, open: 0 }, {
      asks: () => [{ kind: 'said', askId: 'n', rev: 1, text: '', askedAt: 1, threadId: 'st-plain-tap', canDone: false, canSnooze: true, prUrl: PR }],
      say: async (thread, _key, text) => await (await say(thread, text, OP, true))?.took,
      gql: async () => ({ data: { repository: { viewerDefaultMergeMethod: 'SQUASH', pullRequest: { id: 'P', title: 'Fix', body: '', state: 'MERGED', isDraft: false, mergeable: 'MERGEABLE', headRefOid: 'aaa', baseRefName: 'main', additions: 1, deletions: 1, changedFiles: 1, reviewThreads: { nodes: [] }, commits: { nodes: [] } } } } }),
    })).toBeUndefined()
    expect(landed.map(l => l.content)).toEqual([expect.stringContaining('Merged: ')])
    working = false
    await flushAllHeld(); await settle()
    expect([landed.map(l => l.content.includes('Merged: ')), hydraTold]).toEqual([[true, false], []])
  } finally { _unbindItemClosersForTesting(); for (const e of listIdempotencyEntries()) clearIdempotency(e.key); _resetMergedPrsForTesting(); process.env = env; _resetDelivery() }
})

// Guards: a message lost for good. Its hold was deleted by the delivery of an earlier one, still waiting for the engine when the operator killed the session and wrote again.
test('killed while the engine has not taken the first message: the next one is held on its own, and delivered', async () => {
  specialist('st-thread-slow')
  let accept!: () => void
  engine = new Promise(r => { accept = r })
  await say('st-thread-slow', 'first'); await settle()
  expect([landed.length, heldCount('st-thread-slow')]).toEqual([1, 0])   // handed over: nothing is held, so `!stop` interrupts and a kill counts nothing
  const first = registry.getByThread('st-thread-slow')!
  registry.delete(first); registry.deleteThread('st-thread-slow')
  failSpawn = 'no seat'
  await say('st-thread-slow', 'second'); await settle()
  accept(); await settle()
  expect(heldCount('st-thread-slow')).toBe(1)
  failSpawn = undefined; clock += RETRY_MS + 1; _resetBackoff()
  timers.shift()!(); await settle()
  expect(landed.map(l => l.content.includes('second'))).toEqual([false, true])
})

test('golden: an ordinary session thread is unchanged. Occupied goes to its session; vacant still goes to main, nothing started', async () => {
  const live = occupy('st-plain-1', { listening: true })
  transport.bridges.set(live.sessionId, { sessionId: live.sessionId, socket: { destroyed: false, write: () => true } } as any)
  await say('st-plain-1'); await settle()
  transport.bridges.delete(live.sessionId)
  expect(landed.map(l => l.to)).toEqual([live.sessionId])

  landed.length = 0
  occupy('st-plain-2', { alive: false, connected: false })
  await say('st-plain-2')
  await settle()
  expect(spawns).toHaveLength(0)
  expect(landed.map(l => l.to)).toEqual(['main'])
})

test('only the operator revives: another sender in a vacant specialist thread starts nothing', async () => {
  specialist('st-thread-4')
  await say('st-thread-4', 'hello', 'someone-else')
  await settle()
  expect(spawns).toHaveLength(0)
  expect(heldCount('st-thread-4')).toBe(0)
  expect(landed.map(l => l.to)).toEqual(['main'])  // pre-existing, reported in the PR: this sender's message still falls through to main
})

test('two answers while it starts: one start, both delivered, in order', async () => {
  specialist('st-thread-5')
  await say('st-thread-5', 'first')
  await say('st-thread-5', 'second')
  await settle()
  expect(spawns).toHaveLength(1)
  expect(landed.map(l => l.content.includes('first') ? 'first' : 'second')).toEqual(['first', 'second'])
  expect(toMain()).toHaveLength(0)
})

test('a start that fails is held, told once, retried, and delivered once when it succeeds', async () => {
  specialist('st-thread-6')
  failSpawn = 'no seat'
  await say('st-thread-6')
  await settle()
  expect(landed).toHaveLength(0)
  expect(heldCount('st-thread-6')).toBe(1)
  expect(said).toHaveLength(1)
  expect(said[0].text).toContain('wait for it')
  expect(said[0].text).toContain('no seat')
  expect(timers).toHaveLength(1)

  failSpawn = undefined
  clock += RETRY_MS + 1
  _resetBackoff()
  timers.shift()!()
  await settle()
  expect(heldCount('st-thread-6')).toBe(0)
  expect(landed).toHaveLength(1)
  expect(landed[0].to).not.toBe('main')
  expect(said).toHaveLength(1)
})

test('still not started after the hold: the thread is told what was not delivered and what to do; nothing reaches main', async () => {
  const name = specialist('st-thread-7')
  failSpawn = 'no seat'
  await say('st-thread-7')
  await settle()
  clock += MAX_HOLD_MS + 1
  timers.shift()!()
  await settle()
  expect(heldCount('st-thread-7')).toBe(0)
  expect(landed).toHaveLength(0)
  expect(said).toHaveLength(2)
  expect(said[1].text).toContain('did not start within 60 minutes')
  expect(said[1].text).toContain('1 message was not delivered')
  expect(said[1].text).toContain('no seat')
  expect(said[1].text).toContain(`hydra specialist show ${name}`)
  expect(timers).toHaveLength(0)
})

test('a start that can never succeed is told at once and not held', async () => {
  const name = specialist('st-thread-8')
  // The start is refused outright (exit code 3): another live session already holds the specialist's name.
  occupy('st-elsewhere', { tmuxName: name })
  await say('st-thread-8')
  await settle()
  expect(spawns).toHaveLength(0)
  expect(heldCount('st-thread-8')).toBe(0)
  expect(timers).toHaveLength(0)
  expect(said).toHaveLength(1)
  expect(said[0].text).toContain(`specialist "${name}"`)
  expect(said[0].text).toContain('not delivered')
  expect(landed).toHaveLength(0)
})

test('more answers while a retry is pending join it: one retry chain, one start per attempt, order kept', async () => {
  specialist('st-thread-9')
  failSpawn = 'no seat'
  await say('st-thread-9', 'one')
  await settle()
  await say('st-thread-9', 'two')
  await say('st-thread-9', 'three')
  await settle()
  expect(timers).toHaveLength(1)
  expect(heldCount('st-thread-9')).toBe(3)
  expect(said).toHaveLength(1)

  failSpawn = undefined
  _resetBackoff()
  clock += RETRY_MS + 1
  timers.shift()!()
  await settle()
  expect(landed.map(l => ['one', 'two', 'three'].find(w => l.content.includes(w)))).toEqual(['one', 'two', 'three'])
  expect(toMain()).toHaveLength(0)
})

test('restart: what was held during a failed start is restored and delivered once, in order, to the revived specialist, never main', async () => {
  specialist('st-thread-10')
  failSpawn = 'no seat'
  await say('st-thread-10', 'one')
  await say('st-thread-10', 'two')
  await settle()
  expect(heldCount('st-thread-10')).toBe(2)

  _forgetMemory()                       // the daemon went down: memory is gone, the file stays
  timers.length = 0                     // and so is the retry it had scheduled
  expect(heldCount('st-thread-10')).toBe(0)
  failSpawn = undefined
  _resetBackoff()
  expect(_restoreHeldForTesting()).toBe(2)         // boot
  await settle()
  expect(heldCount('st-thread-10')).toBe(0)
  expect(landed.map(l => ['one', 'two'].find(w => l.content.includes(w)))).toEqual(['one', 'two'])
  expect(toMain()).toHaveLength(0)

  _forgetMemory()                       // a second restart finds nothing left to deliver
  expect(_restoreHeldForTesting()).toBe(0)
  await settle()
  expect(landed).toHaveLength(2)
})

test('restart: a message held between the gateway coming up and the drain joins what was restored; nothing is lost or started twice', async () => {
  specialist('st-thread-15')
  failSpawn = 'no seat'
  await say('st-thread-15', 'one')
  await settle()
  _forgetMemory(); timers.length = 0
  failSpawn = undefined
  _resetBackoff()
  expect(loadHeld()).toBe(1)            // boot, before the gateway starts
  await settle()
  expect(spawns).toHaveLength(1)        // nothing started yet: the failed try before the restart only
  await say('st-thread-15', 'two')      // the gateway is up and a message arrives before the drain
  drainRestored()
  await settle()
  expect(landed.map(l => ['one', 'two'].find(w => l.content.includes(w)))).toEqual(['one', 'two'])
  expect(spawns).toHaveLength(2)
  expect(toMain()).toHaveLength(0)
})

test('restart: a held message that cannot start yet is still there, retried on the stored schedule', async () => {
  specialist('st-thread-11')
  failSpawn = 'no seat'
  await say('st-thread-11', 'wait for me')
  await settle()
  _forgetMemory(); timers.length = 0
  expect(_restoreHeldForTesting()).toBe(1)
  await settle()
  expect(heldCount('st-thread-11')).toBe(1)
  expect(timers).toHaveLength(1)        // still failing: the retry is scheduled again
  expect(said).toHaveLength(1)          // and the thread is not told "held" a second time
  expect(landed).toHaveLength(0)
})

test('restart: expiry runs from the stored time, not from the restart', async () => {
  specialist('st-thread-12')
  failSpawn = 'no seat'
  await say('st-thread-12', 'too late')
  await settle()
  _forgetMemory(); timers.length = 0
  clock += MAX_HOLD_MS + 1              // the daemon was down for more than the hold
  _restoreHeldForTesting()
  await settle()
  expect(heldCount('st-thread-12')).toBe(0)
  expect(landed).toHaveLength(0)
  expect(said.at(-1)!.text).toContain('did not start within 60 minutes')
  expect(said.at(-1)!.text).toContain('1 message was not delivered')
  _forgetMemory()
  expect(_restoreHeldForTesting()).toBe(0)         // said once; not restored again
})

// A per-conversation specialist (a weekly review run by a schedule): each run's session lives in its own thread, and is ended when
// quiet for its `idle`. The idle reap deletes the record; the thread's history entry keeps whose conversation it was.
describe("a per-conversation specialist's ended conversation thread", () => {
  const perConversation = (extra = '') => {
    const name = `stconv${++n}`
    names.push(name)
    declared.push({ name, homePlace: true, extra: `sessions = "per-conversation"\nidle = "4d"\n${extra}` })
    hydra()
    return name
  }
  /** The thread a conversation's own session held, now ended as `endedAs` (its record gone, as a kill leaves it). */
  const endedConversation = (threadId: string, specialist: string, endedAs: string, tmuxName = 'weekly-w1') => {
    threadRegistry.set(threadId, {
      threadId, topic: 'weekly review', respawnCount: 0,
      sessionHistory: [{ sessionId: `old-${threadId}`, tmuxName, originType: 'spawn', startedAt: 1, endedAt: 2, endedAs, messageCount: 1, engine: 'claude', conversation: { specialist, id: 'clock:weekly-1' } }],
    } as any)
    threads.push(threadId)
    made.push(threadId)
  }
  const made: string[] = []
  afterEach(() => { for (const t of made.splice(0)) threadRegistry.delete(t) })
  beforeAll(() => bindSpecialistThreadDrop())

  // Guards: the same loss while the first start is still running: its end deletes only the hold it was for.
  test('a start that ends after a kill leaves the hold made since', async () => {
    specialist('st-thread-rekill')
    const ends: Array<() => void> = [], ensure = specialistThreadDeps.ensure
    specialistThreadDeps.ensure = async (...a) => { await new Promise<void>(r => { ends.push(r) }); return ensure(...a) }
    await say('st-thread-rekill', 'first'); await settle()
    emitSessionDeath({ sessionId: 'x', tmuxName: 'x', threadId: 'st-thread-rekill' } as any, true)
    await say('st-thread-rekill', 'second'); await settle()
    ends[0]!(); await settle()
    expect([landed, heldCount('st-thread-rekill')]).toEqual([[], 1])
    ends[1]!(); await settle()
    expect(landed.map(l => l.content.includes('second'))).toEqual([true])
  })

  test('ended by its idle limit: the reply revives the conversation in its own thread, under its name, and lands there; main gets nothing', async () => {
    const name = perConversation()
    endedConversation('st-conv-1', name, 'killed by hydra')
    await say('st-conv-1', 'looks right, file it')
    await settle()
    expect(spawns).toHaveLength(1)
    expect(spawns[0][3]).toMatchObject({ existingThreadId: 'st-conv-1', name: 'weekly-w1', specialist: name, conversation: { specialist: name, id: 'clock:weekly-1' } })
    const revived = registry.get(registry.getByThread('st-conv-1')!)!
    expect(revived.tmuxName).toBe('weekly-w1')
    expect(landed.map(l => l.to)).toEqual([revived.sessionId])
    expect(landed[0].content).toContain('looks right, file it')
    expect(toMain()).toHaveLength(0)
    expect(heldCount('st-conv-1')).toBe(0)
  })

  test('only the operator revives it: another sender starts nothing', async () => {
    const name = perConversation()
    endedConversation('st-conv-2', name, 'killed by hydra')
    await say('st-conv-2', 'hello', 'someone-else')
    await settle()
    expect(spawns).toHaveLength(0)
    expect(heldCount('st-conv-2')).toBe(0)
    expect(landed.map(l => l.to)).toEqual(['main'])   // as in a declared specialist's thread: this sender's message still falls through to main
  })

  test('killed by a person or an agent: the conversation stays ended; nothing is started (resume by hand still can)', async () => {
    const name = perConversation()
    endedConversation('st-conv-3', name, 'killed')
    await say('st-conv-3')
    await settle()
    expect(spawns).toHaveLength(0)
    expect(heldCount('st-conv-3')).toBe(0)
    expect(landed.map(l => l.to)).toEqual(['main'])
  })

  test('a thread the conversation has since left (its session later ran in another thread) is not revived', async () => {
    const name = perConversation()
    endedConversation('st-conv-4', name, 'killed by hydra')
    endedConversation('st-conv-4b', name, 'killed by hydra')
    threadRegistry.get('st-conv-4b')!.sessionHistory[0].startedAt = 3
    threadRegistry.get('st-conv-4b')!.sessionHistory[0].endedAt = 4
    await say('st-conv-4')
    await settle()
    expect(spawns).toHaveLength(0)
    expect(landed.map(l => l.to)).toEqual(['main'])
  })

  test('at max_sessions: held and told once, retried, delivered to the revived conversation once a place frees', async () => {
    const name = perConversation('max_sessions = 1\n')
    endedConversation('st-conv-5', name, 'killed by hydra')
    const other = occupy('st-conv-other', { tmuxName: 'weekly-w0' })   // another conversation's session holds the one place
    Object.assign(other, { conversation: { specialist: name, id: 'clock:weekly-0' } })
    transport.bridges.set(other.sessionId, { sessionId: other.sessionId, socket: { destroyed: false, write: () => true } } as any)
    try {
      await say('st-conv-5', 'answer')
      await settle()
      expect(spawns).toHaveLength(0)
      expect(heldCount('st-conv-5')).toBe(1)
      expect(said).toHaveLength(1)
      expect(said[0].text).toContain(`${name}'s session for this conversation is not running`)
      expect(said[0].text).toContain('max_sessions 1')
      expect(said[0].text).toContain('this conversation waits for one to end')
      expect(said[0].text).not.toContain('clock:weekly-1')
    } finally { transport.bridges.delete(other.sessionId) }
    registry.delete(other.sessionId); registry.deleteThread('st-conv-other')   // that conversation's session ends: the place is free
    clock += RETRY_MS + 1
    timers.shift()!()
    await settle()
    expect(spawns).toHaveLength(1)
    expect(spawns[0][3]).toMatchObject({ existingThreadId: 'st-conv-5', name: 'weekly-w1' })
    expect(landed.map(l => l.to)).toEqual([registry.getByThread('st-conv-5')!])
    expect(said).toHaveLength(1)
  })

  test('restart: a message held for a conversation is restored as that conversation\'s, and lands in its revived session', async () => {
    const name = perConversation()
    endedConversation('st-conv-6', name, 'killed by hydra')
    failSpawn = 'no seat'
    await say('st-conv-6', 'kept')
    await settle()
    expect(heldCount('st-conv-6')).toBe(1)
    const stored = JSON.parse(readFileSync(join(STATE_DIR, 'held-for-specialist.json'), 'utf8'))
    const storedConversationIds = Object.fromEntries(Object.entries(stored).map(([t, h]: [string, any]) => [t, h.conversationId]))
    _forgetMemory(); timers.length = 0
    failSpawn = undefined
    _resetBackoff()
    expect(_restoreHeldForTesting()).toBe(1)
    await settle()
    expect(spawns.at(-1)![3]).toMatchObject({ existingThreadId: 'st-conv-6', name: 'weekly-w1', conversation: { specialist: name, id: 'clock:weekly-1' } })
    expect(landed.map(l => l.to)).toEqual([registry.getByThread('st-conv-6')!])
    expect(storedConversationIds).toEqual({ 'st-conv-6': 'clock:weekly-1' })   // the file named the conversation
    expect(toMain()).toHaveLength(0)
  })

  test('the conversation\'s session is killed while its reply waits: the waiting reply is dropped, and the thread is told why and that `resume` continues a killed one', async () => {
    const name = perConversation()
    endedConversation('st-conv-7', name, 'killed by hydra')
    failSpawn = 'no seat'
    await say('st-conv-7', 'never mind')
    await settle()
    // The operator kills the conversation's session (its history entry now ends `killed`): the retry finds no owner and says so.
    threadRegistry.get('st-conv-7')!.sessionHistory[0].endedAs = 'killed'
    failSpawn = undefined
    clock += RETRY_MS + 1
    timers.shift()!()
    await settle()
    expect(spawns).toHaveLength(1)   // the failed try only
    expect(heldCount('st-conv-7')).toBe(0)
    expect(said.at(-1)!.text).toContain(`${name}'s session for this conversation was killed, so 1 message was not delivered`)
    expect(said.at(-1)!.text).toContain('`resume` here')
    expect(landed).toHaveLength(0)
  })

  test('while its reply waits, another session takes the thread: the thread is told that, and nothing else', async () => {
    const name = perConversation()
    endedConversation('st-conv-10', name, 'killed by hydra')
    failSpawn = 'no seat'
    await say('st-conv-10', 'later')
    await settle()
    threadRegistry.get('st-conv-10')!.sessionHistory.push({ sessionId: 'other', tmuxName: 'someone', originType: 'spawn', startedAt: 5, endedAt: 6, messageCount: 1, engine: 'claude' } as any)
    failSpawn = undefined
    clock += RETRY_MS + 1
    timers.shift()!()
    await settle()
    expect(heldCount('st-conv-10')).toBe(0)
    expect(said.at(-1)!.text).toBe(`⚠️ Another session has this thread now, so 1 message was not delivered to ${name}'s session for this conversation. Send it again to whoever answers here.`)
  })

  /** The notice said when a held reply's conversation went on in another thread, with the gateway pointing at threads as given. */
  const movedNotice = async (tag: string, pointer: { mention?: (id: string) => string; url: (id: string) => Promise<string> }): Promise<string> => {
    const g = gateway as any
    const saved = { m: g.threadMention, u: g.getThreadUrl }
    g.threadMention = pointer.mention; g.getThreadUrl = pointer.url
    try {
      const name = perConversation()
      endedConversation(`st-${tag}`, name, 'killed by hydra')
      failSpawn = 'no seat'
      await say(`st-${tag}`, 'later')
      await settle()
      endedConversation(`st-${tag}b`, name, 'killed by hydra')
      threadRegistry.get(`st-${tag}b`)!.sessionHistory[0].startedAt = 3
      threadRegistry.get(`st-${tag}b`)!.sessionHistory[0].endedAt = 4
      failSpawn = undefined
      clock += RETRY_MS + 1
      timers.shift()!()
      await settle()
      expect(heldCount(`st-${tag}`)).toBe(0)
      return said.at(-1)!.text
    } finally { g.threadMention = saved.m; g.getThreadUrl = saved.u }
  }
  const moved = (where: string) => `⚠️ This conversation went on in ${where}, so 1 message was not delivered here. Send it there.`

  test('while its reply waits, the conversation goes on in another thread: the thread is told to send it there, by its link', async () => {
    expect(await movedNotice('conv-11', { mention: id => `<#${id}>`, url: async () => 'unused' })).toBe(moved('<#st-conv-11b>'))
  })

  test('where the platform has no link form, the thread is named by its URL', async () => {
    expect(await movedNotice('conv-13', { url: async id => `https://chat.example/${id}` })).toBe(moved('https://chat.example/st-conv-13b'))
  })

  test('where the gateway cannot build a URL (an empty one), the thread is named as another thread', async () => {
    expect(await movedNotice('conv-14', { url: async () => '' })).toBe(moved('another thread'))
  })

  test('a refusal is worded for the thread: no specialist prefix, no raw id, no advice to kill a conversation\'s session', () => {
    const hold = { specialist: 'weekly', conversationId: 'clock:weekly-1' }
    expect(_forThreadForTesting('specialist "weekly-w1": a session named weekly-w1 is running in thread t9', hold)).toBe('a session named weekly-w1 is running in thread t9')
    expect(_forThreadForTesting('specialist "weekly-w1" is already filled by weekly-w1 (thread t9); kill it first to replace it', hold)).toBe('"weekly-w1" is already filled by weekly-w1 (thread t9)')
    expect(_forThreadForTesting('weekly already runs 1 conversation session (max_sessions 1); clock:weekly-1 waits for one to end', hold)).toBe('weekly already runs 1 conversation session (max_sessions 1); this conversation waits for one to end')
    expect(_forThreadForTesting('specialist "weekly": no such thing', { specialist: 'weekly' })).toBe('specialist "weekly": no such thing')   // a declared specialist's: as it was
  })

  test('kill_and_respawn mid-swap: the dying session is not written to; the reply waits for the swap and lands in the fresh session', async () => {
    const name = perConversation()
    endedConversation('st-conv-8', name, 'killed by hydra')
    threadRegistry.get('st-conv-8')!.sessionHistory[0].endedAt = undefined   // the dying session's entry is still open
    // The session being replaced: still a record, still connected, but the swap has unmapped its thread and its kill is under way.
    const dying = occupy('st-conv-8', { tmuxName: 'weekly-w1' })
    Object.assign(dying, { conversation: { specialist: name, id: 'clock:weekly-1' } })
    registry.deleteThread('st-conv-8')
    transport.bridges.set(dying.sessionId, { sessionId: dying.sessionId, socket: { destroyed: false, write: () => true } } as any)
    killsInProgress.add(dying.sessionId)
    try {
      await say('st-conv-8', 'are you there?')
      await settle()
      expect(landed.some(l => l.to === dying.sessionId)).toBe(false)
      // The kill finishes: the record goes.
      transport.bridges.delete(dying.sessionId)
      registry.delete(dying.sessionId)
      killsInProgress.delete(dying.sessionId)
      for (const until = Date.now() + 5000; !landed.length && Date.now() < until;) { await new Promise(r => setTimeout(r, 25)); await settle() }   // untilKilled polls every 100 ms
    } finally { killsInProgress.delete(dying.sessionId); transport.bridges.delete(dying.sessionId) }
    expect(landed.some(l => l.to === dying.sessionId)).toBe(false)
    expect(landed.map(l => l.to)).toEqual([registry.getByThread('st-conv-8')!])
    expect(toMain()).toHaveLength(0)
  })

  test('a kill by the operator while a reply waits drops it once, and says `resume` continues the conversation', async () => {
    const name = perConversation()
    endedConversation('st-conv-9', name, 'killed by hydra')
    failSpawn = 'no seat'
    await say('st-conv-9', 'one')
    await settle()
    expect(heldCount('st-conv-9')).toBe(1)
    const h = threadRegistry.get('st-conv-9')!.sessionHistory   // the session started for the held reply is then killed by the operator
    h.push({ ...h[0], sessionId: 'st-conv-9-s', startedAt: 3, endedAt: 4, endedAs: 'killed' })
    emitSessionDeath({ sessionId: 'st-conv-9-s', tmuxName: 'weekly-w1', threadId: 'st-conv-9' } as any, true)
    await settle()
    expect(heldCount('st-conv-9')).toBe(0)
    const told = said.filter(t => t.text.includes('was killed'))
    expect(told).toHaveLength(1)
    expect(told[0].text).toContain(`${name}'s session for this conversation was killed`)
    expect(told[0].text).toContain('`resume` here')
    expect(landed).toHaveLength(0)
  })

  test('a kill hydra caused (`killed by hydra`) keeps the waiting reply: the thread stays the conversation\'s, so the drop, the notice and the router agree', async () => {
    const name = perConversation()
    endedConversation('st-conv-12', name, 'killed by hydra')
    failSpawn = 'no seat'
    await say('st-conv-12', 'one')
    await settle()
    expect(heldCount('st-conv-12')).toBe(1)
    emitSessionDeath({ sessionId: 'st-conv-12-s', tmuxName: 'weekly-w1', threadId: 'st-conv-12' } as any, true)
    await settle()
    expect(heldCount('st-conv-12')).toBe(1)
    expect(said.filter(t => t.text.includes('not delivered'))).toHaveLength(0)
    failSpawn = undefined   // the next start can run: the kept reply is delivered to it
    clock += RETRY_MS + 1
    _resetBackoff()
    timers.shift()!()
    await settle()
    expect(heldCount('st-conv-12')).toBe(0)
    expect(landed).toHaveLength(1)
  })
})
