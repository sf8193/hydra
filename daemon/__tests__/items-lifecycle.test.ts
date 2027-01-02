// A thread's items through its sessions' ends and starts: a kill on purpose withdraws and names them, everything else hands them on.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { _clearDestroyEchoesForTesting, destroyThread, killThenDestroy, onThreadDeleted } from '../../app/destroy.js'
import { checkSessionDeath, deathCheckIO } from '../../app/bridge-server.js'
import { handleCLIRequest } from '../../app/cli-handler.js'
import { handleKillIntercept } from '../../app/commands/global.js'
import { handleDestroyIntercept, handleThreadKillIntercept } from '../../app/commands/thread.js'
import { killSessionTool } from '../../app/kill-session-tool.js'
import { killedByHydra, killSession, killTiming } from '../../app/lifecycle/kill.js'
import { tryResume } from '../../app/lifecycle/revive.js'
import * as spawnMod from '../../app/lifecycle/spawn.js'
import { buildInitialPrompt } from '../../app/lifecycle/spawn-stages.js'
import { dedupForRecovery } from '../../app/recovery-dedup.js'
import { _resetRecoveryDeps, _setRecoveryDeps, reviveThread } from '../../app/recovery.js'
import { keptNotice, withKept } from '../../app/thread-kept.js'
import { EMPTY_CONFIG } from '../../config/load.js'
import { gateway, STATE_DIR } from '../../infra/config.js'
import { appendLog, readLog } from '../../infra/decision-log.js'
import { on } from '../../infra/event-bus.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { hosts } from '../../infra/host/pool.js'
import { deliverToAdapter, retellState, setDeliveryGate, transport } from '../../sessions/bridge-transport.js'
import { applySessionItems } from '../../sessions/items.js'
import { killsInProgress } from '../../sessions/kills.js'
import { sessionItemsOf, registry, ThreadRegistry, threadRegistry, type SessionInfo, type ThreadMetadata } from '../../sessions/registry.js'
import type { ThreadItem } from '../../shared/items.js'

const NOW = 1_800_000_000_000
const question = { key: 'Wire', on: 'you', ask: 'answer', text: 'Resend it?' }
const NOTE = 'Withdrew 1 open item: Wire, "Resend it?" (waited on the operator: answer).'
let posts: Array<[string, string]> = []
let withdrawn: string[] = []
let off: () => void
let atStop: (info: SessionInfo) => void
const orig = { send: gateway.send, react: gateway.react, deleteThread: gateway.deleteThread, delete: gateway.delete, deferred: killTiming.deferredKillMs }

function clear(): void {
  for (const id of [...registry.sessions.keys()]) registry.delete(id)
  for (const id of [...registry.threadToSession.keys()]) registry.deleteThread(id)
  threadRegistry.threads.clear()
  killsInProgress.clear()
}
function session(name: string, over: Partial<SessionInfo> = {}): SessionInfo {
  const info = {
    sessionId: `s-${name}`, tmuxName: `il-${name}`, threadId: `t-${name}`, topic: 'work', createdAt: NOW, lastActive: NOW, listening: false, engine: 'claude', sessionType: 'thread_owner', parentId: null,
    adapter: { stop: async (i: SessionInfo) => { atStop(i) }, liveness: () => 'alive', isConnected: () => true, usage: () => null, deliver: async () => ({ status: 'accepted', via: 'bridge' }) }, ...over,
  } as unknown as SessionInfo
  registry.set(info.sessionId, info)
  if (info.sessionType !== 'thread_guest') {
    registry.setThread(info.threadId, info.sessionId)
    if (!threadRegistry.has(info.threadId)) threadRegistry.threads.set(info.threadId, { threadId: info.threadId, topic: 'work', parentChannelId: 'ch', anchorMessageId: 'a', respawnCount: 0, createdAt: NOW, lastActive: NOW, totalMessages: 0, sessionHistory: [] } as ThreadMetadata)
  }
  return info
}
const asking = (name: string, over?: Partial<SessionInfo>): SessionInfo => { const s = session(name, over); applySessionItems(s, null, [question]); return s }
const open = (threadId: string) => (threadRegistry.get(threadId)?.items ?? []).filter(i => i.life.state === 'open').map(i => i.key)
const keysOf = (r: { withdrawnItems: ThreadItem[] }) => r.withdrawnItems.map(i => i.key)

beforeEach(() => {
  setSystemTime(NOW); clear(); posts = []; withdrawn = []; atStop = () => {}
  _clearDestroyEchoesForTesting()
  _setHydraConfigForTesting(EMPTY_CONFIG)
  setDeliveryGate(() => undefined)
  killTiming.deferredKillMs = 0
  Object.assign(gateway as any, { send: async (c: string, t: string) => { posts.push([c, t]); return { id: 'm', channelId: c } }, react: async () => {}, deleteThread: async () => {}, delete: async () => {} })
  off = on('items:closed', e => { withdrawn.push(...e.items.map(i => `${e.threadId}:${i.key}`)) }, 'test')
})
afterEach(() => {
  off(); clear(); setSystemTime(); setDeliveryGate(undefined); _setHydraConfigForTesting(undefined)
  killTiming.deferredKillMs = orig.deferred
  Object.assign(gateway as any, { send: orig.send, react: orig.react, deleteThread: orig.deleteThread, delete: orig.delete })
})

test('a kill withdraws the thread\'s items once the session has stopped, says so in the thread, and refuses what the dying session still sends', async () => {
  const s = asking('a')
  let late: unknown, atStopOpen: string[] = []
  atStop = () => { late = applySessionItems(s, 'late', [{ key: 'late', on: 'me' }]); atStopOpen = open('t-a') }
  const r = await killSession(s, 'session ended', { ended: 'killed' })
  expect(late).toHaveProperty('refused')
  expect([atStopOpen, keysOf(r), withdrawn]).toEqual([['Wire'], ['Wire'], ['t-a:Wire']])
  expect(threadRegistry.get('t-a')!.items!.map(i => i.life)).toEqual([{ state: 'closed', how: 'withdrawn', at: NOW }])
  expect(posts.filter(([c]) => c === 't-a').map(p => p[1])).toContain(`_session ended_\n${NOTE}`)
})

test('a kill whose stop fails leaves the session its items, and neither the thread nor its parent is told of an end', async () => {
  session('boss')
  const s = asking('stuck', { parentId: 's-boss' })
  atStop = () => { throw new Error('tmux is gone') }
  await expect(killSession(s, 'session ended', { ended: 'killed' })).rejects.toThrow('tmux is gone')
  expect([open('t-stuck'), withdrawn, posts, registry.has('s-stuck')]).toEqual([['Wire'], [], [], true])
  expect(applySessionItems(s, null, [{ key: 'next', on: 'me' }])).not.toHaveProperty('refused')
})

// Guards: a guest's bridge drops during a kill that then fails; the kill said nothing and no poll looks at a guest, so its crash was never told.
for (const when of ['during the kill', 'before it, still reading diagnostics'] as const) {
  test(`a guest that died ${when} is reported once the kill fails`, async () => {
    const guest = session('crit', { sessionType: 'thread_guest', threadId: 't-host', spawnLogPath: '/nowhere/crit.log' } as Partial<SessionInfo>)
    const later: Array<() => void> = [], stop = Promise.withResolvers<void>(), read = Promise.withResolvers<void>()
    guest.adapter.stop = () => stop.promise as never
    guest.adapter.isConnected = () => false
    const view = spyOn(hosts.local, 'view').mockReturnValue({ liveness: () => 'dead' } as never)
    const pull = spyOn(hosts.local, 'pull').mockImplementation((async () => { await read.promise; return { ok: true, tail: [] } }) as never)
    const arm = spyOn(deathCheckIO, 'later').mockImplementation(fn => { later.push(fn) })
    try {
      const early = when === 'during the kill' ? undefined : checkSessionDeath('s-crit')
      const kill = killSession(guest, 'x', { ended: 'killed' })
      read.resolve()
      await (early ?? checkSessionDeath('s-crit'))
      expect(guest.deadAt).toBeUndefined()
      stop.reject(new Error('host is gone'))
      await expect(kill).rejects.toThrow('host is gone')
      expect(later).toHaveLength(1)
      later[0]!()
      await Bun.sleep(5)
      expect(guest.deadAt).toBe(NOW)
    } finally { view.mockRestore(); pull.mockRestore(); arm.mockRestore() }
  })
}

test('a kill of a session another holds the thread of takes no items, even when that one leaves while it stops', async () => {
  const old = asking('held')
  session('holder', { threadId: 't-held' })
  atStop = () => { registry.deleteThread('t-held') }
  expect(await killSession(old, 'x', { ended: 'killed' })).toEqual({ withdrawnItems: [] })
  expect(open('t-held')).toEqual(['Wire'])
})

test('a session that takes the thread while the killed one stops keeps the items', async () => {
  const old = asking('taken')
  atStop = () => { session('taker', { threadId: 't-taken' }) }
  expect(await killSession(old, 'x', { ended: 'killed' })).toEqual({ withdrawnItems: [] })
  expect([open('t-taken'), withdrawn]).toEqual([['Wire'], []])
})

// Guards: the bridge drops as the engine stops, and its death check runs while the kill still waits on a slow post: the kill was reported as a crash.
for (const when of ['starts during the kill', 'is reading diagnostics when the kill starts'] as const) {
  test(`a death check that ${when} leaves the end to the kill`, async () => {
    session('boss')
    const s = asking('raced', { parentId: 's-boss', spawnLogPath: '/nowhere/raced.log' })
    s.adapter.isConnected = () => false   // its bridge has dropped
    const slow = Promise.withResolvers<void>(), saying = Promise.withResolvers<void>(), read = Promise.withResolvers<void>()
    ;(gateway as any).send = async (c: string, t: string) => { posts.push([c, t]); if (c === 't-raced') { saying.resolve(); await slow.promise } return { id: 'm', channelId: c } }
    const view = spyOn(hosts.local, 'view').mockReturnValue({ liveness: () => 'dead' } as never)
    const pull = spyOn(hosts.local, 'pull').mockImplementation((async () => { await read.promise; return { ok: true, tail: [] } }) as never)
    try {
      const early = when === 'starts during the kill' ? undefined : checkSessionDeath('s-raced')
      const kill = killSession(s, 'session ended', { ended: 'killed' })
      await saying.promise
      const check = early ?? checkSessionDeath('s-raced')
      read.resolve()
      await check
      expect(pull).toHaveBeenCalledTimes(early ? 1 : 0)   // a kill already under way leaves nothing to look into
      expect(s.deadAt).toBeUndefined()
      slow.resolve()
      expect(keysOf(await kill)).toEqual(['Wire'])
    } finally { slow.resolve(); read.resolve(); view.mockRestore(); pull.mockRestore() }
    expect(posts.filter(([, t]) => t.includes('crash'))).toEqual([])
    expect(posts.filter(([c]) => c === 't-boss').map(p => p[1])).toEqual([expect.stringContaining('killed — _session ended_')])
  })
}

test('an end hydra brings by itself leaves what waits on the operator open', async () => {
  const archived: string[] = [], archiveThread = gateway.archiveThread
  ;(gateway as any).archiveThread = async (t: string) => { archived.push(t) }
  try {
    const mine = session('mine')
    applySessionItems(mine, null, [{ key: 'Build', on: 'me' }])
    for (const name of ['live', 'dead']) {   // a guest's ask keeps its host's thread only while the guest lives
      session(`host-${name}`)
      const guest = session(`guest-${name}`, { sessionType: 'thread_guest', threadId: `t-host-${name}` })
      applySessionItems(guest, null, [question])
      if (name === 'dead') { guest.deadAt = NOW; guest.adapter.isConnected = () => false; guest.adapter.liveness = () => 'dead' }
    }
    for (const s of [asking('budget'), session('clear'), mine, registry.get('s-host-live')!, registry.get('s-host-dead')!]) expect(await killedByHydra(s, 'phase budget expired')).toEqual({ withdrawnItems: [] })
    await Bun.sleep(20)
  } finally { (gateway as any).archiveThread = archiveThread }
  expect(archived.sort()).toEqual(['t-clear', 't-host-dead', 't-mine'])   // a thread with an ask in it stays in the list; the dead session's own work does not keep it there
  for (const ended of ['finished', 'died from crash', undefined] as const) await killSession(asking(`end-${ended}`), 'x', { ended })
  expect([open('t-budget'), open('t-end-finished'), open('t-end-died from crash'), open('t-end-undefined'), withdrawn]).toEqual([['Wire'], ['Wire'], ['Wire'], ['Wire'], []])
})

test('a handoff, a revive\'s teardown, a resumable idle end and a replaced record keep the items', async () => {
  for (const [name, opts] of [['watches', { keepWatches: true }], ['record', { keepRecord: true }]] as const) {
    expect(await killSession(asking(name), 'x', opts)).toEqual({ withdrawnItems: [] })
    expect(open(`t-${name}`)).toEqual(['Wire'])
  }
  const old = asking('old')
  session('next', { threadId: 't-old' })
  expect(await killSession(old, 'x', { ended: 'killed' })).toEqual({ withdrawnItems: [] })
  expect(open('t-old')).toEqual(['Wire'])
})

test('killing a guest withdraws the guest\'s own items and leaves its host\'s', async () => {
  asking('host')
  const guest = session('critic', { sessionType: 'thread_guest', threadId: 't-host' })
  applySessionItems(guest, null, [{ key: 'Review', on: 'me' }])
  expect(keysOf(await killSession(guest, 'done', { ended: 'killed by hydra' }))).toEqual(['Review'])
  expect(open('t-host')).toEqual(['Wire'])
})

test('whoever kills reads what was withdrawn: the tool, the CLI, a kill by name, and the channel when the thread goes too', async () => {
  asking('tool')
  expect((await killSessionTool('main', { session_id: 's-tool' } as any)).content[0]!.text).toBe(`killed session s-tool. ${NOTE}`)
  asking('tool2')
  expect((await killSessionTool('main', { session_id: 's-tool2', destroy: true } as any)).content[0]!.text).toContain(NOTE)
  asking('host'); registry.delete('s-host'); registry.deleteThread('t-host')
  session('guest', { sessionType: 'thread_guest', threadId: 't-host' })
  expect((await killSessionTool('main', { session_id: 's-guest', destroy: true } as any)).content[0]!.text).toContain(NOTE)
  asking('cli')
  const r = await handleCLIRequest({ type: 'cli', command: 'kill', id: 'il-1', params: { name: 'il-cli' } } as any)
  expect(r).toMatchObject({ ok: true, data: { killed: 'il-cli', withdrawn_items: NOTE } })
  asking('name')
  await handleKillIntercept({ channelId: 'ch', id: 'm1' } as any, 'il-name')
  expect(posts).toContainEqual(['ch', expect.stringContaining(NOTE)])
  const killAndDestroy = (name: string) => {
    asking(name); posts = []
    threadRegistry.get(`t-${name}`)!.sessionHistory.push({ sessionId: `s-${name}`, tmuxName: `il-${name}`, startedAt: NOW } as any)
    return handleThreadKillIntercept({ channelId: `t-${name}`, effectiveThreadId: `t-${name}`, parentChannelId: 'ch', isThread: true, id: 'm2' } as any, { destroy: true })
  }
  await killAndDestroy('gone')
  expect(posts.filter(([c]) => c === 'ch')).toEqual([['ch', `**il-gone**: ${NOTE}`]])
  ;(gateway as any).deleteThread = undefined
  await killAndDestroy('stays')
  expect([posts.filter(([c]) => c === 'ch'), posts.filter(([, t]) => t.includes(NOTE)).map(p => p[0])]).toEqual([[], ['t-stays']])
})

test('a kill leaves the thread\'s decision cards open', async () => {
  _setHydraConfigForTesting({ ...EMPTY_CONFIG, decisions: { enabled: true } } as any)
  const s = asking('cards')
  appendLog(STATE_DIR, { event: 'asked', id: 'il-card', thread: 't-cards', by: 'il-cards', question: 'Ship?', options: ['Yes', 'No'], at: new Date(NOW).toISOString() } as any)
  await killSession(s, 'x', { ended: 'killed' })
  expect(readLog(STATE_DIR).filter((e: any) => e.id === 'il-card').map((e: any) => e.event)).toEqual(['asked'])
  expect(open('t-cards')).toEqual([])
})

test('a start that goes on in the thread is told of its items; a guest is not', () => {
  asking('p')
  const build = (over: object) => buildInitialPrompt({ sessionId: 's2', tmuxName: 'n', threadId: 't-p', topic: 'x', engine: 'claude', effectiveCwd: '/', originFrom: 'p', isHandoff: false, isFork: false, isResurrect: false, isResume: false, opts: { existingThreadId: 't-p' }, ...over } as any).prompt
  for (const how of ['isHandoff', 'isFork', 'isResurrect', 'isResume']) expect(build({ [how]: true })).toContain('- Wire → the operator (answer): Resend it?')
  expect(build({ sessionType: 'thread_guest' })).not.toContain('Wire')
  session('bare')
  expect(withKept('hello', { sessionType: 'thread_owner', threadId: 't-bare' })).toBe('hello')
})

test('after /clear or a silent relaunch the next message carries the open items once, with no hold or wait on the thread', async () => {
  const got: Array<Record<string, string>> = []
  const s = asking('c', { adapter: { isConnected: () => true, liveness: () => 'alive', deliver: async (_: unknown, m: any) => { got.push(m.meta); return { status: 'accepted', via: 'bridge' } } } as any })
  const send = () => deliverToAdapter(s, { type: 'notification', content: 'hi', meta: {} } as any, { connected: true })
  await send()
  retellState(s)
  await send(); await send()
  expect(got).toEqual([{}, { open_items: 'open: Wire → the operator (answer)' }, {}])
  // Cleared while a message is on its way: that one told nothing, so the next one does.
  // The same when the one on its way is itself telling, for the clear before.
  for (const telling of [undefined, true] as const) {
    s.stateUntold = telling
    const sending = send()
    retellState(s)
    await sending
    expect(s.stateUntold).toBe(true)
  }
  const deliver = s.adapter.deliver
  for (const fails of [async () => ({ status: 'rejected', retryable: true, reason: 'x' }), async () => { throw new Error('x') }]) {
    s.adapter.deliver = fails as never
    const saved = spyOn(registry, 'debouncedPersist')
    try { await send().catch(() => {}); expect(saved).toHaveBeenCalled() } finally { saved.mockRestore() }
    expect(s.stateUntold).toBe(true)
  }
  s.adapter.deliver = deliver
  const persist = spyOn(registry, 'persist')
  try { retellState(s); expect(persist).not.toHaveBeenCalled() } finally { persist.mockRestore() }
  await send()
  expect(got.at(-1)).toEqual({ open_items: 'open: Wire → the operator (answer)' })
  applySessionItems(s, null, [{ key: 'Wire', on: 'done' }])
  retellState(s)
  expect(s.stateUntold).toBeUndefined()
})

// Guards: the waits, holds or open items of a duplicate lost when recovery ends it, or left on both threads, where the one that goes on is the one to have them (Design v5 G4).
test('a duplicate that recovery folds into another, live or dead, hands over its waits, holds and items', async () => {
  const artifacts = ['https://github.com/o/r/pull/9']
  const hold = { id: 'h-1', dont: 'deploy', until: 'Monday', by: 'you' as const, setAt: NOW, setBy: 'x' }
  const wait = { id: 'w-1', at: NOW + 60_000, why: 'the build', setAt: NOW, setBy: 'x' }
  for (const [name, deadAt] of [['live', undefined], ['dead', NOW]] as const) {
    clear()
    const winner = session(`win-${name}`, { artifacts, deadAt, lastActive: NOW + 5 }), loser = asking('lose', { artifacts, deadAt: NOW })
    Object.assign(threadRegistry.get('t-lose')!, { holds: [hold], waits: [wait] })
    await dedupForRecovery(deadAt ? [winner, loser] : [loser])
    const won = threadRegistry.get(winner.threadId)!, lost = threadRegistry.get('t-lose')!
    expect([won.waits?.map(w => w.why), won.holds, won.items]).toEqual([['the build'], [hold], [expect.objectContaining({ key: 'Wire', text: 'Resend it?' })]])
    expect([lost.waits, lost.holds, open('t-lose')]).toEqual([undefined, undefined, []])
  }
})

test('a revive that has to go on in a new thread tells the new session of the items and moves them', async () => {
  asking('lost')
  const thread = threadRegistry.get('t-lost')!
  expect(keptNotice(thread)).toContain('Wire → the operator (answer)')
  registry.delete('s-lost'); registry.deleteThread('t-lost')
  let prefix: string | undefined
  _setRecoveryDeps({
    tryResume: async () => null, tryRespawn: async () => null,
    doSpawnSession: async (_t: string, _c: string, _m: unknown, o: any) => { prefix = o.promptPrefix; session('fresh'); return { name: 'il-fresh', sessionId: 's-fresh', threadId: 't-fresh', url: '' } },
  } as any)
  try {
    const r = await reviveThread({ thread, backoffKey: 'il-lost', ignoreBackoff: true, newThreadIn: 'ch' } as any)
    expect(r).toMatchObject({ ok: true })
  } finally { _resetRecoveryDeps() }
  expect(prefix).toContain('Wire → the operator (answer)')
  expect([open('t-fresh'), thread.items]).toEqual([['Wire'], undefined])
})

// Guards: a guest's ask stayed open for good when its thread was deleted.
test('a deleted thread closes its items and its guests\', by destroy or in the chat app, with a session in it or none', async () => {
  const guestIn = (name: string) => { const g = session(`g-${name}`, { sessionType: 'thread_guest', threadId: `t-${name}` }); applySessionItems(g, null, [{ ...question, key: 'Guest' }]); return g }
  const elsewhere = guestIn('other')
  const r = await killThenDestroy(asking('d1'), 'x', 'test')
  expect([r.out.ok, keysOf(r)]).toEqual([true, ['Wire']])
  const ended = (name: string) => { const s = asking(name); registry.delete(s.sessionId); registry.deleteThread(s.threadId); guestIn(name) }
  ended('d2')
  expect(await destroyThread('t-d2', 'test')).toMatchObject({ ok: true, withdrawnItems: [{ key: 'Wire' }, { key: 'Guest' }] })
  ended('d3')
  onThreadDeleted('t-d3')
  _setHydraConfigForTesting({ ...EMPTY_CONFIG, decisions: { enabled: true } } as any)
  ended('d4')
  onThreadDeleted('t-d4')
  expect(withdrawn).toEqual(['t-d1:Wire', ...['t-d2', 't-d3', 't-d4'].flatMap(t => [`${t}:Wire`, `${t}:Guest`])])
  expect(elsewhere.guestItems!.map(i => i.life.state)).toEqual(['open'])
})

test('a thread deleted in the chat app has its withdrawn items named once in the channel above, with a session in it or none, decisions on or off', async () => {
  for (const enabled of [false, true]) for (const live of [false, true]) {
    _setHydraConfigForTesting({ ...EMPTY_CONFIG, decisions: { enabled } } as any)
    const name = `del-${enabled}-${live}`, s = asking(name)
    threadRegistry.get(s.threadId)!.sessionHistory.push({ sessionId: s.sessionId, tmuxName: s.tmuxName, startedAt: NOW } as any)
    if (!live) { registry.delete(s.sessionId); registry.deleteThread(s.threadId) }
    posts = []
    onThreadDeleted(s.threadId)
    await Bun.sleep(20)
    expect(posts.filter(([c]) => c === 'ch')).toEqual([['ch', `**il-${name}**: ${NOTE}`]])
  }
})

test('whoever destroys a thread whose session has ended reads what was withdrawn: the tool, the CLI, and the channel above', async () => {
  _setHydraConfigForTesting({ ...EMPTY_CONFIG, allowThreadDestroy: true } as any)
  const fetchChannel = gateway.fetchChannel
  ;(gateway as any).fetchChannel = async () => ({ isThread: true, isDM: false, parentId: 'ch' })
  const ended = (name: string) => {
    const s = asking(name); registry.delete(s.sessionId); registry.deleteThread(s.threadId)
    threadRegistry.get(s.threadId)!.sessionHistory.push({ sessionId: s.sessionId, tmuxName: s.tmuxName, startedAt: NOW, endedAt: NOW } as any)
  }
  try {
    ended('e1')
    expect((await killSessionTool('main', { thread_id: 't-e1', destroy: true } as any)).content[0]!.text).toBe(`deleted thread t-e1. ${NOTE}`)
    ended('e2')
    expect(await handleCLIRequest({ type: 'cli', command: 'kill', id: 'il-2', params: { name: 'il-e2', destroy: true } } as any)).toMatchObject({ ok: true, data: { destroyed: 't-e2', withdrawn_items: NOTE } })
    ended('e3'); posts = []
    await handleDestroyIntercept({ channelId: 't-e3', effectiveThreadId: 't-e3', parentChannelId: null, isThread: true, id: 'm3', authorUsername: 'sam' } as any)
    expect(posts).toEqual([['ch', `**il-e3**: ${NOTE}`]])
  } finally { (gateway as any).fetchChannel = fetchChannel }
})

test('a CLI destroy that is declined after the kill still says what the kill withdrew', async () => {
  asking('kept')
  ;(gateway as any).deleteThread = async () => { throw new Error('no permission') }
  const r = await handleCLIRequest({ type: 'cli', command: 'kill', id: 'il-3', params: { name: 'il-kept', destroy: true } } as any)
  expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/its thread was NOT deleted.*Withdrew 1 open item: Wire/) })
})

test('a resumed session is told in the resume notice of the items on the thread it is in, a fresh one where its old id was unusable', async () => {
  asking('back')
  const sent: string[] = [], chats: unknown[] = []
  const spies = [
    spyOn(spawnMod, 'doSpawnSession').mockImplementation((async () => ({ name: 'il-back', sessionId: 's-back', threadId: 't-back', url: '' })) as never),
    spyOn(transport, 'has').mockImplementation(() => true), spyOn(transport, 'sendOrQueue').mockImplementation(((_: string, m: { content: string; meta: { chat_id: string } }) => { sent.push(m.content); chats.push(m.meta.chat_id) }) as never),
  ]
  try { await tryResume({ topic: 'x', threadId: 'not-a-thread-id', claudeSessionId: 'c1' }) } finally { for (const s of spies) s.mockRestore() }
  expect([sent, chats]).toEqual([[expect.stringContaining('- Wire → the operator (answer): Resend it?')], ['t-back']])
})

test('items are on disk with their thread, and a malformed one is dropped at boot without costing the thread', () => {
  asking('disk')
  const file = join(STATE_DIR, 'threads.json'), was = readFileSync(file, 'utf8')
  try {
    const data = JSON.parse(was)
    data.find((t: any) => t.threadId === 't-disk').items.push({ key: 'broken' })
    writeFileSync(file, JSON.stringify(data))
    const fresh = new ThreadRegistry()
    fresh.boot(registry)
    expect(fresh.get('t-disk')!.items).toEqual(threadRegistry.get('t-disk')!.items!)
  } finally { writeFileSync(file, was) }
})
