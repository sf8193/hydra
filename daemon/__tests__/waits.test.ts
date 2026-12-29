import { afterEach, beforeEach, describe, expect, jest, setSystemTime, spyOn, test } from 'bun:test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { isSessionComplete } from '../../app/auto-handoff.js'
import { executeTool } from '../../app/bridge-dispatch.js'
import { takesWaitsCommand } from '../../app/commands/thread.js'
import { onThreadDeleted } from '../../app/destroy.js'
import * as spawnMod from '../../app/lifecycle/spawn.js'
import { tryResume } from '../../app/lifecycle/revive.js'
import { buildInitialPrompt } from '../../app/lifecycle/spawn-stages.js'
import { dedupForRecovery } from '../../app/recovery-dedup.js'
import { splitIdle } from '../../app/recover-idle.js'
import { bindDashboard, __test as dashboardTest } from '../../app/dashboard.js'
import { killSession } from '../../app/session-lifecycle.js'
import { keptNotice } from '../../app/thread-kept.js'
import { _resetRecoveryDeps, _setRecoveryDeps, reviveDeps } from '../../app/recovery.js'
import { codexStaticTools } from '../../engines/bridge-tools.js'
import { ClaudeEngine } from '../../engines/claude-engine.js'
import { CodexEngine } from '../../engines/codex-engine.js'
import { on } from '../../infra/event-bus.js'
import { codexAdapter } from './codex-adapter.js'
import { _resetBackoff, activeBackoff, recordFailure } from '../../infra/recovery-backoff.js'
import { effectiveTurnOf, progressOf, turnOf } from '../../app/turn.js'
import { _resetPausesForTesting, operatorCancelsWait, operatorWaits, startWaitsClock, wakeDueThreads } from '../../app/waits.js'
import { handleCLIRequest } from '../../app/cli-handler.js'
import { _resetReplyGuardForTesting, bindReplyGuard, handleSilenceEvent, noteActivityForSession, notePendingReply } from '../../app/reply-guard.js'
import { isTypedCommand } from '../../app/typed-commands.js'
import { withTurn } from '../../infra/home-status.js'
import { gateway, STATE_DIR } from '../../infra/config.js'
import { clearIdempotency, listIdempotencyEntries, registerIdempotency } from '../../infra/idempotency.js'
import { _resetWaitLogForTesting, WAITS_LOG_DIR } from '../../infra/wait-log.js'
import { deliverToAdapter, setDeliveryGate, transport } from '../../sessions/bridge-transport.js'
import { _resetIdleLimitsForTesting, clearIdleLimit, IDLE_GRACE_MS, initIdleLimits, touchIdleLimit } from '../../sessions/idle-limit.js'
import { isWorkMessage } from '../../sessions/message-tally.js'
import { _setDaemonStartedAtForTesting, paneProbe } from '../../sessions/occupancy.js'
import { registry, threadRegistry, ThreadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { removeSpecialist, setSpecialist, withThreadLock } from '../../sessions/specialists.js'
import { addThreadHolder } from '../../sessions/thread-holders.js'
import { dropWaits, moveWaits, storeWaits, threadWaits } from '../../sessions/waits.js'
import { registerProtocol } from '../../sessions/protocol-registry.js'
import { getToolsForSession, isToolAllowed } from '../../sessions/tool-surface.js'
import { ENGINES } from '../../shared/engines/index.js'
import { NO_WAITS, readWaitCall, sanitizeStoredWaits, waitSetText, waitStuckForOperator, waitsText, WAIT_SOURCE, WAIT_TOOL, WAITS_PAUSE_MS, wakeText, type Wait } from '../../shared/waits.js'
import { Glob } from 'bun'

const NOW = Date.UTC(2026, 11, 25, 19, 0, 0)
const MIN = 60_000
/** A thread id of the platform's shape (digits), one per session name. */
const tid = (id: string): string => `77${[...id].map(c => c.charCodeAt(0)).join('')}`
const LOG = join(STATE_DIR, WAITS_LOG_DIR)

type Fake = { live: 'idle' | 'working'; got: { content: string; meta?: Record<string, string> }[]; result: object; onDeliver?: () => void }
const realThreadExists = reviveDeps.threadExists
const fakes = new Map<string, Fake>()
const posts: { chat: string; text: string }[] = []
const real = { send: gateway.send, delete: gateway.delete, stuck: paneProbe.stuckState }

function session(id: string, over: Partial<SessionInfo> = {}): SessionInfo {
  const fake: Fake = { live: 'idle', got: [], result: { status: 'accepted', via: 'bridge-socket' } }
  fakes.set(id, fake)
  const threadId = over.threadId ?? tid(id)
  const info = {
    sessionId: id, tmuxName: id, threadId, topic: 'work', engine: 'claude', sessionType: 'thread_owner', createdAt: NOW - 3_600_000, lastActive: NOW, listening: false,
    adapter: {
      provider: 'claude', isConnected: () => true, liveness: (i: SessionInfo) => i.deadAt ? 'dead' : 'alive', stop: async () => {}, usage: () => null,
      turn: () => ({ live: fake.live }),
      deliver: async (_: unknown, msg: Fake['got'][number]) => { fake.onDeliver?.(); fake.got.push(msg); return fake.result },
    } as never,
    ...over,
  } as SessionInfo
  registry.set(id, info)
  if (info.sessionType === 'thread_owner') {
    registry.setThread(threadId, id)
    if (!threadRegistry.get(threadId)) threadRegistry.set(threadId, { threadId, topic: 'work', createdAt: NOW, lastActive: NOW, respawnCount: 0, totalMessages: 0, sessionHistory: [{ sessionId: id, tmuxName: id, startedAt: NOW, originType: 'spawn', messageCount: 0, engine: 'claude' }] } as never)
  }
  return info
}
/** Takes the thread's lock, as a revive in progress does, until released: a delivery waits behind it. */
function holdThread(threadId: string): { release: () => void } {
  let release!: () => void
  void withThreadLock(threadId, () => new Promise<void>(r => { release = r }))
  return { release: () => release() }
}
const waits = (id: string): readonly Wait[] => threadRegistry.get(tid(id))?.waits ?? []
const ask = async (id: string, args: object): Promise<string> => {
  const r = await executeTool(WAIT_TOOL, args as never, id)
  return (r.isError ? 'ERROR ' : '') + r.content.map((c: { text?: string }) => c.text).join('')
}
const got = (id: string) => fakes.get(id)!.got
const at = async (ms: number) => { setSystemTime(ms); await wakeDueThreads() }
const logged = () => existsSync(LOG) ? [...new Glob('*.jsonl').scanSync(LOG)].flatMap(f => readFileSync(join(LOG, f), 'utf8').trim().split('\n').map(l => JSON.parse(l))) : []

const clean = () => {
  for (const id of [...registry.sessions.keys()]) { clearIdleLimit(id); registry.delete(id) }
  for (const id of [...registry.threadToSession.keys()]) registry.deleteThread(id)
  for (const id of [...threadRegistry.threads.keys()]) threadRegistry.threads.delete(id)
  for (const e of listIdempotencyEntries()) if (e.key.startsWith('wait:')) clearIdempotency(e.key)
  rmSync(LOG, { recursive: true, force: true })
  fakes.clear(); posts.length = 0
}
beforeEach(() => {
  setSystemTime(NOW); clean(); _resetWaitLogForTesting(); _resetPausesForTesting(); setDeliveryGate(() => undefined)
  ;(gateway as any).send = async (chat: string, text: string) => { posts.push({ chat, text }); return { id: `m${posts.length}` } }
  ;(gateway as any).delete = async () => {}
})
afterEach(() => { clean(); setSystemTime(); jest.useRealTimers(); setDeliveryGate(undefined); Object.assign(gateway, { send: real.send, delete: real.delete }); paneProbe.stuckState = real.stuck; _resetIdleLimitsForTesting() })

describe('the tool', () => {
  test('sets, lists and cancels a wait on the caller\'s own thread', async () => {
    session('a')
    expect(await ask('a', {})).toBe(NO_WAITS)
    const said = await ask('a', { in_minutes: 20, why: 'the build', note: 'read the log' })
    const [w] = waits('a')
    expect(w).toEqual({ id: w!.id, at: NOW + 20 * MIN, why: 'the build', note: 'read the log', setAt: NOW, setBy: 'a' })
    expect(said).toContain(`Wait ${w!.id} set`); expect(said).toContain('in 20m')
    expect(await ask('a', {})).toContain('the build')
    expect(await ask('a', { cancel: w!.id.toUpperCase() })).toBe(`Wait ${w!.id} cancelled.`)
    expect(waits('a')).toEqual([])
  })

  test('at takes a time with its zone', async () => {
    session('a')
    await ask('a', { at: '2026-12-25T13:00:00-08:00', why: 'x' })
    expect(waits('a')[0]!.at).toBe(Date.UTC(2026, 11, 25, 21))
  })

  test.each([
    [{ in_minutes: 0.5, why: 'x' }, 'a wait is at least 1 minute ahead'],
    [{ at: '2026-12-25T18:00:00Z', why: 'x' }, 'a wait is at least 1 minute ahead'],
    [{ in_minutes: 60 * 24 * 60 + 1, why: 'x' }, 'a wait is at most 60 days ahead'],
    [{ at: '2026-12-25T21:00:00', why: 'x' }, 'is not a date and time with its zone'],
    [{ in_minutes: 5, at: '2026-12-25T21:00:00Z', why: 'x' }, 'not both'],
    [{ in_minutes: 5 }, 'why is required'],
    [{ in_minutes: 5, why: 'x'.repeat(201) }, 'why is 201 characters'],
    [{ in_minutes: 5, why: 'x', note: 'x'.repeat(1001) }, 'note is 1001 characters'],
    [{ why: 'x' }, 'say when'],
    [{ in_minutes: 1e308, why: 'x' }, 'a wait is at most 60 days ahead'],   // Infinity once in milliseconds
    [{ cancel: 'w-none' }, 'has no wait w-none'],
  ])('refuses %j, changing nothing', async (args, why) => {
    session('a')
    const said = await ask('a', args)
    expect(said).toContain('nothing was changed'); expect(said).toContain(why)
    expect(waits('a')).toEqual([])
  })

  test('the limits themselves are allowed: 1 minute, 60 days, 20 waits; the 21st is refused', async () => {
    session('a')
    await ask('a', { in_minutes: 1, why: 'x' }); await ask('a', { in_minutes: 60 * 24 * 60, why: 'x' })
    for (let i = 0; i < 18; i++) await ask('a', { in_minutes: 5, why: `n${i}` })
    expect(waits('a')).toHaveLength(20)
    expect(await ask('a', { in_minutes: 5, why: 'x' })).toContain('already has 20 waits (at most 20)')
    expect(waits('a')).toHaveLength(20)
  })

  test('a thread owner, a restricted, a write-confined and a read-only session have it; a guest and main do not', () => {
    session('a'); session('ro', { disallowedTools: ['Edit', 'Write'] })
    session('r', { policy: { restricted: true, specialist: 's' } as never }); session('c', { policy: { restricted: false, canOnlyWriteTo: { workdir: '/w' }, specialist: 's' } as never })
    session('g', { sessionType: 'thread_guest', threadId: tid('a') })
    expect(['a', 'ro', 'r', 'c', 'g', 'main'].map(id => isToolAllowed(id, WAIT_TOOL))).toEqual([true, true, true, true, false, false])
  })

  test('a protocol\'s private helper, which keeps its engine\'s timers, is neither offered it nor allowed it', () => {
    session('helper'); session('a')
    let helper = 'helper'
    registerProtocol('waits-test', { isParticipant: () => false, isThreadOccupied: () => false, childRequiresPrivate: (id: string) => id === helper } as never)
    const has = (id: string) => [getToolsForSession(id).some(t => t.name === WAIT_TOOL), isToolAllowed(id, WAIT_TOOL)]
    try { expect([has('helper'), has('a')]).toEqual([[false, false], [true, true]]) } finally { helper = '' }
  })

  test('every engine\'s sessions are offered it', () => {
    for (const engine of ENGINES) { session(`e-${engine}`, { engine } as never); expect(getToolsForSession(`e-${engine}`).map(t => t.name), engine).toContain(WAIT_TOOL) }
    expect(codexStaticTools().map(t => t.name)).toContain(WAIT_TOOL)   // Codex's sidecar lists its tools without asking the daemon
  })

  test('a restricted session\'s call goes through', async () => {
    session('r', { policy: { restricted: true, specialist: 's' } as never })
    expect(await ask('r', { in_minutes: 5, why: 'x' })).toContain('set: hydra wakes you')
  })
})

describe('waking', () => {
  test('a due wait is delivered once, to the thread\'s session, as hydra\'s notice from a wait and never the operator\'s; then it is gone and logged', async () => {
    session('a')
    await ask('a', { in_minutes: 5, why: 'the build', note: 'read the log' })
    const id = waits('a')[0]!.id
    await at(NOW + 5 * MIN - 1); expect(got('a')).toEqual([])
    await at(NOW + 5 * MIN); await wakeDueThreads()
    expect(got('a')).toHaveLength(1)
    const m = got('a')[0]!
    expect(m.content).toContain('the build'); expect(m.content).toContain('read the log'); expect(m.content).toContain('not the operator\'s words')
    expect(m.meta!.source).toBe(WAIT_SOURCE)
    expect(m.meta!.operator).toBeUndefined(); expect(m.meta!.operator_quote).toBeUndefined()
    expect(waits('a')).toEqual([])
    expect(logged()).toEqual([{ id, thread_id: tid('a'), session: 'a', session_id: 'a', set_by: 'a', why: 'the build', set_at: '2026-12-25T19:00:00.000Z', due_at: '2026-12-25T19:05:00.000Z', delivered_at: '2026-12-25T19:05:00.000Z' }])
  })

  test('mid-turn it is held until the session is idle', async () => {
    session('a'); await ask('a', { in_minutes: 5, why: 'x' })
    fakes.get('a')!.live = 'working'
    await at(NOW + 6 * MIN); expect(got('a')).toEqual([]); expect(waits('a')).toHaveLength(1); expect(posts).toEqual([])
    fakes.get('a')!.live = 'idle'
    await at(NOW + 7 * MIN); expect(got('a')).toHaveLength(1)
  })

  test('several due together are one message; one not yet due stays, with nothing of earlier failed starts held against it', async () => {
    session('a')
    for (const [m, why] of [[5, 'one'], [6, 'two'], [60, 'later']] as const) await ask('a', { in_minutes: m, why })
    setSystemTime(NOW + 10 * MIN); recordFailure(`wait:${tid('a')}`, 'x')
    await at(NOW + 10 * MIN)
    expect(got('a')).toHaveLength(1)
    expect(got('a')[0]!.content).toContain('2 waits of this thread are due'); expect(got('a')[0]!.content).not.toContain('later')
    expect(waits('a').map(w => w.why)).toEqual(['later']); expect(activeBackoff(`wait:${tid('a')}`)).toBeUndefined()
    expect(logged().map(l => l.why)).toEqual(['one', 'two'])
  })

  test('more notes than one message holds go in several, none lost', async () => {
    session('a')
    for (let i = 0; i < 20; i++) await ask('a', { in_minutes: 5, why: `n${i}.`, note: '😀'.repeat(1000) })
    setSystemTime(NOW + 6 * MIN)
    for (let i = 0; i < 20; i++) await wakeDueThreads()
    expect(waits('a')).toEqual([])
    for (let i = 0; i < 20; i++) expect(got('a').filter(m => m.content.includes(`n${i}.`))).toHaveLength(1)
  })

  test('the Mac slept past the time: delivered once on wake, saying how late', async () => {
    session('a'); await ask('a', { in_minutes: 5, why: 'x' })
    await at(NOW + 5 * MIN + 3 * 60 * MIN); await wakeDueThreads()
    expect(got('a')).toHaveLength(1); expect(got('a')[0]!.content).toContain('3h late')
  })

  test('a session that cannot take it: the wait is kept and tried again, and the thread is told once', async () => {
    session('a'); await ask('a', { in_minutes: 5, why: 'the build' })
    paneProbe.stuckState = () => ({ kind: 'plan_mode' }) as never
    for (const m of [5, 6, 7]) await at(NOW + m * MIN)
    expect(got('a')).toEqual([]); expect(waits('a')).toHaveLength(1)
    expect(posts.map(p => p.chat)).toEqual([tid('a')]); expect(posts[0]!.text).toContain('Can\'t wake a'); expect(posts[0]!.text).toContain('the build'); expect(posts[0]!.text).toContain('it is waiting on plan approval. Hydra keeps trying. To stop it, type `cancel wait w-')
    paneProbe.stuckState = () => undefined as never
    await at(NOW + 8 * MIN)
    expect(got('a')).toHaveLength(1); expect(waits('a')).toEqual([])
  })

  test.each([
    ['its host cannot be reached', (a: SessionInfo) => { (a.adapter as any).isConnected = () => false; (a.adapter as any).liveness = () => 'unreachable' }, 'its host is not answering'],
    ['it runs but lost its bridge', (a: SessionInfo) => { (a.adapter as any).isConnected = () => false; a.createdAt = 0; _setDaemonStartedAtForTesting(0) }, 'it runs but is not connected to hydra (type `resume` here to reconnect it)'],
    ['the delivery is refused', () => { fakes.get('a')!.result = { status: 'rejected', retryable: false, reason: 'its folder is gone' } }, 'its folder is gone'],
  ])('the notice is for the operator, not a script that retries: %s', async (_name, stop, why) => {
    const a = session('a'); await ask('a', { in_minutes: 5, why: 'the build' }); const id = waits('a')[0]!.id
    stop(a)
    try { await at(NOW + 5 * MIN) } finally { _setDaemonStartedAtForTesting(undefined); _resetBackoff() }
    expect(posts.map(p => p.text)).toEqual([expect.stringMatching(/^⚠️ \*\*Can't wake a\*\* for its .* wait \(the build\): /)])
    expect(posts[0]!.text).toEndWith(`(the build): ${why}. Hydra keeps trying. To stop it, type \`cancel wait ${id}\`.`)
    expect(waits('a')).toHaveLength(1)
  })

  test.each([
    ['the engine cannot say', { status: 'unknown', reason: 'the write timed out' }, 'the write timed out'],
    ['part of the send went through', { status: 'rejected', retryable: false, mayHaveLanded: true, reason: 'pasted but Enter failed' }, 'pasted but Enter failed'],
  ])('a delivery that may have landed is not repeated: the thread is told once and the wait is gone (%s)', async (_name, result, why) => {
    session('a'); await ask('a', { in_minutes: 5, why: 'the build' }); await ask('a', { in_minutes: 50, why: 'later' })
    fakes.get('a')!.result = result
    for (const m of [5, 6, 7]) await at(NOW + m * MIN)
    expect(got('a')).toHaveLength(1); expect(waits('a').map(w => w.why)).toEqual(['later'])
    expect(posts).toHaveLength(1); expect(posts[0]!.text).toStartWith('⚠️ **a may have missed its '); expect(posts[0]!.text).toEndWith(`(the build): ${why}. Hydra won't send it again, because it may have arrived.`)
    expect(logged()).toEqual([])
  })

  test('one cancelled while a message that may have landed was on its way: the other is not sent again', async () => {
    session('a'); await ask('a', { in_minutes: 5, why: 'one' }); await ask('a', { in_minutes: 5, why: 'two' })
    fakes.get('a')!.result = { status: 'unknown', reason: 'the write timed out' }
    fakes.get('a')!.onDeliver = () => { operatorCancelsWait(tid('a'), waits('a').find(w => w.why === 'one')?.id ?? '') }
    for (const m of [5, 6]) await at(NOW + m * MIN)
    expect(got('a')).toHaveLength(1); expect(waits('a')).toEqual([])
    expect(posts).toHaveLength(1); expect(posts[0]!.text).toContain('(two): the write timed out'); expect(posts[0]!.text).not.toContain('one')
  })

  test.each([
    ['is closed', { destroyed: true, write: () => true }],
    ['refuses the write', { destroyed: false, write: () => { throw new Error('EPIPE') } }],
  ])('a connection that %s takes no copy into its queue: the wait is kept, and one message arrives once it is back', async (_name, broken) => {
    const a = session('a'); await ask('a', { in_minutes: 5, why: 'the build' })
    const claude = new ClaudeEngine(transport); (a.adapter as any).deliver = claude.deliver.bind(claude)
    const wrote: string[] = []
    const connect = (socket: object) => transport.set('a', { sessionId: 'a', socket, buf: '', sourceHost: 'local' } as never)
    try {
      connect(broken); await at(NOW + 5 * MIN)
      expect(transport.messageQueues.get('a') ?? []).toEqual([]); expect(waits('a')).toHaveLength(1)
      connect({ destroyed: false, write: (l: string) => { wrote.push(l); return true } }); transport.flushQueue('a')
      await at(NOW + 6 * MIN); transport.flushQueue('a')
      expect(wrote.filter(l => l.includes('the build'))).toHaveLength(1); expect(waits('a')).toEqual([])
      expect(wrote.join('')).not.toContain('neverQueue')   // hydra's own word to the engine, not the session's
    } finally { transport.messageQueues.delete('a'); transport.delete('a') }
  })

  test('a Codex session reconnecting counts as connected but takes no wake into its queue: the wait is kept', async () => {
    const a = session('a', { engine: 'codex' }); await ask('a', { in_minutes: 5, why: 'the build' })
    const codex = codexAdapter(new CodexEngine()); (a.adapter as any).deliver = codex.deliver.bind(codex)
    await at(NOW + 5 * MIN)
    expect(waits('a')).toHaveLength(1); expect(posts[0]!.text).toContain('Codex is reconnecting. Hydra keeps trying.')
  })

  test('the moment a wait ends is said once: a delivery\'s is when it landed, and a move is no end', async () => {
    session('a'); session('b'); const said: object[] = []
    const off = on('waits:ended', e => { said.push({ thread: e.threadId, why: e.ended.map(w => w.why), at: e.at - NOW, woke: e.woke }) }, 'waits.test')
    try {
      for (const why of ['one', 'two', 'three', 'four']) await ask('a', { in_minutes: why === 'one' ? 5 : 50, why })
      const id = (why: string) => waits('a').find(w => w.why === why)!.id
      const held = holdThread(tid('a')); setSystemTime(NOW + 5 * MIN)
      const waking = wakeDueThreads(); await Bun.sleep(1)
      fakes.get('a')!.onDeliver = () => { setSystemTime(NOW + 7 * MIN) }   // the engine takes its time to answer
      setSystemTime(NOW + 6 * MIN); held.release(); await waking
      await ask('a', { cancel: id('two') }); operatorCancelsWait(tid('a'), id('three'))
      moveWaits(tid('a'), tid('b')); dropWaits(tid('b'), 'test')
    } finally { off() }
    const end = (thread: string, why: string, m: number, woke: boolean) => ({ thread: tid(thread), why: [why], at: m * MIN, woke })
    expect(said).toEqual([end('a', 'one', 6, true), end('a', 'two', 7, false), end('a', 'three', 7, false), end('b', 'four', 7, false)])
  })

  test('a thread deleted while hydra was down ends its waits; one the platform still has keeps them', async () => {
    session('a').deadAt = NOW; (registry.get('a')!.adapter as any).isConnected = () => false
    storeWaits(tid('a'), [{ id: 'w-1', at: NOW, why: 'x', setAt: NOW, setBy: 'a' }])
    _setDaemonStartedAtForTesting(0); reviveDeps.threadExists = async () => false
    const exists = gateway.threadExists
    try {
      ;(gateway as any).threadExists = async () => true
      await at(NOW + MIN); expect(waits('a')).toHaveLength(1); expect(posts).toHaveLength(1)
      ;(gateway as any).threadExists = async () => false
      await at(NOW + 2 * MIN); expect(waits('a')).toEqual([]); expect(posts).toHaveLength(1)
    } finally { (gateway as any).threadExists = exists; reviveDeps.threadExists = realThreadExists; _setDaemonStartedAtForTesting(undefined); _resetBackoff() }
  })

  test('a crash between the delivery and the record\'s change: after the restart it is not delivered again, and a wait due since then is', async () => {
    session('a')
    await ask('a', { in_minutes: 5, why: 'first' }); await ask('a', { in_minutes: 5, why: 'second' })
    const before = [...waits('a')]
    await at(NOW + 5 * MIN); expect(got('a')).toHaveLength(1)
    threadRegistry.get(tid('a'))!.waits = [...before, { id: 'w-new', at: NOW + 30 * MIN, why: 'three', setAt: NOW, setBy: 'a' }]
    await at(NOW + 31 * MIN)   // past the 15 minutes a delivery key lives by default
    expect(got('a')).toHaveLength(2)
    expect(got('a')[1]!.content).toContain('three'); expect(got('a')[1]!.content).not.toContain('first'); expect(got('a')[1]!.content).not.toContain('second')
    expect(waits('a')).toEqual([])
  })

  test('a handoff while a wait is due: it lands on the successor, once', async () => {
    const old = session('a'); await ask('a', { in_minutes: 5, why: 'the build' })
    await killSession(old, 'handed off', { ended: 'handed off', skipWorktreeDestroy: true, keepWatches: true })
    expect(waits('a')).toHaveLength(1)
    session('b', { threadId: tid('a') })
    await at(NOW + 6 * MIN)
    expect(got('b')).toHaveLength(1); expect(got('b')[0]!.content).toContain('by a'); expect(got('a')).toEqual([])
    expect(logged()[0]).toMatchObject({ session: 'b', set_by: 'a' })
  })

  test('a dead session is brought back for its due wait, in its thread, and the wait lands on the new one', async () => {
    const old = session('a'); await ask('a', { in_minutes: 5, why: 'the build' })
    ;(old.adapter as any).isConnected = () => false; old.deadAt = NOW
    _setDaemonStartedAtForTesting(0); reviveDeps.threadExists = async () => true
    const revived: string[] = []
    const revive = async (threadId: string) => { revived.push(threadId); session('b', { threadId }); return { name: 'b', sessionId: 'b', threadId, url: '' } }
    _setRecoveryDeps({ tryResume: async () => null, tryRespawn: revive as never, doSpawnSession: (async () => { throw new Error('a fresh thread') }) as never })
    try {
      // Cancelled while the platform is being asked: nobody is started for it.
      reviveDeps.threadExists = async () => { operatorCancelsWait(tid('a'), waits('a')[0]!.id); return true }
      await at(NOW + 5 * MIN); expect(revived).toEqual([]); expect(posts).toEqual([])
      reviveDeps.threadExists = async () => true
      setSystemTime(NOW); storeWaits(tid('a'), [{ id: 'w-2', at: NOW + 5 * MIN, why: 'the build', setAt: NOW, setBy: 'a' }])
      await at(NOW + 5 * MIN)
    } finally { _resetRecoveryDeps(); _resetBackoff(); _setDaemonStartedAtForTesting(undefined); reviveDeps.threadExists = realThreadExists }
    expect(revived).toEqual([tid('a')]); expect(waits('a')).toEqual([])
    expect(logged()).toMatchObject([{ session: 'b', set_by: 'a' }])
  })

  test('a session still starting is not a landing, and no trouble to tell: the wait lands once it is connected, and is kept if it never is', async () => {
    const a = session('a', { createdAt: NOW + 5 * MIN - 1000 }); await ask('a', { in_minutes: 5, why: 'the build' })
    ;(a.adapter as any).isConnected = () => false
    await at(NOW + 5 * MIN)
    expect([got('a').length, waits('a').length, posts.length]).toEqual([0, 1, 0])
    ;(a.adapter as any).isConnected = () => true
    await at(NOW + 5 * MIN + 20_000)
    expect([got('a').length, waits('a').length, posts.length]).toEqual([1, 0, 0])
  })

  test('connected but not yet at its first idle is no landing either: its queue is lost if it ends there', async () => {
    session('a'); await ask('a', { in_minutes: 5, why: 'the build' })
    const settling = spyOn(transport, 'isSettling').mockImplementation(() => true)
    try { await at(NOW + 5 * MIN) } finally { settling.mockRestore() }
    expect([got('a').length, waits('a').length, posts.length]).toEqual([0, 1, 0])
    await at(NOW + 6 * MIN); expect(got('a')).toHaveLength(1)
  })

  test('sessions started for a wait that end before they connect: told once, and started ever less often', async () => {
    const old = session('a'); old.deadAt = NOW; (old.adapter as any).isConnected = () => false
    storeWaits(tid('a'), [{ id: 'w-1', at: NOW, why: 'x', setAt: NOW, setBy: 'a' }])
    _setDaemonStartedAtForTesting(0); reviveDeps.threadExists = async () => true
    let starts = 0
    const revive = async (threadId: string) => { setSystemTime(Date.now() + 50_000); const s = session(`b${++starts}`, { threadId, createdAt: Date.now() }); (s.adapter as any).isConnected = () => false; return { name: s.tmuxName, sessionId: s.sessionId, threadId, url: '' } }
    _setRecoveryDeps({ tryResume: async () => null, tryRespawn: revive as never, doSpawnSession: (async () => { throw new Error('a fresh thread') }) as never })
    try {
      for (let i = 0; i < 30; i++) { await at(Date.now() + 20_000); const s = registry.get(registry.getByThread(tid('a'))!)!; s.deadAt = Date.now() }
    } finally { _resetRecoveryDeps(); _resetBackoff(); _setDaemonStartedAtForTesting(undefined); reviveDeps.threadExists = realThreadExists }
    expect(starts).toBeGreaterThan(1); expect(starts).toBeLessThan(7)
    expect(posts.map(p => p.text)).toEqual([expect.stringContaining('ended before it connected')]); expect(waits('a')).toHaveLength(1)
  })

  test.each([
    ['at a dialog', () => { paneProbe.stuckState = () => ({ kind: 'plan_mode' }) as never }],
    ['mid-turn', () => { fakes.get('a')!.live = 'working' }],
  ])('a session seen connected (%s) and dead a step later did connect: the next one is started at once', async (_name, hold) => {
    const a = session('a', { createdAt: NOW + 5 * MIN - 1000 }); await ask('a', { in_minutes: 5, why: 'x' })
    ;(a.adapter as any).isConnected = () => false
    await at(NOW + 5 * MIN)
    ;(a.adapter as any).isConnected = () => true; hold()
    await at(NOW + 5 * MIN + 20_000)
    paneProbe.stuckState = () => undefined as never; (a.adapter as any).isConnected = () => false; a.deadAt = Date.now()
    _setDaemonStartedAtForTesting(0); reviveDeps.threadExists = async () => true
    _setRecoveryDeps({ tryResume: async () => null, tryRespawn: (async (threadId: string) => { session('b', { threadId }); return { name: 'b', sessionId: 'b', threadId, url: '' } }) as never, doSpawnSession: (async () => { throw new Error('a fresh thread') }) as never })
    try { await at(NOW + 5 * MIN + 40_000) } finally { _resetRecoveryDeps(); _resetBackoff(); _setDaemonStartedAtForTesting(undefined); reviveDeps.threadExists = realThreadExists }
    expect(fakes.get('b')?.got).toHaveLength(1); expect(waits('a')).toEqual([])
  })

  test('one cancelled while its delivery is on its way: the message does not land, and the rest goes at the next step', async () => {
    session('a'); await ask('a', { in_minutes: 5, why: 'one' }); await ask('a', { in_minutes: 5, why: 'two' })
    const held = holdThread(tid('a'))
    setSystemTime(NOW + 5 * MIN)
    const waking = wakeDueThreads(); await Bun.sleep(1)
    operatorCancelsWait(tid('a'), waits('a')[0]!.id); held.release(); await waking
    expect(got('a')).toEqual([]); expect(posts).toEqual([])
    await wakeDueThreads()
    expect(got('a')).toHaveLength(1); expect(got('a')[0]!.content).toContain('- two'); expect(got('a')[0]!.content).not.toContain('- one')
  })

  test('a specialist\'s thread: a wait cancelled while the platform is asked fills nobody; one that stands does', async () => {
    const old = session('a'); old.deadAt = NOW; (old.adapter as any).isConnected = () => false
    setSpecialist('sp-wait', { threadId: tid('a'), channel: 'chan', kickoff: 'k' })
    const filled: string[] = []
    const start = async (threadId: string) => { filled.push(threadId); session('b', { threadId }); return { name: 'b', sessionId: 'b', threadId, url: '' } }
    _setDaemonStartedAtForTesting(0)
    _setRecoveryDeps({ tryResume: async () => null, tryRespawn: start as never, doSpawnSession: (async () => { throw new Error('a fresh thread') }) as never })
    const due = () => storeWaits(tid('a'), [{ id: 'w-1', at: NOW, why: 'x', setAt: NOW, setBy: 'a' }])
    try {
      due(); reviveDeps.threadExists = async () => { operatorCancelsWait(tid('a'), 'w-1'); return true }
      await at(NOW + MIN); expect(filled).toEqual([]); expect(posts).toEqual([])
      due(); reviveDeps.threadExists = async () => true
      await at(NOW + MIN); expect(filled).toEqual([tid('a')]); expect(got('b')).toHaveLength(1)
    } finally { removeSpecialist('sp-wait'); _resetRecoveryDeps(); _resetBackoff(); _setDaemonStartedAtForTesting(undefined); reviveDeps.threadExists = realThreadExists }
  })

  test.each([['connected', true], ['still starting', false]])('a specialist whose thread was deleted: its due wait follows it to the new thread, whose session is %s', async (_name, connected) => {
    const old = session('a'); old.deadAt = NOW; (old.adapter as any).isConnected = () => false
    setSpecialist('sp-gone', { threadId: tid('a'), channel: 'chan', kickoff: 'k' })
    storeWaits(tid('a'), [{ id: 'w-1', at: NOW, why: 'x', setAt: NOW, setBy: 'a', toldAt: NOW }])
    _setDaemonStartedAtForTesting(0); reviveDeps.threadExists = async () => false
    _setRecoveryDeps({ tryResume: async () => null, tryRespawn: async () => null, doSpawnSession: (async () => {
      const b = session('b', { createdAt: Date.now() }); (b.adapter as any).isConnected = () => connected
      fakes.get('b')!.onDeliver = () => void wakeDueThreads()   // a step of the clock meanwhile finds the wait on the new thread
      return { name: 'b', sessionId: 'b', threadId: tid('b'), url: '' }
    }) as never })
    try {
      await at(NOW + MIN); await Bun.sleep(1)
      expect([got('b').length, waits('b').length, waits('a').length, posts.length]).toEqual(connected ? [1, 0, 0, 0] : [0, 1, 0, 0])
      ;(registry.get('b')!.adapter as any).isConnected = () => true
      await at(NOW + MIN + 20_000)
    } finally { removeSpecialist('sp-gone'); _resetRecoveryDeps(); _resetBackoff(); _setDaemonStartedAtForTesting(undefined); reviveDeps.threadExists = realThreadExists }
    expect(got('b')).toHaveLength(1); expect(waits('b')).toEqual([]); expect(posts).toEqual([])
    expect(logged()).toMatchObject([{ id: 'w-1', thread_id: tid('b'), session: 'b' }])
  })

  test('a step that finds a delivery still on its way does not start a second', async () => {
    session('a'); await ask('a', { in_minutes: 5, why: 'x' })
    const held = holdThread(tid('a'))
    setSystemTime(NOW + 5 * MIN)
    const first = wakeDueThreads(); await Bun.sleep(1)
    await wakeDueThreads()   // returns at once: the first has the thread
    expect(got('a')).toEqual([]); held.release(); await first
    expect(got('a')).toHaveLength(1); expect(posts).toEqual([])
  })

  test('the clock looks at once and every 20 seconds', async () => {
    session('a'); await ask('a', { in_minutes: 5, why: 'x' })
    const steps: { fn: () => void; ms: number }[] = []
    const spy = spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms: number) => { steps.push({ fn, ms }); return 0 }) as never)
    try { startWaitsClock() } finally { spy.mockRestore() }
    expect(steps.map(s => s.ms)).toEqual([20_000])
    // A thread that waits for nothing any more (killed, deleted, cancelled) starts anew: its sessions' failed starts are not held against the next wait.
    session('ks'); await ask('ks', { in_minutes: 5, why: 'x' }); recordFailure(`wait:${tid('ks')}`, 'x'); expect(activeBackoff(`wait:${tid('ks')}`)).toBeDefined()
    await killSession(registry.get('ks')!, 'killed', { ended: 'killed' }); expect(activeBackoff(`wait:${tid('ks')}`)).toBeUndefined()
    setSystemTime(NOW + 5 * MIN); steps[0]!.fn(); await Bun.sleep(5)
    expect(got('a')).toHaveLength(1)
  })

  test('a wait set while its session is being killed goes with it', async () => {
    const k = session('going'); const kill = killSession(k, 'killed', { ended: 'killed' })
    expect(await ask('going', { in_minutes: 5, why: 'x' })).toContain('set'); expect(waits('going')).toHaveLength(1)
    await kill
    expect(waits('going')).toEqual([])
  })

  test('killed just before the delivery: nothing is delivered and nobody is revived', async () => {
    const k = session('k'); await ask('k', { in_minutes: 5, why: 'x' })
    setSystemTime(NOW + 5 * MIN)
    const kill = killSession(k, 'killed', { ended: 'killed' })   // its waits go before its first await
    await wakeDueThreads(); await kill; await wakeDueThreads()
    expect(got('k')).toEqual([]); expect(registry.getByThread(tid('k'))).toBeUndefined(); expect(waits('k')).toEqual([])
  })
})

describe('the wait\'s life', () => {
  test('survives a restart: threads.json is read back, a malformed one dropped and the rest kept', async () => {
    session('a'); await ask('a', { in_minutes: 5, why: 'x' })
    const fresh = new ThreadRegistry()
    const file = (fresh as unknown as { threadsFile: string }).threadsFile
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { threadId: string; waits?: unknown[] }[]
    const mine = stored.find(t => t.threadId === tid('a'))!
    expect(mine.waits).toEqual([...waits('a')])
    mine.waits!.push({ id: 'w-bad' })
    writeFileSync(file, JSON.stringify(stored))
    fresh.boot(registry)
    expect(fresh.get(tid('a'))!.waits).toEqual([...waits('a')])
  })

  test('a crash and a resumable idle end keep it; a deliberate kill and a deleted thread end it; a guest\'s kill does not', async () => {
    for (const id of ['kept', 'killed', 'gone', 'host']) { session(id); await ask(id, { in_minutes: 5, why: 'x' }) }
    await killSession(registry.get('kept')!, 'idle', { keepRecord: true })
    await killSession(registry.get('killed')!, 'killed', { ended: 'killed' })
    await killSession(session('g', { sessionType: 'thread_guest', threadId: tid('host') }), 'done')
    onThreadDeleted(tid('gone')); await Bun.sleep(5)
    expect(['kept', 'killed', 'gone', 'host'].map(id => waits(id).length)).toEqual([1, 0, 0, 1])
  })

  test('boot recovery revives a thread with a wait, however idle, and a duplicate folded into another thread leaves its waits there', async () => {
    const a = session('a', { lastActive: NOW - 90 * 3_600_000 }); const b = session('b', { lastActive: NOW - 90 * 3_600_000 })
    await ask('a', { in_minutes: 5, why: 'x' })
    const off = addThreadHolder(threadWaits)
    expect(splitIdle([a, b], NOW, () => false, () => undefined).revive.map(i => i.sessionId)).toEqual(['a'])
    off()
    expect(readFileSync(join(import.meta.dir, '../../daemon.ts'), 'utf8')).toMatch(/^  addThreadHolder\(threadWaits\)/m)
    a.artifacts = b.artifacts = ['https://github.com/o/r/pull/1']; b.lastActive = NOW
    await dedupForRecovery([a, b])
    expect([waits('a').length, waits('b').length]).toEqual([0, 1])
    // The same work already live elsewhere: they go to that thread.
    registry.delete('a'); const live = session('live', { artifacts: a.artifacts }); (b.adapter as any).liveness = () => 'dead'; b.deadAt = NOW
    await dedupForRecovery([b])
    expect([waits('b').length, waits('live').length]).toEqual([0, 1]); expect(live.deadAt).toBeUndefined()
  })

  test('the daemon starts the clock once boot recovery is over (when is boot-after-gateway.test.ts\'s)', () => {
    expect(readFileSync(join(import.meta.dir, '../../daemon.ts'), 'utf8')).toMatch(/afterGatewayUp\(\{[\s\S]*?\n    startWaits: startWaitsClock,\n[\s\S]*?\}\)/)
  })

  test('an idle limit does not end a session that waits, at the nudge or at the reap; without the wait it does', async () => {
    jest.useFakeTimers({ now: NOW })
    const reaped: string[] = []
    _resetIdleLimitsForTesting(async i => { reaped.push(i.sessionId) })
    const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
    session('w', { ephemeral: true, idleTtlMs: 30 * MIN }); session('late', { ephemeral: true, idleTtlMs: 30 * MIN }); session('n', { ephemeral: true, idleTtlMs: 30 * MIN })
    await ask('w', { in_minutes: 300, why: 'x' })
    for (const id of ['w', 'late', 'n']) touchIdleLimit(id)
    jest.advanceTimersByTime(30 * MIN); await settle()
    await ask('late', { in_minutes: 300, why: 'set after the nudge' })
    jest.advanceTimersByTime(IDLE_GRACE_MS); await settle()
    expect(reaped).toEqual(['n'])
  })

  test('a cancelled wait no longer holds the idle deadline: the session ends a full window later', async () => {
    jest.useFakeTimers({ now: NOW })
    const reaped: string[] = []
    _resetIdleLimitsForTesting(async i => { reaped.push(i.sessionId) })
    initIdleLimits(async i => { reaped.push(i.sessionId) })
    const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
    const a = session('w', { ephemeral: true, idleTtlMs: 30 * MIN })
    await ask('w', { in_minutes: 20 * 24 * 60, why: 'x' }); await ask('w', { in_minutes: 300, why: 'sooner' })
    touchIdleLimit('w')
    jest.advanceTimersByTime(30 * MIN); await settle()
    expect(a.idleDeadline).toBe(NOW + 330 * MIN)   // the look at the window's end found the soonest wait
    await ask('w', { cancel: waits('w')[1]!.id })
    expect(a.idleDeadline).toBe(NOW + 330 * MIN)   // never put off by a change: the next look does that
    await ask('w', { cancel: waits('w')[0]!.id })
    expect(a.idleDeadline).toBe(NOW + 60 * MIN)
    jest.advanceTimersByTime(30 * MIN); await settle(); jest.advanceTimersByTime(IDLE_GRACE_MS); await settle()
    expect(reaped).toEqual(['w'])
  })

  test('a successor is told of the waits at its start, and a guest is not', async () => {
    session('a'); await ask('a', { in_minutes: 5, why: 'the build', note: 'read the log' })
    const start = (sessionType: 'thread_owner' | 'thread_guest') => buildInitialPrompt({
      sessionId: 's2', tmuxName: 'b', threadId: tid('a'), topic: 'work', engine: 'claude', effectiveCwd: process.cwd(), sessionType,
      isHandoff: false, isFork: false, isResurrect: false, isResume: false, opts: undefined,
    } as never).prompt
    expect(start('thread_owner')).toContain('the build'); expect(start('thread_owner')).toContain('read the log')
    expect(start('thread_guest')).not.toContain('the build')
    // One already due comes to it as its own message, so the start does not say it too.
    await ask('a', { in_minutes: 50, why: 'the deploy' }); setSystemTime(NOW + 6 * MIN)
    expect(start('thread_owner')).toContain('the deploy'); expect(start('thread_owner')).not.toContain('the build')
    setSystemTime(NOW + 60 * MIN); expect(start('thread_owner')).not.toContain('Waits already set')
  })

  test('a revive in a new thread is told of the waits still to come, and of nothing when all are due', async () => {
    session('a'); await ask('a', { in_minutes: 5, why: 'the build' }); await ask('a', { in_minutes: 50, why: 'the deploy' })
    const thread = threadRegistry.get(tid('a'))!
    setSystemTime(NOW + 6 * MIN); expect(keptNotice(thread)).toContain('the deploy'); expect(keptNotice(thread)).not.toContain('the build')
    setSystemTime(NOW + 60 * MIN); expect(keptNotice(thread)).toBeUndefined()
  })

  test('after /clear the next message carries the pending waits', async () => {
    const a = session('a', { holdsUntold: true }); await ask('a', { in_minutes: 5, why: 'the build' })
    await deliverToAdapter(a, { type: 'notification', content: 'hi', meta: {} } as never, { connected: true } as never)
    expect(got('a')[0]!.meta!.pending_waits).toContain('the build')
  })

  test('a quiet resume tells nothing at once: its first message carries the waits', async () => {
    const spies = [
      spyOn(spawnMod, 'doSpawnSession').mockImplementation((async () => ({ name: 'a', sessionId: 'a', threadId: tid('a'), url: '' })) as never),
      spyOn(transport, 'has').mockImplementation(() => true), spyOn(transport, 'sendOrQueue').mockImplementation(() => {}),
    ]
    try {
      const a = session('a')
      await tryResume({ topic: 'x', threadId: tid('a'), claudeSessionId: 'c1', quiet: true }); expect(a.holdsUntold).toBeUndefined()
      await ask('a', { in_minutes: 5, why: 'the build' })
      await tryResume({ topic: 'x', threadId: tid('a'), claudeSessionId: 'c1', quiet: true }); expect(a.holdsUntold).toBe(true)
    } finally { for (const s of spies) s.mockRestore() }
  })

  test('the wake itself does not list the wait it delivers as pending', async () => {
    session('a', { holdsUntold: true }); await ask('a', { in_minutes: 5, why: 'the build' }); await ask('a', { in_minutes: 50, why: 'the deploy' })
    await at(NOW + 5 * MIN)
    expect(got('a')[0]!.meta!.pending_waits).toContain('the deploy'); expect(got('a')[0]!.meta!.pending_waits).not.toContain('the build')
  })
})

describe('what a wake is taken for', () => {
  const wake = async (id: string) => { await ask(id, { in_minutes: 5, why: 'x' }); await at(Date.now() + 5 * MIN); await Bun.sleep(1) }

  test('it is no new work, so a complete session stays complete, and it is no one\'s message', async () => {
    const a = session('a', { progress: { inFlight: '', next: '', needsYou: [], at: NOW, phase: ['complete'] } as never, messageCount: 3 })
    expect(isSessionComplete(a)).toBe(true)
    await wake('a')
    expect(got('a')).toHaveLength(1); expect(isWorkMessage(got('a')[0] as never)).toBe(false)
    expect(isSessionComplete(a)).toBe(true); expect(a.messageCount).toBe(3)
    await deliverToAdapter(a, { type: 'notification', content: 'do this', meta: { source: 'cli-deliver' } } as never, { connected: true } as never); await Bun.sleep(1)
    expect(isSessionComplete(a)).toBe(false)   // the control: a real message is
  })
})

test('a session that ends its turn having set a wait is not told on for no answer; one whose wait is older than the message is', async () => {
  const a = session('a'); (a.adapter as any).turn = () => ({ live: 'idle', confirmedComplete: true, answer: () => 'I will check back' })
  const asked = (at: number) => { setSystemTime(at); notePendingReply('a', { chat_id: tid('a'), message_id: 'm', user: 'op', user_id: 'U' }); noteActivityForSession('a') }
  asked(NOW); await ask('a', { in_minutes: 30, why: 'x' })
  expect(handleSilenceEvent('a')).toBe(0)
  asked(NOW + MIN)
  expect(handleSilenceEvent('a')).toBe(1); await Bun.sleep(1)
  _resetReplyGuardForTesting()
})

test('the guard hears of the wake: the turn that set the wait is not taken for the one it starts', async () => {
  bindReplyGuard()
  const a = session('a'); let endedAt = NOW + 1000
  ;(a.adapter as any).turn = (_: unknown, since: number) => ({ live: 'idle', confirmedComplete: endedAt >= since, answer: () => endedAt >= since ? 'x' : null })
  notePendingReply('a', { chat_id: tid('a'), message_id: 'm', user: 'op', user_id: 'U' }); await ask('a', { in_minutes: 5, why: 'x' })
  await at(NOW + 5 * MIN); noteActivityForSession('a')
  expect(got('a')).toHaveLength(1); expect(handleSilenceEvent('a')).toBe(0)
  endedAt = NOW + 6 * MIN; setSystemTime(endedAt); expect(handleSilenceEvent('a')).toBe(1); await Bun.sleep(1)
  _resetReplyGuardForTesting()
})

describe('what the operator sees', () => {
  const progress = (waitUntil?: number) => ({ inFlight: 'x', next: 'check the build', needsYou: [], at: NOW, holder: 'me', ...(waitUntil ? { waitUntil, wokenAt: NOW } : {}) }) as never

  test('`wait_until` is the soonest wait on the record, over a typed one; without a record a typed one stands', async () => {
    const a = session('a', { progress: progress(NOW + 90 * MIN) })
    expect(turnOf(a)).toMatchObject({ wait_until: '2026-12-25T20:30:00.000Z', woken_at: '2026-12-25T19:00:00.000Z' })
    await ask('a', { in_minutes: 60, why: 'x' }); await ask('a', { in_minutes: 20, why: 'y' })
    expect(turnOf(a).wait_until).toBe('2026-12-25T19:20:00.000Z'); expect(turnOf(a).woken_at).toBeUndefined()
    expect(progressOf(a)!.waitUntil).toBe(NOW + 20 * MIN)   // what the board's rows draw "checks again" from
  })

  test('setting and cancelling one redraws the board', async () => {
    session('a'); const off = bindDashboard(); const drawn: unknown[] = []
    const spy = spyOn(globalThis, 'setTimeout').mockImplementation(((_: unknown, ms?: number) => { drawn.push(ms); return 0 }) as never)
    try { await ask('a', { in_minutes: 20, why: 'y' }) } finally { spy.mockRestore(); off() }
    expect(drawn).toContain(2000)
  })

  test('a session that sent no progress has it too', async () => {
    const a = session('a'); await ask('a', { in_minutes: 20, why: 'y' })
    expect(turnOf(a)).toEqual({ wait_until: '2026-12-25T19:20:00.000Z' })
  })

  test('the board and the list both have it while a fact decides the turn (an answer owed, a login), and a typed one goes', async () => {
    const a = session('a', { progress: progress(NOW + 90 * MIN) })
    notePendingReply('a', { chat_id: tid('a'), message_id: 'm', user: 'op', user_id: 'U', operator: 'true' })
    expect(turnOf(a).wait_until).toBeUndefined()
    await ask('a', { in_minutes: 20, why: 'y' })
    for (const [status, holder] of [[undefined, 'me'], ['login_required', 'you']] as const) {
      expect(turnOf(a, status)).toMatchObject({ holder, wait_until: '2026-12-25T19:20:00.000Z' })
      expect(withTurn(progressOf(a), effectiveTurnOf(a, status))).toMatchObject({ holder, waitUntil: NOW + 20 * MIN })
    }
    _resetReplyGuardForTesting()
  })

  test('the board reads it from the record', async () => {
    const a = session('a', { progress: progress() }); await ask('a', { in_minutes: 20, why: 'y' })
    const { rows } = await dashboardTest!.rowsOf([a], 5, new Map(), async () => ({ status: 'idle', actionable: false, oauthUrl: null }) as never, NOW)
    expect(rows.map(r => r.progress?.waitUntil)).toEqual([NOW + 20 * MIN])
  })

  test('`waits` lists them and `cancel wait <id>` cancels one, in the thread; other text is not a command', async () => {
    session('a'); await ask('a', { in_minutes: 20, why: 'the build' })
    const id = waits('a')[0]!.id
    for (const text of ['waits', `cancel wait ${id}`]) expect(isTypedCommand(text, { liveThread: true })).toBe(true)
    const say = (content: string) => takesWaitsCommand({ id: 'm1', content, channelId: tid('a'), effectiveThreadId: tid('a'), isThread: true } as never)
    expect(say('waits are bad')).toBe(false); expect(say('cancel wait for me please')).toBe(false)
    expect(say('cancel wait 12')).toBe(true); await Bun.sleep(1)   // a mistyped id is answered, never handed to the session as prose
    expect(posts.at(-1)!.text).toMatch(/^⏰ \*\*Nothing cancelled: a has no wait `12`\.\*\*\n- `w-[0-9a-f]{8}` .*: the build$/)   // one headline, then the list
    expect(say('waits')).toBe(true); await Bun.sleep(1)
    expect(posts.at(-1)!.text).toBe(operatorWaits(tid('a'))); expect(posts.at(-1)!.text).toContain(id)
    expect(say(`cancel wait \`${id}\``)).toBe(true); await Bun.sleep(1)
    expect(posts.at(-1)!.text).toContain('Cancelled: a\'s '); expect(waits('a')).toEqual([])
    await at(NOW + 30 * MIN); expect(got('a')).toEqual([])
    expect(operatorCancelsWait(tid('a'), id)).toContain('Nothing cancelled')
  })
})

test('the mod asks the tool by its name, and reads the id out of the tool\'s real answers', () => {
  const read = (f: string) => readFileSync(join(import.meta.dir, '../../mod/hooks', f), 'utf8')
  expect(read('register.ts')).toContain(`$.mcp.call(BRIDGE, '${WAIT_TOOL}', {})`); expect(read('register.ts')).toContain(`e.tool === 'mcp__plugin_discord_discord__${WAIT_TOOL}'`)
  const source = read('register.ts').match(/const waitSet = .*?=> \/(.+?)\/\.exec/)![1]!
  const w: Wait = { id: 'w-3fa9c21e', at: NOW + 5 * MIN, why: 'x', setAt: NOW, setBy: 'a' }
  expect(new RegExp(source).exec(waitSetText(w, NOW))![1]).toBe(w.id)
  expect(waitsText([w], NOW)).toContain(w.id)
})

test('boot prunes the wait log, and the bridge tells a continued session of its old timers', () => {
  const read = (f: string) => readFileSync(join(import.meta.dir, '../..', f), 'utf8')
  expect(read('daemon.ts')).toMatch(/^\s*pruneWaitLog\(\)/m)
  expect(read('bridge.ts')).toMatch(/^\s*continued: process\.env\.HYDRA_CONTINUED === '1',/m)
})

test('a field sent empty is a field not sent', () => {
  expect(readWaitCall({ at: '', why: '', note: ' ', cancel: '' }, 0, NOW)).toEqual({ kind: 'list' })
  expect(readWaitCall({ in_minutes: 5, at: ' ', why: 'x', note: '', cancel: '' }, 0, NOW)).toEqual({ kind: 'set', at: NOW + 5 * MIN, why: 'x' })
})

test('several stuck waits are each named', () => {
  const w = (id: string, why: string): Wait => ({ id, at: NOW, why, setAt: NOW, setBy: 'a' })
  const said = waitStuckForOperator('a', [w('w-1', 'the build'), w('w-2', 'the deploy')], 'it is waiting on a login screen', NOW)
  expect(said).toStartWith("⚠️ **Can't wake a** for 2 waits: it is waiting on a login screen. Hydra keeps trying.\n- `w-1` ")
  expect(said).toEndWith('\nTo stop one, type `cancel wait w-1`.')
  expect(said).toContain('the build'); expect(said).toContain('the deploy')
})

test('the wake text names each wait, when it was due and who set it', () => {
  const w: Wait = { id: 'w-1', at: NOW, why: 'the build', note: 'read\nthe log', setAt: NOW - 20 * MIN, setBy: 'a' }
  expect(wakeText([w], NOW)).toMatch(/^\[hydra\] A wait of this thread is due:\n- the build \(due .*; set .* by a\)\n  Note: read\n  the log\n/)
})

test('a wait that moves to another thread can be told of there', () => {
  session('a'); session('b')
  storeWaits(tid('a'), [{ id: 'w-1', at: NOW, why: 'x', setAt: NOW, setBy: 'a', toldAt: NOW }])
  moveWaits(tid('a'), tid('b'))
  expect(waits('b')).toEqual([{ id: 'w-1', at: NOW, why: 'x', setAt: NOW, setBy: 'a' }])
})

test.each([null, 'yesterday', {}])('a stored wait whose toldAt is %j is kept without it', toldAt => {
  const w = { id: 'w-1', at: NOW, why: 'x', setAt: NOW, setBy: 'a' }
  expect(sanitizeStoredWaits([{ ...w, toldAt }, { ...w, id: 'w-2', toldAt: NOW }])).toEqual({ waits: [w, { ...w, id: 'w-2', toldAt: NOW }], dropped: [] })
})

test('a date the calendar does not have is refused, not moved to the next month; the last day passes in the zone it was written in', () => {
  const read = (when: string, now: number) => readWaitCall({ at: when, why: 'x' }, 0, now)
  const feb = Date.UTC(2027, 1, 20)
  for (const day of ['2027-02-29', '2027-02-31', '2027-04-31']) expect(read(`${day}T17:00:00Z`, Date.UTC(2027, 1, 20) + (day > '2027-03' ? 50 * 86_400_000 : 0))).toEqual({ refused: `at "${day}T17:00:00Z": there is no such date.` })
  expect(read('2027-02-28T23:30:00-08:00', feb)).toMatchObject({ kind: 'set', at: Date.UTC(2027, 2, 1, 7, 30) })
  expect(read('2027-03-01T00:30:00+09:00', feb)).toMatchObject({ kind: 'set', at: Date.UTC(2027, 1, 28, 15, 30) })
  expect(read('2028-02-29T17:00:00Z', Date.UTC(2028, 1, 20))).toMatchObject({ kind: 'set' })
})

describe('paused for a move to another hydra', () => {
  const pause = (name: string, paused = true, caller?: unknown) =>
    handleCLIRequest({ type: 'cli', command: 'waits-pause', id: 'p', params: { name, paused }, ...(caller !== undefined && { caller }) })

  test('one that falls due stays on the record, undelivered; let go, it is delivered once', async () => {
    session('a')
    await ask('a', { in_minutes: 5, why: 'the build' })
    const held = [...waits('a')]
    expect((await pause('a')).data).toEqual({ waits: held })
    await at(NOW + 6 * MIN)
    expect(got('a')).toHaveLength(0)
    expect(waits('a')).toEqual(held)
    expect((await pause('a', false)).ok).toBe(true)
    await wakeDueThreads(); await wakeDueThreads()
    expect(got('a')).toHaveLength(1)
  })

  test('a move whose command died: the pause ends by itself, and the wait is delivered', async () => {
    session('a')
    await ask('a', { in_minutes: 5, why: 'the build' })
    await pause('a')
    await at(NOW + WAITS_PAUSE_MS - 1)
    expect(got('a')).toHaveLength(0)
    await at(NOW + WAITS_PAUSE_MS)
    expect(got('a')).toHaveLength(1)
  })

  test('the session is stopped: its waits are gone from here and nobody is woken, and another thread is never held', async () => {
    const info = session('mover'); session('b')
    await ask('mover', { in_minutes: 5, why: 'x' }); await ask('b', { in_minutes: 5, why: 'y' })
    await pause('mover')
    await at(NOW + 5 * MIN)
    expect(got('b')).toHaveLength(1)
    await killSession(info, 'moved', { ended: 'killed', skipWorktreeDestroy: true })
    expect(waits('mover')).toEqual([])
    await at(NOW + WAITS_PAUSE_MS + MIN)
    expect(got('mover')).toHaveLength(0)
  })

  test('the list stands still: none is set or cancelled meanwhile, by the session or the operator', async () => {
    session('a')
    await ask('a', { in_minutes: 5, why: 'the build' })
    const [w] = waits('a')
    await pause('a')
    expect(await ask('a', { in_minutes: 9, why: 'y' })).toContain('nothing was changed: this session is being moved')
    expect(await ask('a', { cancel: w!.id })).toContain('nothing was changed: this session is being moved')
    expect(operatorCancelsWait(tid('a'), w!.id)).toContain('Nothing cancelled: a is being moved')
    expect(await ask('a', {})).toContain('the build')
    expect(waits('a')).toEqual([w!])
  })

  test('refused, with nothing paused: mid-turn, while a wake is on its way, and just after one landed', async () => {
    session('a')
    await ask('a', { in_minutes: 5, why: 'x' }); await ask('a', { in_minutes: 9, why: 'y' })
    fakes.get('a')!.live = 'working'
    expect((await pause('a')).error).toContain('in a turn')
    fakes.get('a')!.live = 'idle'
    let during: Awaited<ReturnType<typeof pause>> | undefined, asked: Promise<void> | undefined
    fakes.get('a')!.onDeliver = () => { asked = pause('a').then(r => { during = r }) }
    await at(NOW + 5 * MIN); await asked
    expect(during!.error).toContain('being woken')
    fakes.get('a')!.onDeliver = undefined
    // The engine may not show the turn yet.
    expect((await pause('a')).error).toContain('being woken')
    await at(NOW + 9 * MIN)
    expect(got('a')).toHaveLength(2)
  })

  test('one that landed just before a crash is not handed over', async () => {
    session('a')
    await ask('a', { in_minutes: 5, why: 'x' }); await ask('a', { in_minutes: 50, why: 'y' })
    const [x, y] = waits('a')
    registerIdempotency(`wait:${x!.id}`, 'a', undefined, 'completed')
    expect((await pause('a')).data).toEqual({ waits: [y] })
  })

  test('only from the operator\'s shell, and only for a session that is here', async () => {
    session('a')
    expect((await pause('a', true, { inSession: true })).ok).toBe(false)
    expect((await pause('nobody')).error).toContain('not found')
  })
})
