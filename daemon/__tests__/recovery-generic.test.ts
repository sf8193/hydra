// Pins which dead records the neutral recoverOne cascade may act on: Claude
// yes, Codex no (it would be relaunched as Claude). Manual `recover` and
// boot auto-recover both apply it.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { engines } from '../../sessions/engine-instances.js'
import { handleRecoverIntercept, autoRecoverAfterBoot, _setRecoveryDeps, _resetRecoveryDeps } from '../../app/recovery.js'
import { _setTmuxForTesting, TMUX_HOLD_MS } from '../../infra/tmux.js'
import { removeSpecialist, setSpecialist, withTargetLock } from '../../sessions/specialists.js'
import { deliverToTarget, placesFree } from '../../app/targets.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { hydra } from '../../connectors/slack/__tests__/slack-config.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'

let fake: FakeTmux
let others: SessionInfo[] = []
const ids: string[] = []
const sent: string[] = []
const orig = { send: gateway.send, react: gateway.react }

function dead(sessionId: string, engine: 'claude' | 'codex'): void {
  const info = {
    sessionId, topic: 't', threadId: `th-${sessionId}`, createdAt: 1, lastActive: 1, tmuxName: sessionId,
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

test('manual recover: a dead Codex record is not a candidate; a dead Claude one is', async () => {
  const msg = { channelId: 'ch', id: 'm1' } as any
  dead('rg-codex', 'codex')
  await handleRecoverIntercept(msg, 'rg-none')
  expect(sent).toEqual(['No dead sessions found.'])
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

test('auto-recover at boot: skips a dead Codex record, takes a dead Claude one', async () => {
  const env = { a: process.env.HYDRA_AUTO_RECOVER, s: process.env.SPAWN_CWD }
  process.env.HYDRA_AUTO_RECOVER = '1'
  process.env.SPAWN_CWD = fake.dir
  const lines: string[] = [], write = process.stderr.write
  process.stderr.write = ((l: string) => { lines.push(String(l)); return true }) as any
  const revive = () => lines.filter(l => l.includes('dead session(s) to revive'))
  try {
    dead('rg-auto-codex', 'codex')
    await autoRecoverAfterBoot()
    expect(revive()).toEqual([])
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
      throw Object.assign(new Error('tmux'), slow.includes(args[2]!.replace(/^=/, '')) ? { code: 'ETIMEDOUT' } : { status: 1 })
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
      .toMatchObject({ ok: false, exit: 5, wait: true, reason: expect.stringContaining('mx already runs 1 conversation session (max_sessions 1)') })
    release()
    await recovering.catch(() => {})
    expect(placesFree('mx')).toBe(1)                // settled (here, failed): the place is free again
  } finally {
    _setHydraConfigForTesting(undefined)
    t.done()
  }
})
