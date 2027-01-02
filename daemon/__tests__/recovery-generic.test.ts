// Pins which dead records the neutral recoverOne cascade may act on: Claude, agy
// and omp yes, Codex no (its runtime reconnects a live record; a dead one waits for `resume`). Manual `recover`
// and boot auto-recover both apply it.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { engines } from '../../sessions/engine-instances.js'
import { handleRecoverIntercept, autoRecoverAfterBoot, bootRecoveryCandidate, reviveDeps, _setRecoveryDeps, _resetRecoveryDeps } from '../../app/recovery.js'
import { addThreadHolder, threadHeld } from '../../sessions/thread-holders.js'
import { _setWatchForTesting, unwatchThread, watchedThread, type WatchEntry } from '../../connectors/github/pr-watch.js'
import { _setTmuxForTesting, TMUX_HOLD_MS } from '../../infra/tmux.js'
import { getSpecialist, removeSpecialist, setSpecialist, withTargetLock } from '../../sessions/specialists.js'
import { deliverToTarget, placesFree } from '../../app/targets.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { hydra } from '../../connectors/slack/__tests__/slack-config.js'
import { STATE_DIR } from '../../infra/config.js'
import { _reloadSpecialists } from '../../sessions/specialists.js'
import { rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { namedBy, withFakeTmux, type FakeTmux } from './fake-tmux.js'
import type { ProviderId } from '../../engines/engine-adapter.js'

let fake: FakeTmux
let others: SessionInfo[] = []
const ids: string[] = []
const sent: string[] = []
const orig = { send: gateway.send, react: gateway.react }

/** A dead record; `lastActive` defaults to just now, as a session in use when the daemon stopped. */
function dead(sessionId: string, engine: ProviderId, lastActive = Date.now()): void {
  const info = {
    sessionId, topic: 't', threadId: `th-${sessionId}`, createdAt: 1, lastActive, tmuxName: sessionId,
    listening: false, sessionType: 'thread_owner', engine, adapter: engines[engine], deadAt: 1,
    // A worktree that can't be reattached ends recoverOne before any spawn.
    worktree: { repo: '/nonexistent/rg-repo', path: `/nonexistent/rg-wt-${sessionId}`, branch: 'wt/none' },
  } as SessionInfo
  registry.set(sessionId, info)
  threadRegistry.set(info.threadId, { threadId: info.threadId, topic: 't', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0, sessionHistory: [] } as any)
  ids.push(sessionId)
}

beforeEach(() => {
  fake = withFakeTmux()
  // The filters read the shared registry: hide what other files left there.
  others = [...registry.values()]
  for (const i of others) registry.delete(i.sessionId)
  sent.length = 0
  ;(gateway as any).send = async (c: string, text: string) => { sent.push(text); return { id: 'x', channelId: c } }
  ;(gateway as any).react = async () => {}
})
afterEach(() => {
  for (const id of ids.splice(0)) { threadRegistry.delete(`th-${id}`); registry.delete(id) }
  for (const i of others) registry.set(i.sessionId, i)
  Object.assign(gateway, orig)
  fake.restore()
})

test('manual recover: dead Codex and Claude records are both candidates (generic: true)', async () => {
  const msg = { channelId: 'ch', id: 'm1' } as any
  dead('rg-codex', 'codex')
  await handleRecoverIntercept(msg, 'rg-none')
  expect(sent).toEqual(['"rg-none" not found in dead sessions.'])
  sent.length = 0
  dead('rg-claude', 'claude')
  await handleRecoverIntercept(msg, 'rg-none')
  expect(sent).toEqual(['"rg-none" not found in dead sessions.'])
})

test('manual recover: a record stamped dead whose tmux still runs is an orphan, not a candidate', async () => {
  const msg = { channelId: 'ch', id: 'm1' } as any
  dead('rg-orphan', 'claude')
  fake.alive('rg-orphan')
  await handleRecoverIntercept(msg, 'rg-none')
  expect(sent).toEqual(['No dead sessions found.'])
})

test('auto-recover at boot: revives dead Codex and Claude records (generic: true)', async () => {
  const env = { a: process.env.HYDRA_AUTO_RECOVER, s: process.env.SPAWN_CWD }
  process.env.HYDRA_AUTO_RECOVER = '1'
  process.env.SPAWN_CWD = fake.dir
  const lines: string[] = [], write = process.stderr.write
  process.stderr.write = ((l: string) => { lines.push(String(l)); return true }) as any
  const revive = () => lines.filter(l => l.includes('dead session(s) to revive'))
  try {
    dead('rg-auto-codex', 'codex')
    await autoRecoverAfterBoot()
    expect(revive()).toEqual(['daemon: auto-recover: 1 dead session(s) to revive\n'])
    registry.delete('rg-auto-codex'); threadRegistry.delete('th-rg-auto-codex'); lines.length = 0
    dead('rg-auto-claude', 'claude')
    await autoRecoverAfterBoot()
    expect(revive()).toEqual(['daemon: auto-recover: 1 dead session(s) to revive\n'])
  } finally {
    process.stderr.write = write
    for (const [k, v] of [['HYDRA_AUTO_RECOVER', env.a], ['SPAWN_CWD', env.s]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v
    }
  }
})

function autoRecoverEnv() {
  const env = { a: process.env.HYDRA_AUTO_RECOVER, s: process.env.SPAWN_CWD }
  process.env.HYDRA_AUTO_RECOVER = '1'
  process.env.SPAWN_CWD = fake.dir
  const lines: string[] = [], write = process.stderr.write
  process.stderr.write = ((l: string) => { lines.push(String(l)); return true }) as any
  const armed: Array<() => Promise<void>> = []
  _setRecoveryDeps({ later: fn => { armed.push(fn) } })
  return {
    lines: () => lines.filter(l => l.includes('auto-recover')), armed,
    /** tmux times out for the names in `slow`, and says "no such session" for the rest. */
    tmux: (slow: string[]) => _setTmuxForTesting({ exec: ((_f: string, args: string[]) => {
      throw Object.assign(new Error('tmux'), slow.includes(namedBy(args[2])!) ? { code: 'ETIMEDOUT' } : { status: 1 })
    }) as any }),
    done: () => {
      _setTmuxForTesting()
      _resetRecoveryDeps()
      process.stderr.write = write
      for (const [k, v] of [['HYDRA_AUTO_RECOVER', env.a], ['SPAWN_CWD', env.s]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v
      }
    },
  }
}

for (const engine of ['agy', 'omp'] as const) {
  test(`manual recover and auto-recover at boot: a dead ${engine} record is a candidate, as a Claude one is`, async () => {
    const t = autoRecoverEnv()
    try {
      dead(`rg-${engine}`, engine)
      await handleRecoverIntercept({ channelId: 'ch', id: 'm1' } as any, 'rg-none')
      expect(sent).toEqual(['"rg-none" not found in dead sessions.'])
      await autoRecoverAfterBoot()
      expect(t.lines()).toEqual(['daemon: auto-recover: 1 dead session(s) to revive\n'])
    } finally { t.done() }
  })

  test(`auto-recover at boot: an ${engine} session idle over a day is left dead and listed, as a Claude one is`, async () => {
    const t = autoRecoverEnv()
    try {
      dead(`rg-${engine}-stale`, engine, Date.now() - 25 * 3_600_000)
      await autoRecoverAfterBoot()
      expect(t.lines()).toEqual(['daemon: auto-recover: 0 dead session(s) to revive; 1 left dead, idle over a day\n'])
      expect(sent.find(s => s.includes('nothing revived'))).toContain(`• \`rg-${engine}-stale\` (idle 25 h)`)
    } finally { t.done() }
  })

  test(`\`recover <name>\` and auto-recover at boot resume an ${engine} session in its thread, under its own name`, async () => {
    const t = autoRecoverEnv()
    const spawned: any[] = []
    _setRecoveryDeps({ doSpawnSession: (async (_topic: string, _c?: string, _m?: string, o?: any) => { spawned.push(o); return { name: o.reuseName, sessionId: `${o.reuseName}-new` } }) as any })
    // Its worktree is still on disk (none here), and its thread's history names it: what a session that died with the daemon leaves.
    const seed = (id: string) => {
      dead(id, engine)
      delete registry.get(id)!.worktree
      threadRegistry.get(`th-${id}`)!.sessionHistory.push({ sessionId: id, tmuxName: id, engine, originType: 'spawn', startedAt: 1, endedAt: 2 } as any)
    }
    try {
      seed(`rg-${engine}-a`)
      await handleRecoverIntercept({ channelId: 'ch', id: 'm1' } as any, `rg-${engine}-a`)
      expect(spawned).toHaveLength(1)
      expect(spawned[0]).toMatchObject({ engine, resumeSession: { fromSessionId: `rg-${engine}-a` }, reuseName: `rg-${engine}-a`, existingThreadId: `th-rg-${engine}-a` })
      expect(spawned[0].promptPrefix).toBeUndefined()
      expect(sent.at(-1)).toContain(`1 resumed (full context): \`rg-${engine}-a\``)

      registry.delete(`rg-${engine}-a`)   // what the resume's spawn does to the dead record
      seed(`rg-${engine}-b`)
      await autoRecoverAfterBoot()
      expect(spawned).toHaveLength(2)
      expect(spawned[1]).toMatchObject({ engine, resumeSession: { fromSessionId: `rg-${engine}-b` }, reuseName: `rg-${engine}-b` })
      expect(spawned[1].promptPrefix).toBeUndefined()
    } finally { t.done() }
  })
}

test('auto-recover at boot on a tmux that does not answer: the record is deferred, and one more pass revives only it', async () => {
  const t = autoRecoverEnv()
  try {
    dead('rg-first', 'claude')
    dead('rg-slow', 'claude')
    t.tmux(['rg-slow'])
    await autoRecoverAfterBoot()
    expect(t.lines()).toEqual([
      'daemon: auto-recover: 1 dead session(s) to revive\n',
      `daemon: auto-recover: tmux not responding; 1 dead record(s) deferred to one more pass in ${TMUX_HOLD_MS / 1000}s\n`,
    ])
    expect(t.armed).toHaveLength(1)
    t.tmux([])                       // tmux answers again: both read dead, but only the deferred one is retried
    await t.armed[0]!()
    expect(t.lines()[2]).toBe('daemon: auto-recover: 1 dead session(s) to revive\n')
    expect(t.armed).toHaveLength(1)
  } finally { t.done() }
})

test('the extra pass on a tmux still silent leaves the record dead and arms nothing', async () => {
  const t = autoRecoverEnv()
  try {
    dead('rg-still', 'claude')
    t.tmux(['rg-still'])
    await autoRecoverAfterBoot(undefined, new Set(['rg-still']))
    expect(t.lines()).toEqual(['daemon: auto-recover: tmux still not responding; 1 dead record(s) left dead; `recover` or the next boot retries them\n'])
    expect(t.armed).toEqual([])
  } finally { t.done() }
})

test('an extra pass that finds a recovery in progress says so, and where its records wait', async () => {
  const t = autoRecoverEnv()
  let release = () => {}
  _setRecoveryDeps({ later: fn => { t.armed.push(fn) }, tryResume: (() => new Promise<never>((_r, reject) => { release = () => reject(new Error('released')) })) as any })
  try {
    dead('rg-busy', 'claude')
    const info = registry.get('rg-busy')!
    delete info.worktree   // so recoverOne reaches the (held) resume
    t.tmux([])
    const first = autoRecoverAfterBoot()
    for (let i = 0; i < 100 && !t.lines().some(l => l.includes('to revive')); i++) await Bun.sleep(10)
    await autoRecoverAfterBoot(undefined, new Set(['rg-other']))
    expect(t.lines()).toContain('daemon: auto-recover: deferred pass skipped, a recovery is in progress; its records wait for `recover` or the next boot\n')
    release()
    await first.catch(() => {})
  } finally { t.done() }
})

test('auto-recover at boot: a thread filled before recovery reached it (a Slack delivery revived its specialist) is left alone and reported already live, not failed', async () => {
  const t = autoRecoverEnv()
  try {
    dead('rg-filled', 'claude')
    // What a delivery's fill leaves under the same thread lock: a new session, starting, in the dead one's thread.
    const live = { ...registry.get('rg-filled')!, sessionId: 'rg-filled-new', tmuxName: 'rg-filled-new', deadAt: undefined, createdAt: Date.now() } as SessionInfo
    registry.set(live.sessionId, live)
    registry.setThread(live.threadId, live.sessionId)
    ids.push(live.sessionId)
    fake.alive('rg-filled-new')
    await autoRecoverAfterBoot()
    const summary = sent.find(s => s.includes('Fleet recovered'))
    expect(summary).toContain('☑️ `rg-filled`')
    expect(summary).toContain('already live as `rg-filled-new`')
    expect(summary).not.toContain('❌')
  } finally { t.done() }
})

test("auto-recover at boot: a specialist's dead session whose thread a delivery replaced waits on the specialist's lock and reports the new session already live", async () => {
  const t = autoRecoverEnv()
  try {
    dead('rgspec', 'claude')   // the specialist's own session, named for it, in its old thread
    setSpecialist('rgspec', { threadId: 'th-rgspec-new', kickoff: 'k' })   // the old thread was gone: a fill moved it
    let release!: () => void
    const fill = withTargetLock('rgspec', () => new Promise<void>(r => { release = r }))   // the delivery's fill, under the specialist's lock
    const run = autoRecoverAfterBoot()
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r))
    // The fill finishes while recovery waits: a new session in the new thread.
    const live = { ...registry.get('rgspec')!, sessionId: 'rgspec-live', tmuxName: 'rgspec-live', threadId: 'th-rgspec-new', deadAt: undefined, createdAt: Date.now() } as SessionInfo
    registry.set(live.sessionId, live)
    registry.setThread(live.threadId, live.sessionId)
    ids.push(live.sessionId)
    fake.alive('rgspec-live')
    release()
    await fill
    await run
    const summary = sent.find(s => s.includes('Fleet recovered'))
    expect(summary).toContain('already live as `rgspec-live`')
    expect(summary).not.toContain('❌')
  } finally { removeSpecialist('rgspec'); t.done() }
})

// A thread deleted while the daemon was down: the platform no longer has it, so a resume there only fails every post.
const GONE = '1100000000000000001'
const GONE_2 = '1100000000000000002'
const NEW_THREAD = '1100000000000000003'

/** A dead record in a platform thread, with no worktree: what a plain session or a specialist's own session leaves when the daemon stops. */
function deadIn(sessionId: string, threadId: string): void {
  dead(sessionId, 'claude')
  const info = registry.get(sessionId)!
  delete info.worktree
  threadRegistry.delete(info.threadId)
  info.threadId = threadId
  threadRegistry.set(threadId, { threadId, topic: 't', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0, sessionHistory: [] } as any)
}

test("auto-recover at boot: a declared specialist's dead session whose thread is gone starts in a new thread in its channel, and the pointer moves", async () => {
  const t = autoRecoverEnv()
  const realExists = reviveDeps.threadExists
  const spawns: unknown[][] = []
  try {
    reviveDeps.threadExists = async () => false
    _setRecoveryDeps({
      doSpawnSession: (async (...args: unknown[]) => { spawns.push(args); return { name: 'rgspec2', sessionId: 'rgspec2-new', threadId: NEW_THREAD, url: 'https://x/new' } }) as any,
    })
    deadIn('rgspec2', GONE)
    setSpecialist('rgspec2', { threadId: GONE, channel: 'chan-1', kickoff: 'be the helper' })
    await autoRecoverAfterBoot()
    expect(spawns).toHaveLength(1)
    expect(spawns[0]![1]).toBe('chan-1')   // opened in the specialist's channel, not resumed in the gone thread
    expect(getSpecialist('rgspec2')!.threadId).toBe(NEW_THREAD)
    expect(sent.find(s => s.includes('Fleet recovered'))).not.toContain('❌')
  } finally { reviveDeps.threadExists = realExists; removeSpecialist('rgspec2'); t.done() }
})

test("auto-recover at boot: a specialist's superseded record in a gone thread does not move the pointer the operator set elsewhere", async () => {
  const t = autoRecoverEnv()
  const realExists = reviveDeps.threadExists
  const spawns: unknown[][] = []
  try {
    reviveDeps.threadExists = async () => false
    _setRecoveryDeps({ doSpawnSession: (async (...args: unknown[]) => { spawns.push(args); return { name: 'x', sessionId: 'x', threadId: NEW_THREAD, url: '' } }) as any })
    deadIn('rgspec3', GONE)
    setSpecialist('rgspec3', { threadId: GONE_2, channel: 'chan-1', kickoff: 'be the helper' })   // set to another thread since
    await autoRecoverAfterBoot()
    expect(spawns).toEqual([])
    expect(getSpecialist('rgspec3')!.threadId).toBe(GONE_2)
    expect(registry.get('rgspec3')!.suppressAutoRecover).toBe(true)
  } finally { reviveDeps.threadExists = realExists; removeSpecialist('rgspec3'); t.done() }
})

test('auto-recover at boot: a session that is not a specialist, in a gone thread, is not revived and is not tried again at the next boot', async () => {
  const t = autoRecoverEnv()
  const realExists = reviveDeps.threadExists
  const spawns: unknown[][] = []
  try {
    reviveDeps.threadExists = async () => false
    _setRecoveryDeps({
      doSpawnSession: (async (...args: unknown[]) => { spawns.push(args); return { name: 'x', sessionId: 'x', threadId: NEW_THREAD, url: '' } }) as any,
      tryResume: (async (...args: unknown[]) => { spawns.push(args); return null }) as any,
    })
    deadIn('rgplain', GONE_2)
    await autoRecoverAfterBoot()
    expect(spawns).toEqual([])
    expect(registry.get('rgplain')!.suppressAutoRecover).toBe(true)
    expect(bootRecoveryCandidate(registry.get('rgplain')!)).toBe(false)
    expect(sent.find(s => s.includes('Fleet recovered'))).toContain(`thread ${GONE_2} is gone`)
  } finally { reviveDeps.threadExists = realExists; t.done() }
})

/** A live session under `tmuxName` in another thread, as a delivery's fill leaves it when the dead record's thread was gone. */
function filledIn(sessionId: string, tmuxName: string, threadId: string): void {
  registry.set(sessionId, { ...registry.get(tmuxName)!, sessionId, threadId, deadAt: undefined, createdAt: Date.now() } as SessionInfo)
  registry.setThread(threadId, sessionId)
  threadRegistry.set(threadId, { threadId, topic: 't', threadUrl: `https://x/${threadId}`, respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0, sessionHistory: [] } as any)
  ids.push(sessionId)
}

/** tmux has no session of the name when recovery lists its candidates, and has one from then on: the fill came after the listing. */
function fillAfterListing(): void {
  let listed = false
  _setTmuxForTesting({ exec: (() => { if (listed) return ''; listed = true; throw Object.assign(new Error('tmux'), { status: 1 }) }) as any })
}

const PER_CONVERSATION = hydra(`operator = "op"\n[people.op]\naddresses = ["slack:UOP"]\n[specialists.mx]\nworkdir = "/w"\nkickoff = "k"\nsessions = "per-conversation"\nmax_sessions = 1\n`)

test("auto-recover at boot: a conversation's own session a delivery already filled in a new thread (its old one gone) is reported already live there, and its old record is not revived again", async () => {
  const t = autoRecoverEnv()
  _setHydraConfigForTesting(PER_CONVERSATION)
  try {
    dead('mx_c1-1-000001', 'claude')
    filledIn('mx-new', 'mx_c1-1-000001', 'th-mx-new')
    fillAfterListing()
    await autoRecoverAfterBoot()
    const summary = sent.find(s => s.includes('Fleet recovered'))
    expect(summary).toContain('☑️ [mx_c1-1-000001](https://x/th-mx-new)')
    expect(summary).not.toContain('❌')
    expect(registry.get('mx_c1-1-000001')!.suppressAutoRecover).toBe(true)   // superseded: no later boot revives it in its old thread
  } finally {
    _setHydraConfigForTesting(undefined)
    threadRegistry.delete('th-mx-new')
    t.done()
  }
})

test('auto-recover at boot: a plain worker whose name a session in another thread reuses is recovered as before', async () => {
  const t = autoRecoverEnv()
  try {
    dead('rg-plain', 'claude')
    filledIn('rg-plain-other', 'rg-plain', 'th-rg-plain-other')
    fillAfterListing()
    await autoRecoverAfterBoot()
    expect(sent.find(s => s.includes('Fleet recovered'))).toContain('❌ `rg-plain`')   // its worktree is gone: recoverOne ran
  } finally {
    threadRegistry.delete('th-rg-plain-other')
    t.done()
  }
})

test("auto-recover at boot: a per-conversation specialist's sessions about to be revived count against its max_sessions until each revive settles", async () => {
  const t = autoRecoverEnv()
  _setHydraConfigForTesting(PER_CONVERSATION)
  let release = () => {}
  _setRecoveryDeps({ later: fn => { t.armed.push(fn) }, tryResume: (() => new Promise<never>((_r, reject) => { release = () => reject(new Error('released')) })) as any })
  try {
    dead('mx_c1-1-000001', 'claude')
    delete registry.get('mx_c1-1-000001')!.worktree   // so recoverOne reaches the (held) resume
    t.tmux([])
    expect(placesFree('mx')).toBe(1)
    const recovering = autoRecoverAfterBoot()
    for (let i = 0; i < 100 && !t.lines().some(l => l.includes('to revive')); i++) await Bun.sleep(10)
    // Slack is up beside recovery: a new conversation asks before the revive is done, and waits its turn (before, it took the place).
    expect(placesFree('mx')).toBe(0)
    expect(await deliverToTarget({ perConversation: 'mx', conversation: 'slack:C1:2.000001' }, 'x', { initiator: 't' }))
      .toMatchObject({ ok: false, failure: { kind: 'wait', reason: expect.stringContaining('mx already runs 1 conversation session (max_sessions 1)') } })
    release()
    await recovering.catch(() => {})
    expect(placesFree('mx')).toBe(1)                // settled (here, failed): the place is free again
  } finally {
    _setHydraConfigForTesting(undefined)
    t.done()
  }
})

test("auto-recover at boot: a schedule-named conversation session (its conversation on its record) counts against max_sessions while it is about to be revived", async () => {
  const t = autoRecoverEnv()
  _setHydraConfigForTesting(PER_CONVERSATION)
  let release = () => {}
  _setRecoveryDeps({ later: fn => { t.armed.push(fn) }, tryResume: (() => new Promise<never>((_r, reject) => { release = () => reject(new Error('released')) })) as any })
  try {
    dead('review-w49', 'claude')
    const rec = registry.get('review-w49')!
    delete rec.worktree
    rec.conversation = { specialist: 'mx', id: 'clock:jobs-mx-k' }
    t.tmux([])
    expect(placesFree('mx')).toBe(1)
    const recovering = autoRecoverAfterBoot()
    try {
      for (let i = 0; i < 100 && !t.lines().some(l => l.includes('to revive')); i++) await Bun.sleep(10)
      expect(placesFree('mx')).toBe(0)
    } finally {
      release()   // settled even when an expect fails, so no later test finds a recovery still in progress
      await recovering.catch(() => {})
    }
    expect(placesFree('mx')).toBe(1)
  } finally {
    _setHydraConfigForTesting(undefined)
    t.done()
  }
})

test("auto-recover at boot: a named conversation session already live elsewhere is found by its conversation, whatever name it runs under now", async () => {
  const t = autoRecoverEnv()
  _setHydraConfigForTesting(PER_CONVERSATION)
  try {
    dead('review-w50', 'claude')
    registry.get('review-w50')!.conversation = { specialist: 'mx', id: 'clock:jobs-mx-j' }
    filledIn('mx-named-new', 'review-w50', 'th-mx-named-new')
    registry.get('mx-named-new')!.tmuxName = 'review-w50-2'
    fillAfterListing()
    await autoRecoverAfterBoot()
    const summary = sent.find(s => s.includes('Fleet recovered'))
    expect(summary).toContain('☑️ [review-w50](https://x/th-mx-named-new)')
    expect(registry.get('review-w50')!.suppressAutoRecover).toBe(true)
  } finally {
    _setHydraConfigForTesting(undefined)
    threadRegistry.delete('th-mx-named-new')
    t.done()
  }
})

test('auto-recover at boot: a session nobody had used for over a day when hydra stopped is left dead and listed, not revived; the outage itself does not count', async () => {
  const t = autoRecoverEnv()
  try {
    const H = 3_600_000
    dead('rg-recent', 'claude')
    dead('rg-stale', 'claude', Date.now() - 25 * H)
    await autoRecoverAfterBoot()
    expect(t.lines()).toEqual(['daemon: auto-recover: 1 dead session(s) to revive; 1 left dead, idle over a day\n'])
    const summary = sent.find(s => s.includes('Fleet recovered'))!
    expect(summary).toContain('💤 Not revived, idle over 24 h before hydra stopped. `recover idle` brings them back, `recover <name>` one:')
    expect(summary).toContain('• `rg-stale` (idle 25 h)')
    expect(registry.get('rg-stale')?.deadAt).toBeTruthy()
    // The next boot leaves it without listing it again.
    sent.length = 0
    const logged = t.lines().length
    await autoRecoverAfterBoot(0, new Set(['rg-stale']))
    expect(t.lines()).toHaveLength(logged)
    expect(sent).toEqual([])
    // Off for two days: a session used an hour before the daemon's last heartbeat is still revived.
    sent.length = 0
    dead('rg-before-outage', 'claude', Date.now() - 49 * H)
    await autoRecoverAfterBoot(48 * H, new Set(['rg-before-outage']), Date.now() - 48 * H)
    expect(t.lines().at(-1)).toBe('daemon: auto-recover: 1 dead session(s) to revive\n')
  } finally { t.done() }
})

test('auto-recover at boot: when every dead session is idle, nothing is revived and the summary still lists them', async () => {
  const t = autoRecoverEnv()
  try {
    dead('rg-only-stale', 'claude', Date.now() - 30 * 3_600_000)
    await autoRecoverAfterBoot()
    expect(t.lines()).toEqual(['daemon: auto-recover: 0 dead session(s) to revive; 1 left dead, idle over a day\n'])
    const summary = sent.find(s => s.includes('nothing revived'))!
    expect(summary).toStartWith('💤 **Boot recovery: nothing revived**')
    expect(summary).not.toContain('Fleet recovered')
    expect(summary).toContain('• `rg-only-stale` (idle 30 h)')
  } finally { t.done() }
})

test("auto-recover at boot: a specialist's session comes back however long it was idle", async () => {
  const t = autoRecoverEnv()
  const file = join(STATE_DIR, 'specialists.json')
  try {
    dead('rg-sp', 'claude', Date.now() - 72 * 3_600_000)
    writeFileSync(file, JSON.stringify({ recon: { threadId: 'th-rg-sp' } }))
    _reloadSpecialists()
    await autoRecoverAfterBoot()
    expect(t.lines()).toEqual(['daemon: auto-recover: 1 dead session(s) to revive\n'])
  } finally { rmSync(file, { force: true }); _reloadSpecialists(); t.done() }
})

test('auto-recover at boot: a list of idle sessions that could not be sent is not marked, so the next boot lists them again', async () => {
  const t = autoRecoverEnv()
  try {
    dead('rg-unsent', 'claude', Date.now() - 30 * 3_600_000)
    ;(gateway as any).send = async () => { throw new Error('discord down') }
    await autoRecoverAfterBoot()
    expect(registry.get('rg-unsent')?.leftIdle).toBeUndefined()
    ;(gateway as any).send = async (c: string, text: string) => { sent.push(text); return { id: 'x', channelId: c } }
    await autoRecoverAfterBoot(0, new Set(['rg-unsent']))
    expect(sent.find(s => s.includes('nothing revived'))).toContain('• `rg-unsent` (idle 30 h)')
    expect(registry.get('rg-unsent')?.leftIdle).toBe(true)
  } finally { t.done() }
})

test('auto-recover at boot: a revive does not restart the idle clock; a session revived 23 h idle and booted again 2 h later is left dead', async () => {
  const t = autoRecoverEnv()
  try {
    const H = 3_600_000
    dead('rg-loop', 'claude', Date.now() - 23 * H)   // a thread recorded before lastHeard: judged by the session's own clock
    await autoRecoverAfterBoot()
    expect(t.lines().at(-1)).toBe('daemon: auto-recover: 1 dead session(s) to revive\n')
    registry.get('rg-loop')!.lastActive = Date.now()   // what the revive's start (and its fetch_messages) does
    await autoRecoverAfterBoot(0, new Set(['rg-loop']), Date.now() + 2 * H)
    expect(t.lines().at(-1)).toBe('daemon: auto-recover: 0 dead session(s) to revive; 1 left dead, idle over a day\n')
    // A message to the thread is use: heard an hour ago, the session's own clock a week old, it comes back.
    dead('rg-heard', 'claude', Date.now() - 168 * H)
    threadRegistry.get('th-rg-heard')!.lastHeard = Date.now() - H
    await autoRecoverAfterBoot(0, new Set(['rg-heard']))
    expect(t.lines().at(-1)).toBe('daemon: auto-recover: 1 dead session(s) to revive\n')
  } finally { t.done() }
})

test("auto-recover at boot: a thread something outside the session holds (bound conversations) comes back however long it was idle", async () => {
  const t = autoRecoverEnv()
  const off = addThreadHolder(id => id === 'th-rg-held')
  try {
    dead('rg-held', 'claude', Date.now() - 72 * 3_600_000)
    await autoRecoverAfterBoot()
    expect(t.lines()).toEqual(['daemon: auto-recover: 1 dead session(s) to revive\n'])
  } finally { off(); t.done() }
})

test("a record left dead as idle is no boot candidate, so the daemon's outage report is not held back for a summary that will not come", async () => {
  const t = autoRecoverEnv()
  try {
    dead('rg-gap', 'claude', Date.now() - 30 * 3_600_000)
    expect(bootRecoveryCandidate(registry.get('rg-gap')!)).toBe(true)
    await autoRecoverAfterBoot()
    expect(bootRecoveryCandidate(registry.get('rg-gap')!)).toBe(false)
    expect([...registry.values()].some(bootRecoveryCandidate)).toBe(false)
  } finally { t.done() }
})

test('manual recover: a bare `recover` leaves sessions left dead as idle and lists them; `recover idle` takes only them, `recover <name>` one', async () => {
  const msg = { channelId: 'ch', id: 'm1' } as any
  dead('rg-idle-a', 'claude')
  registry.get('rg-idle-a')!.leftIdle = true
  await handleRecoverIntercept(msg)
  expect(sent).toEqual(['No dead sessions to recover.\n💤 1 left dead as idle at a boot, not revived by a bare `recover`: `rg-idle-a`. `recover idle` brings them back, `recover <name>` one.'])
  sent.length = 0
  await handleRecoverIntercept(msg, 'all')
  expect(sent[0]).toStartWith('No dead sessions to recover.')
  sent.length = 0
  dead('rg-crashed-b', 'claude')
  await handleRecoverIntercept(msg, 'idle')
  expect(sent[0]).toBe('Recovering 1 session(s)...')   // only rg-idle-a; no list of what it left out
  sent.length = 0
  await handleRecoverIntercept(msg, 'rg-idle-a')
  expect(sent[0]).toStartWith('Recovering 1 session(s)...')
})
test("auto-recover at boot: a watched PR's thread comes back however long its session was idle, and not once the watch is gone", async () => {
  const t = autoRecoverEnv()
  const off = addThreadHolder(watchedThread)   // as daemon.ts adds it
  try {
    dead('rg-pr', 'claude', Date.now() - 72 * 3_600_000)
    _setWatchForTesting({ prUrl: 'https://github.com/o/r/pull/1', to: 'th-rg-pr' } as WatchEntry)
    expect(threadHeld('th-rg-pr')).toBe(true)
    unwatchThread('th-rg-pr')
    expect(threadHeld('th-rg-pr')).toBe(false)
    _setWatchForTesting({ prUrl: 'https://github.com/o/r/pull/1', to: 'th-rg-pr' } as WatchEntry)
    await autoRecoverAfterBoot()
    expect(t.lines()).toEqual(['daemon: auto-recover: 1 dead session(s) to revive\n'])
  } finally { unwatchThread('th-rg-pr'); off(); t.done() }
})

test("auto-recover at boot: a conversation's session left dead as idle takes no place against max_sessions; the one being revived does", async () => {
  const t = autoRecoverEnv()
  _setHydraConfigForTesting(hydra(`operator = "op"\n[people.op]\naddresses = ["slack:UOP"]\n[specialists.mx]\nworkdir = "/w"\nkickoff = "k"\nsessions = "per-conversation"\nmax_sessions = 2\n`))
  let release = () => {}
  _setRecoveryDeps({ later: fn => { t.armed.push(fn) }, tryResume: (() => new Promise<never>((_r, reject) => { release = () => reject(new Error('released')) })) as any })
  try {
    dead('mx_c1-1-000001', 'claude', Date.now() - 30 * 3_600_000)
    dead('mx_c2-1-000001', 'claude')
    delete registry.get('mx_c2-1-000001')!.worktree   // so recoverOne reaches the (held) resume
    t.tmux([])
    const recovering = autoRecoverAfterBoot()
    for (let i = 0; i < 100 && !t.lines().some(l => l.includes('to revive')); i++) await Bun.sleep(10)
    expect(t.lines()).toEqual(['daemon: auto-recover: 1 dead session(s) to revive; 1 left dead, idle over a day\n'])
    expect(placesFree('mx')).toBe(1)
    release()
    await recovering.catch(() => {})
  } finally {
    _setHydraConfigForTesting(undefined)
    t.done()
  }
})
