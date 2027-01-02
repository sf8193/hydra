// A relaunch (app/relaunch.ts): a session ended and started again in its thread by resume, so it loads its engine's tools afresh.
// Asked by `hydra relaunch <name>` (the gates of a kill), or, after a boot whose tool definitions changed, for a session whose engine keeps the
// tools it loaded: then silently, once it has finished a turn since and been quiet a while; a message meanwhile waits for the new launch.
import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'fs'
import { join } from 'path'
import { gateway, STATE_DIR } from '../../infra/config.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { fakeAdapter } from './test-harness.js'
import { _resetRecoveryDeps, _setRecoveryDeps } from '../../app/recovery.js'
import { _setRelaunchLimitForTesting, markToolsDue, relaunchDue, relaunchInThread, relaunchWaiting, toolsHash, toolsRelaunchDue, toolsRelaunchWait, TOOLS_QUIET_MS, RELAUNCH_LIMIT_MS, WAKEUP_GRACE_MS, type ToolsFacts } from '../../app/relaunch.js'
import * as atomicWrite from '../../infra/atomic-write.js'
import { callerRefusal } from '../../app/destroy.js'
import { engines } from '../../sessions/engine-instances.js'
import { setDeliveryGate, transport } from '../../sessions/bridge-transport.js'
import { heldFor } from '../../sessions/relaunch-hold.js'
import { scanWakeup } from '../../engines/claude-transcript.js'

process.stderr.write = (() => true) as any

const sent: { to: string; text: string }[] = []
/** What each session's engine was handed, in order: which session, the text, and the session_id the message carried. */
const landed: { on: string; text: string; sessionIdMeta?: string }[] = []
const saved = { send: gateway.send, rp: registry.persist, tp: threadRegistry.persist }
const made: SessionInfo[] = []
const TOOLS_FILE = join(STATE_DIR, 'tools-served.json')
/** The boot that marked: by default every session's last turn ended after it, long enough ago. */
const MARKED_AT = 1_000
/** Each session's engine signal, and its pending wakeup, where a test sets one. */
const turns = new Map<string, { live: 'idle' | 'working'; liveSince: number }>()
const wakeups = new Map<string, () => number | 'none' | 'unknown'>()

function mk(name: string, over: Record<string, unknown> = {}): SessionInfo {
  const sessionId = `rl-${name}`
  const info = {
    sessionId, tmuxName: name, topic: 't', description: 't', threadId: `rl-thread-${name}`, createdAt: Date.now(), lastActive: Date.now(),
    listening: false, engine: 'claude', sessionType: 'thread_owner', messageCount: 4, verified: true,
    adapter: fakeAdapter({
      toolsFixedAtLaunch: true, liveness: () => 'alive', usage: () => null, stop: async () => ({ status: 'stopped' }),
      turn: () => ({ ...(turns.get(sessionId) ?? { live: 'idle', liveSince: MARKED_AT + 1 }), activityAt: null, confirmedComplete: false, answer: () => null }),
      pendingWakeup: () => wakeups.get(sessionId)?.() ?? 'none',
      deliver: async (s: SessionInfo, msg: { content: string; meta?: Record<string, string> }) => { landed.push({ on: s.sessionId, text: msg.content, sessionIdMeta: msg.meta?.session_id }); return { status: 'accepted', via: 'fake' } },
    }),
    ...over,
  } as unknown as SessionInfo
  registry.set(info.sessionId, info); registry.setThread(info.threadId, info.sessionId); made.push(info)
  return info
}
function inThread(info: SessionInfo): void {
  threadRegistry.set(info.threadId, { threadId: info.threadId, topic: 't', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0,
    sessionHistory: [{ sessionId: info.sessionId, tmuxName: info.tmuxName, originType: 'spawn', engine: 'claude', startedAt: 1, messageCount: 0, claudeSessionId: `cs-${info.tmuxName}` }] } as any)
}
/** A resume that starts `next` in the old one's thread once `gate` opens: as a real launch does, it holds the thread only at the end of its start. */
function resumeAs(next: string, seen: Record<string, unknown>[], gate?: Promise<void>) {
  return (async (dead: Record<string, unknown>) => {
    seen.push(dead)
    await gate
    const info = mk(next, { threadId: dead.threadId })
    return { name: info.tmuxName, sessionId: info.sessionId, threadId: info.threadId, url: '' }
  }) as any
}
const note = (text: string) => ({ type: 'notification', content: text, meta: { chat_id: 'c', message_id: text } })
/** Mark `infos` due as a boot with a changed tools hash does, at MARKED_AT. */
function markDue(...infos: SessionInfo[]): void {
  writeFileSync(TOOLS_FILE, JSON.stringify({ hash: 'an-older-build', relaunch: [] }))
  markToolsDue(infos, 'this-build', MARKED_AT)
}
const failing = () => _setRecoveryDeps({ tryResume: (async () => null) as any, doSpawnSession: (async () => { throw new Error('no') }) as any, tryRespawn: (async () => null) as any })
const until = async (ok: () => boolean) => { while (!ok()) await new Promise(r => setTimeout(r, 1)) }

beforeEach(() => {
  sent.length = 0; landed.length = 0; turns.clear(); wakeups.clear()
  ;(gateway as any).send = async (to: string, text: string) => { sent.push({ to, text }); return { id: `m${sent.length}`, channelId: to } }
  ;(registry as any).persist = () => {}
  ;(threadRegistry as any).persist = () => {}
  setDeliveryGate(() => undefined)
})
afterEach(() => {
  _resetRecoveryDeps(); _setRelaunchLimitForTesting(undefined)
  setDeliveryGate(undefined)
  Object.assign(gateway, { send: saved.send })
  ;(registry as any).persist = saved.rp; (threadRegistry as any).persist = saved.tp
  for (const s of made.splice(0)) { registry.delete(s.sessionId); registry.deleteThread(s.threadId); threadRegistry.delete(s.threadId) }
  if (existsSync(TOOLS_FILE)) unlinkSync(TOOLS_FILE)
})

describe('which sessions a boot marks due for its tools', () => {
  const live = [{ sessionId: 'a', fixed: true }, { sessionId: 'b', fixed: true }, { sessionId: 'c', fixed: false }]
  // Guards: a session that keeps the reply and set_progress schemas it loaded before a restart, never seeing a new field (act, phase).
  test('another hash marks every live session whose engine keeps the tools it loaded, and no other', () => {
    expect(toolsRelaunchDue({ hash: 'old', relaunch: [] }, 'new', live)).toEqual(['a', 'b'])
  })
  test('the same hash marks none, but those still due when the daemon stopped', () => {
    expect(toolsRelaunchDue({ hash: 'new', relaunch: [] }, 'new', live)).toEqual([])
    expect(toolsRelaunchDue({ hash: 'new', relaunch: ['b', 'c', 'gone'] }, 'new', live)).toEqual(['b'])
  })
  test('a boot with no stored hash cannot tell what its sessions loaded: it marks every one whose engine keeps them', () => {
    expect(toolsRelaunchDue(undefined, 'new', live)).toEqual(['a', 'b'])
  })
  test('the hash is of the tool definitions served, and only Claude keeps the tools it loaded', () => {
    expect(toolsHash()).toMatch(/^[0-9a-f]{64}$/)
    expect(Object.entries(engines).filter(([, e]) => e.toolsFixedAtLaunch).map(([id]) => id)).toEqual(['claude'])
  })
  // Guards: a tools change that ends and starts every live session at boot, four posts in each thread (the operator saw 54 at once).
  test('a boot only marks: nothing is ended, started or posted', () => {
    const s = mk('rl-mark'); inThread(s)
    const seen: Record<string, unknown>[] = []
    _setRecoveryDeps({ tryResume: resumeAs('rl-mark-2', seen) })
    markDue(s)
    expect(relaunchDue(s.sessionId)).toBe(true)
    expect(registry.get(s.sessionId)).toBe(s)
    expect(seen).toEqual([])
    expect(sent).toEqual([])
  })
  // Guards: a full disk at boot stopping the daemon from starting.
  test('a boot that cannot save the marks still marks', () => {
    const s = mk('rl-boot-full')
    writeFileSync(TOOLS_FILE, JSON.stringify({ hash: 'an-older-build', relaunch: [] }))
    const spy = spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation(() => { throw new Error('ENOSPC') })
    try { expect(markToolsDue([s], 'this-build', MARKED_AT)).toEqual(['rl-boot-full']) } finally { spy.mockRestore() }
    expect(relaunchDue(s.sessionId)).toBe(true)
  })
  // Guards: a daemon restart that forgets which sessions still run on old tools.
  test('a restart with marks pending keeps them: stored beside the hash, and read back', () => {
    const s = mk('rl-keep')
    markDue(s)
    expect(JSON.parse(readFileSync(TOOLS_FILE, 'utf8'))).toEqual({ hash: 'this-build', relaunch: [s.sessionId] })
    // The next boot, same build: the stored mark, and only it, comes back.
    const other = mk('rl-keep-other')
    expect(markToolsDue([s, other], 'this-build')).toEqual(['rl-keep'])
    expect(relaunchDue(other.sessionId)).toBe(false)
  })
})

describe('when a due session is relaunched for the tools', () => {
  const NOW = 10_000_000
  const quiet: ToolsFacts = { now: NOW, markedAt: MARKED_AT, live: 'idle', liveSince: NOW - TOOLS_QUIET_MS, busy: false, owes: false, participant: false, queued: 0, handoff: false, refused: false, wakeup: 'none' }
  test('a turn finished since the mark, then the quiet time, and nothing held: now', () => {
    expect(toolsRelaunchWait(quiet)).toBeUndefined()
    expect(toolsRelaunchWait({ ...quiet, wakeup: NOW - WAKEUP_GRACE_MS, budgetDeadline: NOW + RELAUNCH_LIMIT_MS })).toBeUndefined()
  })
  // Guards: a session nobody uses relaunched anyway; one relaunched mid-turn, or the moment its turn ends.
  test('no turn since the mark, a turn in progress, or not yet the quiet time: it waits', () => {
    expect(toolsRelaunchWait({ ...quiet, liveSince: MARKED_AT - 1 })).toBe('no turn finished since it was marked')
    expect(toolsRelaunchWait({ ...quiet, live: 'working' })).toBe('no turn finished since it was marked')
    expect(toolsRelaunchWait({ ...quiet, live: null, liveSince: undefined })).toBe('no turn finished since it was marked')
    expect(toolsRelaunchWait({ ...quiet, liveSince: NOW - TOOLS_QUIET_MS + 1 })).toBe('idle for less than the quiet time')
  })
  // Guards: what a quiet session holds and a relaunch would drop or cut short (the review of the first shape found each).
  test('anything it holds keeps it due', () => {
    expect(toolsRelaunchWait({ ...quiet, busy: true })).toBe('working, blocked or running background work')
    expect(toolsRelaunchWait({ ...quiet, owes: true })).toBe('owes a reply')
    expect(toolsRelaunchWait({ ...quiet, participant: true })).toBe('in a protocol run')
    expect(toolsRelaunchWait({ ...quiet, queued: 1 })).toBe('messages are queued for it')
    expect(toolsRelaunchWait({ ...quiet, handoff: true })).toBe('a handoff is in progress')
    expect(toolsRelaunchWait({ ...quiet, budgetDeadline: NOW - 1 })).toBe('its phase budget is up or nearly')
    expect(toolsRelaunchWait({ ...quiet, budgetDeadline: NOW + RELAUNCH_LIMIT_MS - 1 })).toBe('its phase budget is up or nearly')
    expect(toolsRelaunchWait({ ...quiet, refused: true })).toBe('the delivery gate would refuse a message to it')
    expect(toolsRelaunchWait({ ...quiet, wakeup: NOW + 1 })).toBe('a wakeup it scheduled is pending')
    // Guards: a /loop wakeup lost because it fires a little late (of 125 real ones, a few fired 14 s to minutes after their time).
    expect(toolsRelaunchWait({ ...quiet, wakeup: NOW - WAKEUP_GRACE_MS + 1 })).toBe('a wakeup it scheduled is pending')
    expect(toolsRelaunchWait({ ...quiet, wakeup: 'unknown' })).toBe('whether it has a pending wakeup cannot be read')
  })
})

describe('a relaunch for the tools', () => {
  // Guards: the reason line, the ☠️ rename, ⚡ spawned, the new title, "killed by hydra" to the parent, and the "restarted" turn.
  test('is silent: nothing in its thread, nothing to its parent, and the resumed session is told nothing; its title count stays', async () => {
    const parent = mk('rl-sp')
    const s = mk('rl-silent', { parentId: parent.sessionId, originType: 'spawn', respawnCount: 3 }); inThread(s)
    const seen: Record<string, unknown>[] = []
    _setRecoveryDeps({ tryResume: resumeAs('rl-silent-2', seen) })
    markDue(s)
    await relaunchWaiting()
    await until(() => !heldFor({ threadId: s.threadId }))
    expect(registry.get('rl-rl-silent-2')).toBeDefined()
    expect(sent).toEqual([])
    expect(seen[0]!.quiet).toBe(true)
    expect((seen[0]!.carryOver as { respawnCount?: number }).respawnCount).toBe(3)
    expect(landed).toEqual([])
    expect(relaunchDue(s.sessionId)).toBe(false)
  })
  // Guards: the new launch never learning its new session_id (set_description takes it), or being told it on every message.
  test('its new session_id rides on the next message delivered to it, and only that one', async () => {
    const s = mk('rl-id'); inThread(s)
    _setRecoveryDeps({ tryResume: resumeAs('rl-id-2', []) })
    markDue(s)
    await relaunchWaiting()
    await until(() => !!registry.get('rl-rl-id-2')?.idUntold)
    await transport.deliver('rl-rl-id-2', note('first'))
    await transport.deliver('rl-rl-id-2', note('second'))
    expect(landed).toEqual([{ on: 'rl-rl-id-2', text: 'first', sessionIdMeta: 'rl-rl-id-2' }, { on: 'rl-rl-id-2', text: 'second', sessionIdMeta: undefined }])
  })
  // Guards: a session that is never used relaunched anyway (the operator asked that none be touched).
  test('a session with no turn since it was marked is not touched', async () => {
    const s = mk('rl-unused'); inThread(s)
    turns.set(s.sessionId, { live: 'idle', liveSince: MARKED_AT - 1 })
    const seen: Record<string, unknown>[] = []
    _setRecoveryDeps({ tryResume: resumeAs('rl-unused-2', seen) })
    markDue(s)
    await relaunchWaiting()
    expect(seen).toEqual([])
    expect(registry.get(s.sessionId)).toBe(s)
    expect(relaunchDue(s.sessionId)).toBe(true)
  })
  // Guards: a message (or a wakeup) that came while the worktree was settled, ended with the session.
  test('asks again right before the kill, and something new since keeps it running and due', async () => {
    const s = mk('rl-recheck'); inThread(s)
    let asked = 0
    wakeups.set(s.sessionId, () => ++asked >= 2 ? Date.now() + 3_600_000 : 'none')
    const seen: Record<string, unknown>[] = []
    _setRecoveryDeps({ tryResume: resumeAs('rl-recheck-2', seen) })
    markDue(s)
    const r = await relaunchInThread({ tmuxName: s.tmuxName, sessionId: s.sessionId, threadId: s.threadId }, 't', 'tools')
    expect(r).toEqual({ ok: false, kind: 'busy', reason: 'a wakeup it scheduled is pending' })
    expect(asked).toBe(2)
    expect(registry.get(s.sessionId)).toBe(s)
    expect(seen).toEqual([])
    expect(relaunchDue(s.sessionId)).toBe(true)
  })
  // Guards: a failed relaunch the parent never hears of, or a thread that looks alive.
  test('that fails is said in the thread and to the parent, and the session is no longer due', async () => {
    const parent = mk('rl-fp')
    const s = mk('rl-fail', { parentId: parent.sessionId, originType: 'spawn' }); inThread(s)
    failing()
    markDue(s)
    await relaunchWaiting()
    await until(() => sent.length >= 2)
    expect(sent.find(m => m.to === s.threadId)!.text).toContain("**rl-fail** was stopped to load hydra's new tools and did not start again")
    expect(sent.find(m => m.to === parent.threadId)!.text).toContain("`rl-fail` killed by hydra — _stopped to load hydra's new tools and did not start again")
    expect(relaunchDue(s.sessionId)).toBe(false)
  })
  // Guards: a full disk when a relaunch has ended the session, which threw before the thread and the parent were told.
  test('that fails is said in the thread and to the parent even when the marks cannot be saved', async () => {
    const parent = mk('rl-full-parent'), s = mk('rl-full', { parentId: parent.sessionId, originType: 'spawn' }); inThread(s)
    failing()
    markDue(s)
    const spy = spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation(() => { throw new Error('ENOSPC') })
    try {
      await relaunchWaiting()
      await until(() => sent.length >= 2)
    } finally { spy.mockRestore() }
    expect(sent.find(m => m.to === s.threadId)!.text).toContain('did not start again')
    expect(sent.find(m => m.to === parent.threadId)!.text).toContain('`rl-full` killed by hydra')
    expect(relaunchDue(s.sessionId)).toBe(false)
  })
  // Guards: a message held for a relaunch that failed, sent to main or lost without a word.
  test('that fails refuses the messages that waited, with why', async () => {
    const s = mk('rl-fail-held'); inThread(s)
    let open!: () => void
    const gate = new Promise<void>(r => { open = r })
    _setRecoveryDeps({ tryResume: (async () => { await gate; return null }) as any, doSpawnSession: (async () => { throw new Error('no') }) as any, tryRespawn: (async () => null) as any })
    markDue(s)
    const pass = relaunchWaiting()
    await until(() => !!heldFor({ threadId: s.threadId }))
    const held = heldFor({ threadId: s.threadId })!
    open()
    expect(await held).toContain("rl-fail-held was stopped to load hydra's new tools and did not start again")
    await pass
  })
  // Guards: a send_to_thread that picked the session before the relaunch and delivered after it, queued for a dead session and reported delivered.
  test('a send_to_thread held open across the relaunch lands on the new launch, once', async () => {
    const { executeTool } = await import('../../app/bridge-dispatch.js')
    const s = mk('rl-sent'); inThread(s)
    const from = mk('rl-sender')
    let open!: () => void
    const gate = new Promise<void>(r => { open = r })
    // Held between picking the session and handing it the message: the id it picked is the old launch's.
    let posting = false
    const deliver = transport.deliver.bind(transport)
    const { spyOn } = await import('bun:test')
    const spy = spyOn(transport, 'deliver').mockImplementation((async (id: string, msg: Record<string, unknown>) => {
      if (id === s.sessionId && !posting) { posting = true; await gate }
      return deliver(id, msg)
    }) as any)
    _setRecoveryDeps({ tryResume: resumeAs('rl-sent-2', []) })
    markDue(s)
    const send = executeTool('send_to_thread', { target: s.tmuxName, type: 'progress', text: 'across the relaunch' }, from.sessionId)
    await until(() => posting)
    await relaunchWaiting()
    await until(() => !heldFor({ threadId: s.threadId }) && !!registry.get('rl-rl-sent-2'))
    open()
    expect((await send).isError).toBeFalsy()
    await until(() => landed.length > 0)
    await new Promise(r => setTimeout(r, 10))
    spy.mockRestore()
    expect(landed.filter(l => l.text.includes('across the relaunch')).map(l => l.on)).toEqual(['rl-rl-sent-2'])
  })
  // Guards: a target send (a PR watch's merged-or-closed note, #1313, goes this way) during the relaunch, refused or sent to main.
  test("a target send to its thread during the relaunch, as a PR watch's merged note is, waits and lands on the new launch", async () => {
    const { deliverToTarget } = await import('../../app/targets.js')
    const s = mk('rl-watch', { threadId: '910000000000000001' }); inThread(s)   // a real thread id: anything else names a specialist
    let open!: () => void
    const gate = new Promise<void>(r => { open = r })
    _setRecoveryDeps({ tryResume: resumeAs('rl-watch-2', [], gate) })
    markDue(s)
    const pass = relaunchWaiting()
    await until(() => !registry.get(s.sessionId) && !!heldFor({ threadId: s.threadId }))
    const told = deliverToTarget({ to: s.threadId }, '[PR Watch] merged', { initiator: 'pr-watch', source: 'pr-watch', queue: true })
    await new Promise(r => setTimeout(r, 10))
    expect(landed).toEqual([])
    open()
    await pass
    expect(await told).toMatchObject({ ok: true })
    await until(() => landed.length > 0)
    expect(landed.map(l => l.on)).toEqual(['rl-rl-watch-2'])
  })
  // Guards: a relaunch that starts again a session the operator or its parent is ending.
  test('a session being killed is not relaunched: checked at the start, and again right before the kill', async () => {
    const { killsInProgress } = await import('../../app/lifecycle/kill.js')
    const s = mk('rl-killed'); inThread(s)
    const seen: Record<string, unknown>[] = []
    _setRecoveryDeps({ tryResume: resumeAs('rl-killed-2', seen) })
    markDue(s)
    const ref = { tmuxName: s.tmuxName, sessionId: s.sessionId, threadId: s.threadId }
    killsInProgress.add(s.sessionId)
    try { expect(await relaunchInThread(ref, 't', 'tools')).toEqual({ ok: false, kind: 'not-started', reason: 'it is being killed' }) } finally { killsInProgress.delete(s.sessionId) }
    // A kill that starts while the worktree is settled: the second read of its facts is right before the kill.
    let reads = 0
    wakeups.set(s.sessionId, () => { if (++reads === 2) killsInProgress.add(s.sessionId); return 'none' })
    try { expect(await relaunchInThread(ref, 't', 'tools')).toEqual({ ok: false, kind: 'not-started', reason: 'it is being killed' }) } finally { killsInProgress.delete(s.sessionId) }
    expect(seen).toEqual([])
    expect(registry.get(s.sessionId)).toBe(s)
  })
  // Guards: an ephemeral session on the default idle limit that a relaunch made a lasting one.
  test('an ephemeral session on the default idle limit stays ephemeral', async () => {
    const { DEFAULT_IDLE_TTL_MS } = await import('../../shared/constants.js')
    const s = mk('rl-eph', { ephemeral: true }); inThread(s)
    const seen: Record<string, unknown>[] = []
    _setRecoveryDeps({ tryResume: resumeAs('rl-eph-2', seen) })
    markDue(s)
    await relaunchWaiting()
    expect(seen[0]).toMatchObject({ ephemeral: true, idleTtlMs: DEFAULT_IDLE_TTL_MS })
  })
  // Guards: a silent relaunch whose new launch never connected, which nobody heard of, and whose queued message stays waiting.
  test('whose new launch never connects is a failure, said in the thread and to the parent', async () => {
    const parent = mk('rl-op')
    const s = mk('rl-orphan', { parentId: parent.sessionId, originType: 'spawn' }); inThread(s)
    const resume = resumeAs('rl-orphan-2', [])
    _setRecoveryDeps({
      tryResume: (async (dead: Record<string, unknown>) => {
        await transport.deliver(s.sessionId, note('while-starting'))
        return { ...(await resume(dead)), bridge: 'orphan' }
      }) as any,
    })
    try {
      markDue(s)
      await relaunchWaiting()
      await until(() => sent.length >= 2)
      const said = sent.find(m => m.to === s.threadId)!.text
      expect(said).toContain('was relaunched to load hydra\'s new tools, but its new launch has not connected to hydra')
      expect(said).toContain('1 message sent to it meanwhile was not delivered yet: they will be if it connects.')
      expect(said).not.toContain('did not start again')
      expect(said).toContain('If it has not connected in a few minutes, say `resume` here')
      expect(transport.messageQueues.get('rl-rl-orphan-2')?.map(m => m.content)).toEqual(['while-starting'])
      expect(sent.find(m => m.to === parent.threadId)!.text).toContain('`rl-orphan` killed by hydra')
    } finally {
      transport.messageQueues.delete('rl-rl-orphan-2')
    }
  })
  // Guards: the replies a session owed, cleared by the kill before they could move to the new launch (the review of db22327d, ran).
  test('the replies it owes right before the kill are owed by the new launch', async () => {
    const { bindReplyGuard, notePendingReply, sessionsWithPendingReplies, _resetReplyGuardForTesting } = await import('../../app/reply-guard.js')
    _resetReplyGuardForTesting(); bindReplyGuard()
    const s = mk('rl-owed'); inThread(s)
    // Armed after the last check read it (its third read: the pass, the start, before the kill), as a message that just landed is.
    let reads = 0
    wakeups.set(s.sessionId, () => { if (++reads === 3) notePendingReply(s.sessionId, { chat_id: s.threadId, message_id: 'q1', user: 'op', ts: '2026-12-25T03:00:00Z' }); return 'none' })
    _setRecoveryDeps({ tryResume: resumeAs('rl-owed-2', []) })
    markDue(s)
    await relaunchWaiting()
    await until(() => !heldFor({ threadId: s.threadId }))
    expect(registry.get('rl-rl-owed-2')).toBeDefined()
    expect(sessionsWithPendingReplies().has('rl-owed-2')).toBe(true)
    _resetReplyGuardForTesting()
  })
  // Guards: a throw between queueing its deliveries and moving them, which left the session deaf (the review of db22327d, ran).
  test('that throws after its deliveries were queued drops and counts them, fails, and queues nothing more', async () => {
    const parent = mk('rl-tp')
    const s = mk('rl-throw', { parentId: parent.sessionId, originType: 'spawn' }); inThread(s)
    _setRecoveryDeps({ tryResume: (async () => { await transport.deliver(s.sessionId, note('during')); throw new Error('boom') }) as any })
    markDue(s)
    await relaunchWaiting()
    await until(() => sent.length >= 2)
    expect(sent.find(m => m.to === s.threadId)!.text).toContain('did not start again: boom. 1 message sent to it meanwhile was not delivered')
    expect(sent.find(m => m.to === parent.threadId)!.text).toContain('`rl-throw` killed by hydra')
    // Not queued for ever: a later delivery for it is no longer held back as for a relaunch.
    const s2 = mk('rl-throw', { sessionId: s.sessionId, threadId: s.threadId })
    await transport.deliver(s2.sessionId, note('after'))
    expect(landed.map(l => l.text)).toEqual(['after'])
  })
  // Guards: one hung await in a relaunch holding every message to its thread for ever.
  test('past its time limit, the messages that wait, and those that come while it runs on, are refused with why', async () => {
    const s = mk('rl-slow'); inThread(s)
    let open!: () => void
    const gate = new Promise<void>(r => { open = r })
    _setRecoveryDeps({ tryResume: resumeAs('rl-slow-2', [], gate) })
    _setRelaunchLimitForTesting(20)
    markDue(s)
    const pass = relaunchWaiting()
    await until(() => !!heldFor({ threadId: s.threadId }))
    expect(await heldFor({ threadId: s.threadId })!).toContain('took longer than')
    expect(await heldFor({ threadId: s.threadId })!).toContain('This message was not delivered: send it again')
    await pass
    expect(await heldFor({ threadId: s.threadId })!).toContain('took longer than')
    open()
    await until(() => !heldFor({ threadId: s.threadId }))
    expect(registry.get('rl-rl-slow-2')).toBeDefined()
  })
  // Guards: a saveServed write failure (e.g. ENOSPC) after a silent resume skipping holdsUntold on the new session.
  test('a saveServed error after resume still marks holdsUntold on a session with active holds', async () => {
    const { spyOn } = await import('bun:test')
    const atomicWrite = await import('../../infra/atomic-write.js')
    const s = mk('rl-hold-err'); inThread(s)
    threadRegistry.get(s.threadId)!.holds = [{ id: 'h-1', dont: 'wait', until: 'done', by: 'you', setAt: 1, setBy: 'rl-hold-err' }]
    _setRecoveryDeps({ tryResume: resumeAs('rl-hold-err-2', []) })
    markDue(s)
    const spy = spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementationOnce(() => { throw new Error('ENOSPC') })
    try {
      const r = await relaunchInThread({ tmuxName: s.tmuxName, sessionId: s.sessionId, threadId: s.threadId }, 't', 'tools')
      expect(r.ok).toBe(true)
      expect(registry.get('rl-rl-hold-err-2')?.holdsUntold).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('a pending ScheduleWakeup, read from a Claude transcript', () => {
  const use = (id: string, ts: string, input: Record<string, unknown>) => JSON.stringify({ type: 'assistant', timestamp: ts, message: { content: [{ type: 'tool_use', id, name: 'ScheduleWakeup', input }] } })
  const result = (id: string, ts: string, content: string) => JSON.stringify({ type: 'user', timestamp: ts, message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } })
  const at = (iso: string) => Date.parse(iso)
  // Guards: a relaunch that drops a /loop's wakeup (it does not survive one: WAKEUP-B, set before a relaunch, never fired).
  test("the last call's result says when: its time plus the seconds it gives", () => {
    expect(scanWakeup([use('a', '2026-12-25T02:40:35Z', { delaySeconds: 150 }), result('a', '2026-12-25T02:40:36Z', 'Next wakeup scheduled for 18:44:00 (in 204s). If you owe the user a status update this tick, write it now')]))
      .toBe(at('2026-12-25T02:40:36Z') + 204_000)
  })
  test('a later stop leaves none; no call at all is undefined', () => {
    expect(scanWakeup([use('a', '2026-12-25T02:40:35Z', { delaySeconds: 150 }), result('a', '2026-12-25T02:40:36Z', 'Next wakeup scheduled for 18:44:00 (in 204s).'),
      use('b', '2026-12-25T02:41:00Z', { stop: true }), result('b', '2026-12-25T02:41:00Z', 'Cancelled the pending wakeup.')])).toBe('none')
    expect(scanWakeup([JSON.stringify({ type: 'user', timestamp: '2026-12-25T02:41:00Z', message: { content: 'hello' } })])).toBeUndefined()
  })
  test('a call whose result is not written yet is pending at its delay, rounded up a minute', () => {
    expect(scanWakeup([use('a', '2026-12-25T02:40:35Z', { delaySeconds: 150 })])).toBe(at('2026-12-25T02:40:35Z') + 150_000 + 60_000)
  })
})

describe('a relaunch asked for', () => {
  // Guards: `hydra relaunch` of a session with no bridge (Codex, agy) that queued a message for the new launch and never drained it
  // (the review of db22327d, ran): only a relaunch for the tools forwards; this one delivers as main does.
  test('of a session with no bridge: a message just before its kill reaches it as on main', async () => {
    const s = mk('rl-codex', { engine: 'codex' }); inThread(s)
    let during: Promise<unknown> | undefined
    ;(s.adapter as any).stop = async () => { during ??= transport.deliver(s.sessionId, note('before the kill')); await during; return { status: 'stopped' } }
    _setRecoveryDeps({ tryResume: resumeAs('rl-codex-2', []) })
    await relaunchInThread({ tmuxName: s.tmuxName, sessionId: s.sessionId, threadId: s.threadId }, 'relaunched by the operator (hydra relaunch)', 'now')
    expect(await during).toMatchObject({ status: 'accepted', via: 'fake' })
    expect(landed).toEqual([{ on: s.sessionId, text: 'before the kill', sessionIdMeta: undefined }])
  })
  // Guards: a relaunch read by the parent as a crash.
  test('ends the session and revives its thread; the parent hears killed by hydra, with why', async () => {
    const parent = mk('rl-par')
    const child = mk('rl-kid', { originType: 'spawn', parentId: parent.sessionId, initiator: 'rl-par' }); inThread(child)
    _setRecoveryDeps({ tryResume: (async () => null) as any, doSpawnSession: (async () => { throw new Error('no') }) as any, tryRespawn: (async () => null) as any })
    await relaunchInThread({ tmuxName: child.tmuxName, sessionId: child.sessionId, threadId: child.threadId }, 'relaunched by the operator (hydra relaunch)', 'now')
    expect(sent.filter(m => m.to === parent.threadId).map(m => m.text)[0]).toContain('`rl-kid` killed by hydra — _relaunched by the operator (hydra relaunch)_')
  })
  test('of a session that left its thread does nothing', async () => {
    expect(await relaunchInThread({ tmuxName: 'x', sessionId: 'no-such', threadId: 'no-thread' }, 'r', 'quiet')).toEqual({ ok: false, kind: 'not-started', reason: 'the session was no longer in its thread' })
  })
  // Guards: reportTools keeping its single thread line (with dropped count) and not double-posting on UnconfirmedStopError.
  test('whose new launch throws UnconfirmedStopError posts one reportTools thread line, notifies parent, skips duplicate DM, and clears due', async () => {
    const { spyOn } = await import('bun:test')
    const { UnconfirmedStopError } = await import('../../engines/engine-adapter.js')
    const { LOCAL_HOST } = await import('../../shared/host-protocol.js')
    const access = await import('../../sessions/access.js')
    const notifySpy = spyOn(access, 'notifyOperator').mockResolvedValue(true)
    const parent = mk('rl-up')
    const s = mk('rl-unstop', { parentId: parent.sessionId, originType: 'spawn' }); inThread(s)
    _setRecoveryDeps({
      tryResume: (async () => null) as any,
      doSpawnSession: (async () => { throw new UnconfirmedStopError('fork stop failed', { tmuxName: 'rl-stuck', host: LOCAL_HOST }) }) as any,
    })
    try {
      markDue(s)
      await relaunchWaiting()
      await until(() => sent.some(m => m.to === parent.threadId))
      expect(sent.filter(m => m.to === s.threadId)).toHaveLength(1)
      expect(sent.find(m => m.to === s.threadId)!.text).toContain("tmux kill-session -t '=rl-stuck:'")
      expect(sent.find(m => m.to === s.threadId)!.text).toContain('did not start again')
      expect(sent.find(m => m.to === parent.threadId)!.text).toContain('`rl-unstop` killed by hydra')
      expect(notifySpy).not.toHaveBeenCalled()
      expect(relaunchDue(s.sessionId)).toBe(false)
    } finally {
      notifySpy.mockRestore()
    }
  })
  // Guards: a session relaunching one it did not spawn, which a kill would refuse.
  test('by a session answers to the gates of a kill: only one it spawned, never itself', () => {
    const parent = mk('rl-p2')
    const child = mk('rl-k2', { parentId: parent.sessionId })
    const other = mk('rl-o2')
    expect(callerRefusal(parent, child, 'relaunch')).toBeUndefined()
    expect(callerRefusal(other, child, 'relaunch')).toBe('cannot relaunch rl-k2 — you can only relaunch sessions you spawned')
    expect(callerRefusal(child, child, 'relaunch')).toBe('cannot relaunch rl-k2 — you can only relaunch sessions you spawned')
  })
})

describe('the quiet start a relaunch for the tools makes', () => {
  // Guards: the "This session was restarted… Orient yourself" turn an idle session took after each relaunch (re-reading threads, Slack, PRs).
  test('a quiet resume is told nothing; a resume that is not quiet is told it restarted', async () => {
    const { spyOn } = await import('bun:test')
    const spawn = await import('../../app/lifecycle/spawn.js')
    const { tryResume } = await import('../../app/lifecycle/revive.js')
    const told: unknown[] = []
    const asked: Record<string, unknown>[] = []
    const spies = [
      spyOn(spawn, 'doSpawnSession').mockImplementation((async (_t: string, _c: unknown, _m: unknown, o: Record<string, unknown>) => { asked.push(o); return { name: 'q', sessionId: 'q2', threadId: 'qt', url: '' } }) as any),
      spyOn(transport, 'has').mockImplementation((() => true) as any),
      spyOn(transport, 'sendOrQueue').mockImplementation(((_id: string, m: unknown) => { told.push(m) }) as any),
    ]
    try {
      await tryResume({ topic: 'x', threadId: 'qt', claudeSessionId: 'c1', quiet: true, phaseBudgetMs: 60_000 })
      expect(told).toEqual([])
      expect(asked[0]).toMatchObject({ quiet: true, phaseBudgetMs: 60_000 })
      await tryResume({ topic: 'x', threadId: 'qt', claudeSessionId: 'c1' })
      expect(told).toHaveLength(1)
    } finally { for (const s of spies) s.mockRestore() }
  })
  // Guards: the "⚡ spawned" line and the new title a relaunch posted in the thread.
  test('a quiet start posts no spawn line and does not repaint the thread', async () => {
    const { recordAndAnnounceSpawn } = await import('../../app/lifecycle/spawn-stages.js')
    const s = mk('rl-quiet-start')
    const announce = (quiet: boolean) => recordAndAnnounceSpawn({
      sessionId: s.sessionId, tmuxName: s.tmuxName, topic: 't', engine: 'claude', adapter: s.adapter,
      launched: { provider: 'claude', model: 'claude-x', identity: { claudeSessionId: 'c-q' } } as any, url: '',
      originType: 'spawn', isJoin: false, armFirstReply: false,
      thread: { threadId: s.threadId, hydraMadeThread: false, ownerSpawnsInto: false, respawnCount: 3, resumeCount: 0 },
      carry: { actingRecords: [] } as any, opts: { existingThreadId: s.threadId, ...(quiet && { quiet: true }) },
    })
    announce(true)
    await new Promise(r => setTimeout(r, 5))
    expect(sent).toEqual([])
    announce(false)
    await new Promise(r => setTimeout(r, 5))
    expect(sent.map(m => m.text).join('\n')).toContain('spawned')
  })
})
