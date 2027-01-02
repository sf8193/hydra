// A start that cannot sit in the thread it was given. A handoff, respawn or revive of a record that stored an id the gateway cannot address
// (a session id where a thread id belongs) is a fresh thread under its parent's channel, never a refusal: the predecessor may already be
// killed. A joined or made thread that is not addressable fails before anything is made, or cleans up what was.
import { afterAll, afterEach, beforeAll, expect, jest, spyOn, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { handleResumeIntercept } from '../../app/commands/thread.js'
import { handleRecoverIntercept, reviveDeps, reviveSpecialist, reviveThreadForDelivery } from '../../app/recovery.js'
import { recordHome } from '../../app/thread-kept.js'
import { UnconfirmedStopError } from '../../engines/engine-adapter.js'
import { killsInProgress } from '../../sessions/kills.js'
import { threadLockHeld } from '../../sessions/specialists.js'
import { toThread } from '../../app/targets.js'
import { clearBackoff } from '../../infra/recovery-backoff.js'
import { doSpawnSession } from '../../app/session-lifecycle.js'
import { registry, threadRegistry } from '../../sessions/registry.js'
import { setDeliveryGate, transport } from '../../sessions/bridge-transport.js'
import { engines } from '../../sessions/engine-instances.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'
import { fakeAdapter } from './test-harness.js'

process.stderr.write = (() => true) as any

const SID = '472d35be-061a-43d8-bd50-eba33b094694'
const PARENT_CHANNEL = '1563248896690626651'
const NEW_THREAD = '1573000000000000009'

const fakeClaude = {
  provider: 'claude', channel: 'bridge',
  launch: async () => ({ provider: 'claude', model: 'claude-x', identity: { claudeSessionId: 'c1' } }),
  stop: async () => ({ status: 'stopped' }), deliver: async () => ({ status: 'accepted', via: 'bridge' }), liveness: () => 'dead', surface: () => null,
  recoveryPlan: (s: { claudeSessionId?: string }) => ({ generic: true, resume: { kind: 'await-bridge', resumeFrom: s.claudeSessionId }, fork: { claudeSessionId: s.claudeSessionId, parentName: 'x' } }),
}
const orig: Record<string, any> = {}
let fake: FakeTmux
const sent: string[] = []; const created: string[] = []; const deleted: string[] = []
let madeId = NEW_THREAD

beforeAll(() => {
  fake = withFakeTmux()
  for (const k of ['send', 'fetchChannel', 'getThreadUrl', 'createThread', 'deleteThread', 'delete'] as const) orig[k] = (gateway as any)[k]
  orig.claude = engines.claude; orig.has = transport.has; orig.sendOrQueue = transport.sendOrQueue
  orig.persist = registry.persist; orig.tpersist = threadRegistry.persist; orig.cwd = process.env.SPAWN_CWD
  engines.claude = fakeClaude as any
  ;(gateway as any).send = async (c: string) => { sent.push(c); return { id: 'anchor-1', channelId: c } }
  ;(gateway as any).createThread = async (c: string) => { created.push(c); return { id: madeId } }
  ;(gateway as any).deleteThread = async (id: string) => { deleted.push(`thread:${id}`) }
  ;(gateway as any).delete = async (c: string, m: string) => { deleted.push(`msg:${c}/${m}`) }
  ;(gateway as any).fetchChannel = async (id: string) => ({ isThread: false, isDM: false, parentId: null, id })
  ;(gateway as any).getThreadUrl = async () => 'https://x/thread'
  ;(transport as any).has = () => false
  ;(transport as any).sendOrQueue = () => {}
  ;(registry as any).persist = () => {}
  ;(threadRegistry as any).persist = () => {}
  process.env.SPAWN_CWD = process.cwd()
})
afterAll(() => {
  engines.claude = orig.claude
  for (const k of ['send', 'fetchChannel', 'getThreadUrl', 'createThread', 'deleteThread', 'delete'] as const) (gateway as any)[k] = orig[k]
  ;(transport as any).has = orig.has; (transport as any).sendOrQueue = orig.sendOrQueue
  ;(registry as any).persist = orig.persist; (threadRegistry as any).persist = orig.tpersist
  if (orig.cwd === undefined) delete process.env.SPAWN_CWD; else process.env.SPAWN_CWD = orig.cwd
  fake.restore()
})
afterEach(() => {
  sent.length = 0; created.length = 0; deleted.length = 0; madeId = NEW_THREAD
  for (const s of [...registry.values()]) if (s.sessionId.startsWith('trs-')) registry.delete(s.sessionId)
})

function seed(id: string, over: Record<string, unknown>) {
  registry.set(id, { sessionId: id, tmuxName: id, topic: 't', createdAt: Date.now() - 60_000, lastActive: 1, listening: false, engine: 'claude', sessionType: 'thread_owner',
    adapter: fakeAdapter({ liveness: () => 'dead', stop: async () => undefined }), ...over } as any)
}

test('a respawn or revive of a record that stored a session id gets a fresh thread under its parent\'s channel, not a refusal', async () => {
  seed('trs-parent', { threadId: '1567260167517503609', anchorChannelId: PARENT_CHANNEL, adapter: fakeAdapter({ liveness: () => 'alive', stop: async () => undefined }) })
  seed('trs-bad', { threadId: SID, parentId: 'trs-parent', deadAt: 1 })
  registry.setThread(SID, 'trs-bad')
  const r = await doSpawnSession('t', undefined, undefined, { existingThreadId: SID, resurrectFrom: 'trs-bad', carryOver: { parentId: 'trs-parent' } as any })
  expect(r.threadId).toBe(NEW_THREAD)
  expect(created).toEqual([PARENT_CHANNEL])
  expect(registry.get(r.sessionId)?.threadId).toBe(NEW_THREAD)
  expect(registry.get(r.sessionId)?.respawnCount).toBe(1)   // it replaced the dead record (carried its count)
  expect(registry.get('trs-bad')).toBeUndefined()   // the record that stored the bad id is replaced, not left beside its successor
  registry.delete(r.sessionId)
})

// Guards: a hold, an ask or a wait left behind on an id nobody can open, and a session that starts without being told of them.
test('a start that gets a fresh thread takes what the old one kept along, and is told of it', async () => {
  const item = { key: 'Wire', normKey: 'wire', on: { kind: 'operator', ask: 'answer', askId: 'a-1', askedAt: 1 }, text: 'Resend it?', rev: 1, createdAt: 1, updatedAt: 1, life: { state: 'open' } }
  const hold = { id: 'h-1', dont: 'deploy', until: 'Monday', by: 'you', setAt: 1, setBy: 'x' }
  const wait = { id: 'w-1', at: Date.now() + 3_600_000, why: 'the build', setAt: 1, setBy: 'x' }
  seed('trs-kept', { threadId: SID, deadAt: 1 })
  registry.setThread(SID, 'trs-kept')
  threadRegistry.threads.set(SID, { threadId: SID, topic: 't', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0, sessionHistory: [], items: [item], holds: [hold], waits: [wait] } as any)
  let prompt = ''
  const launch = fakeClaude.launch
  ;(fakeClaude as any).launch = async (o: { prompt: string }) => { prompt = o.prompt; return launch() }
  try {
    const r = await doSpawnSession('t', undefined, undefined, { existingThreadId: SID, resurrectFrom: 'trs-kept' })
    const now = threadRegistry.get(NEW_THREAD)!, old = threadRegistry.get(SID)!
    expect([now.items, now.holds, now.waits?.map(w => w.why)]).toEqual([[item], [hold], ['the build']] as any)
    expect([old.items, old.holds, old.waits]).toEqual([undefined, undefined, undefined])
    for (const said of ['Resend it?', 'deploy', 'the build']) expect(prompt).toContain(said)
    registry.delete(r.sessionId)
  } finally { fakeClaude.launch = launch; threadRegistry.threads.delete(SID); threadRegistry.threads.delete(NEW_THREAD) }
})

const KEPT = [['Wire'], ['deploy'], ['the build']], NONE = [undefined, undefined, undefined]
const kept = (id: string): unknown => { const t = threadRegistry.get(id)!; return [t.items?.map(i => i.key), t.holds?.map(h => h.dont), t.waits?.map(w => w.why)] }

/** A dead session of a thread whose id cannot be addressed, with an ask, a hold and a wait kept there. Launch 1 (the resume) opens a fresh thread and never connects; `onLaunch` may fail or look at the next ones (2 the fork, 3 the respawn); from 4 on they connect. */
async function rehomedResume(onLaunch: (n: number) => void | Promise<void>, run: (h: { prompts: string[]; settle: <T>(work: Promise<T>) => Promise<T | undefined> }) => Promise<void>): Promise<void> {
  const item = { key: 'Wire', normKey: 'wire', on: { kind: 'operator', ask: 'answer', askId: 'a-1', askedAt: 1 }, text: 'Resend it?', rev: 1, createdAt: 1, updatedAt: 1, life: { state: 'open' } }
  const hold = { id: 'h-1', dont: 'deploy', until: 'Monday', by: 'you', setAt: 1, setBy: 'x' }
  const wait = { id: 'w-1', at: Date.now() + 3_600_000, why: 'the build', setAt: 1, setBy: 'x' }
  seed('trs-re', { threadId: SID, deadAt: 1, claudeSessionId: 'c-old', adapter: fakeAdapter({ liveness: () => 'dead', stop: async () => undefined }) })
  registry.setThread(SID, 'trs-re')
  threadRegistry.threads.set(SID, { threadId: SID, topic: 't', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0, sessionHistory: [{ sessionId: 'trs-re', tmuxName: 'trs-re', startedAt: 1, endedAt: Date.now(), endedAs: 'died from crash', claudeSessionId: 'c-old' }], items: [item], holds: [hold], waits: [wait] } as any)
  const launch = fakeClaude.launch, exists = reviveDeps.threadExists, onPlatform = gateway.threadExists
  const prompts: string[] = []
  reviveDeps.threadExists = async () => true
  setDeliveryGate(() => undefined)
  ;(transport as any).has = (id: string) => prompts.length > 3 && id !== 'trs-re'
  ;(fakeClaude as any).launch = async (o: { prompt: string }) => { prompts.push(o.prompt); await onLaunch(prompts.length); return launch() }
  jest.useFakeTimers()
  const settle = async <T>(work: Promise<T>): Promise<T | undefined> => {
    let out: T | undefined
    void work.then(r => { out = r })
    for (let i = 0; i < 90 && !out; i++) { for (let k = 0; k < 50; k++) await Promise.resolve(); jest.advanceTimersByTime(1_000) }
    return out
  }
  try { await run({ prompts, settle }) } finally {
    jest.clearAllTimers(); killsInProgress.clear(); jest.useRealTimers(); fakeClaude.launch = launch; reviveDeps.threadExists = exists; (gateway as any).threadExists = onPlatform; setDeliveryGate(undefined); (transport as any).has = () => false
    for (const s of [...registry.values()]) if ([SID, NEW_THREAD].includes(s.threadId)) registry.delete(s.sessionId)
    for (const id of [SID, NEW_THREAD]) { clearBackoff(id); registry.deleteThread(id); threadRegistry.threads.delete(id) }
  }
}
const fallbackFails = (n: number): void => { if (n === 2 || n === 3) throw new Error('no') }

// Guards: a resume that opens a fresh thread and dies there left what was kept in it while the next tier opened another, or a `resume` typed there started beside that tier.
for (const tier of ['fork', 'respawn'] as const) {
  test(`when a resume that got a fresh thread never connects, the ${tier} starts there with what was kept, and no one else meanwhile`, () => {
    let typed: string | undefined
    return rehomedResume(async n => {
      if (tier === 'respawn' && n === 2) throw new Error('no')
      if (n > 1) typed = await handleResumeIntercept({ id: 'm', channelId: NEW_THREAD, isThread: true, effectiveThreadId: NEW_THREAD })
    }, async ({ prompts, settle }) => {
      expect(await settle(reviveThreadForDelivery(SID))).toEqual({ ok: true, revived: true, threadId: NEW_THREAD })
      expect(typed).toBe('a recovery of its thread is already in progress')
      expect(threadLockHeld(NEW_THREAD)).toBe(false)
      expect(prompts.at(-1)).toContain('Resend it?')
      expect([created.length, kept(NEW_THREAD), kept(SID)]).toEqual([1, KEPT, NONE])
    })
  })
}

// Guards: a retry by the old id opened a second thread, without the holds and asks, above all where hydra had ended the session and no record was left to follow; and it was not held back.
for (const record of ['left', 'deleted'] as const) {
  test(`when every tier fails in the fresh thread, a retry is held back and then goes on there, with the dead record ${record}`, () => rehomedResume(fallbackFails, async ({ prompts, settle }) => {
    if (record === 'deleted') { registry.delete('trs-re'); registry.deleteThread(SID) }
    const [first, waited] = (await settle(Promise.all([reviveThreadForDelivery(SID), reviveThreadForDelivery(SID)])))!
    expect([first, waited]).toEqual([{ ok: false, failure: { kind: 'failed', reason: 'start failed: no' } }, { ok: false, failure: { kind: 'failed', reason: expect.stringContaining('not retrying until') } }])
    if (record === 'left') {
      // The dead record, its crash and what was kept are in one thread, the one that can be opened.
      expect([registry.getByThread(NEW_THREAD), registry.get('trs-re')!.threadId, registry.getByThread(SID)]).toEqual(['trs-re', NEW_THREAD, undefined])
      expect(threadRegistry.unseenCrashes().map(c => c.thread.threadId)).toEqual([NEW_THREAD])
    }
    expect([prompts.length, kept(NEW_THREAD), kept(SID)]).toEqual([3, KEPT, NONE])
    clearBackoff(NEW_THREAD)
    // Retries by the old id and by the new one take turns in that thread: one starts a session, the others find it.
    const retried = await settle(Promise.all([reviveThreadForDelivery(SID), reviveThreadForDelivery(NEW_THREAD), toThread(SID, 'hi', {} as any, true)]))
    expect(retried).toEqual([{ ok: true, revived: true, threadId: NEW_THREAD }, { ok: true, revived: false, threadId: NEW_THREAD }, expect.objectContaining({ ok: true, threadId: NEW_THREAD })] as any)
    expect(await toThread(SID, 'hi', {} as any, false)).toMatchObject({ ok: true, threadId: NEW_THREAD })   // the old id finds it without a revive too
    expect([prompts.length, created.length, kept(NEW_THREAD)]).toEqual([4, 1, KEPT])
  }))
}

// Guards: a specialist's next refill opening a second thread, since its record still names the one the failed revive left.
test('a specialist whose revive failed after it got a fresh thread is filled there, from the record that names the old one', () => rehomedResume(fallbackFails, async ({ settle }) => {
  const fill = () => reviveSpecialist('spec-r', { threadId: SID, channel: PARENT_CHANNEL } as any, true, { key: 'spec-r', ignoreBackoff: true, unstored: true })
  expect(await settle(fill())).toMatchObject({ ok: false })
  expect(await settle(fill())).toMatchObject({ ok: true, result: { threadId: NEW_THREAD } })
  expect([created.length, kept(NEW_THREAD)]).toEqual([1, KEPT])
}))

// Guards: `recover` waiting behind that delivery went on from the thread as it was listed: a third thread, and the dead record left behind.
test('a recover that waited behind a delivery goes on in the thread the delivery moved to, under its lock', () => { let held: boolean | undefined; return rehomedResume(n => { fallbackFails(n); if (n === 4) held = threadLockHeld(NEW_THREAD) }, async ({ prompts, settle }) => {
  const delivery = reviveThreadForDelivery(SID)
  await settle(Promise.all([delivery, handleRecoverIntercept({ id: 'm', channelId: 'c', isThread: false } as any, 'trs-re').then(() => true)]))
  expect([prompts.length, created.length, kept(NEW_THREAD)]).toEqual([4, 1, KEPT])
  expect([held, registry.has('trs-re')]).toEqual([true, false])
}) })

// Guards: the pane was kept on the old thread, which the next revive no longer asks, so it started a second session beside it.
test('a fallback that cannot be confirmed stopped is kept on the fresh thread, with the dead record', () => rehomedResume(n => {
  if (n === 2) throw new UnconfirmedStopError('no answer', { tmuxName: 'left-running' })
}, async ({ prompts, settle }) => {
  const send = spyOn(gateway, 'send')
  try {
    expect(await settle(reviveThreadForDelivery(SID))).toMatchObject({ ok: false, failure: { reason: expect.stringContaining('left-running') } })
    expect(send.mock.calls.filter(([, text]) => String(text).startsWith('⚠️ no answer')).map(([to]) => to)).toEqual([NEW_THREAD])
  } finally { send.mockRestore() }
  expect([prompts.length, threadRegistry.get(NEW_THREAD)!.unstoppedPane?.tmuxName, threadRegistry.get(SID)!.unstoppedPane]).toEqual([2, 'left-running', undefined])
  expect(registry.get('trs-re')!.threadId).toBe(NEW_THREAD)
}))

// Guards: the next tier was started in the deleted thread and the revive called a success.
test('a fresh thread deleted while its resume is waited for ends the revive, and the next try starts over from the old one', () => rehomedResume(n => {
  if (n !== 1) return
  ;(gateway as any).threadExists = async (id: string) => id !== NEW_THREAD
  setTimeout(() => registry.delete(registry.getByThread(NEW_THREAD)!), 5_000).unref()
}, async ({ prompts, settle }) => {
  let saved: string | undefined   // what a restart would follow
  const persist = spyOn(threadRegistry, 'persist').mockImplementation(() => { saved = recordHome(SID) })
  try { expect(await settle(reviveThreadForDelivery(SID))).toMatchObject({ ok: false, failure: { reason: expect.stringContaining('was deleted') } }) } finally { persist.mockRestore() }
  expect([prompts.length, registry.get('trs-re')!.threadId, saved, recordHome(SID)]).toEqual([1, SID, SID, SID])
}))

test('with no parent to name a channel it is the default one', async () => {
  const r = await doSpawnSession('t', undefined, undefined, { existingThreadId: SID })
  expect(r.threadId).toBe(NEW_THREAD)
  expect(created).toHaveLength(1)
  registry.delete(r.sessionId)
})

test('a joined thread that is not addressable fails before anything is made', async () => {
  await expect(doSpawnSession('t', undefined, undefined, { joinThread: SID })).rejects.toThrow('is not a discord thread id')
  expect(sent).toEqual([]); expect(created).toEqual([])
})

test('a thread the gateway makes and cannot address is removed with its anchor, and the start fails', async () => {
  madeId = SID
  const before = [...registry.values()].length
  await expect(doSpawnSession('t', PARENT_CHANNEL, undefined, {})).rejects.toThrow('is not a discord thread id')
  expect(deleted).toEqual([`thread:${SID}`, `msg:${PARENT_CHANNEL}/anchor-1`])
  expect([...registry.values()].length).toBe(before)
})

test('one made on the spawn message is refused the same way', async () => {
  madeId = SID
  await expect(doSpawnSession('t', PARENT_CHANNEL, 'spawn-msg', {})).rejects.toThrow('is not a discord thread id')
  expect(deleted).toContain(`thread:${SID}`)
})
