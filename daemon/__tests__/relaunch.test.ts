// A relaunch (app/relaunch.ts): a session ended and started again in its thread by resume, so it loads its engine's tools afresh.
// Asked by `hydra relaunch <name>` (the gates of a kill), or, after a boot whose tool definitions changed, by the next message to a session
// whose engine keeps the tools it loaded: then silently, and the message goes to the new launch.
import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'fs'
import { join } from 'path'
import { gateway, STATE_DIR } from '../../infra/config.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { fakeAdapter } from './test-harness.js'
import { _resetRecoveryDeps, _setRecoveryDeps } from '../../app/recovery.js'
import { markToolsDue, RELAUNCHED_NOTE, relaunchDue, relaunchInThread, relaunchOnUse, toolsHash, toolsRelaunchDue } from '../../app/relaunch.js'
import { callerRefusal } from '../../app/destroy.js'
import { engines } from '../../sessions/engine-instances.js'
import { deliveredTo, setBeforeDelivery, setDeliveryGate, transport } from '../../sessions/bridge-transport.js'

process.stderr.write = (() => true) as any

const sent: { to: string; text: string }[] = []
/** What each session's engine was handed, in order: which session, the text, and the session_id the message carried. */
const landed: { on: string; text: string; sessionIdMeta?: string; relaunched?: string }[] = []
const saved = { send: gateway.send, rp: registry.persist, tp: threadRegistry.persist }
const made: SessionInfo[] = []
const TOOLS_FILE = join(STATE_DIR, 'tools-served.json')

function mk(name: string, over: Record<string, unknown> = {}): SessionInfo {
  const info = {
    sessionId: `rl-${name}`, tmuxName: name, topic: 't', description: 't', threadId: `rl-thread-${name}`, createdAt: Date.now(), lastActive: Date.now(),
    listening: false, engine: 'claude', sessionType: 'thread_owner', messageCount: 4, verified: true,
    adapter: fakeAdapter({
      toolsFixedAtLaunch: true, liveness: () => 'alive', usage: () => null, stop: async () => ({ status: 'stopped' }),
      turn: () => ({ live: 'idle', activityAt: null, confirmedComplete: false, answer: () => null }),
      deliver: async (s: SessionInfo, msg: { content: string; meta?: Record<string, string> }) => { landed.push({ on: s.sessionId, text: msg.content, sessionIdMeta: msg.meta?.session_id, ...(msg.meta?.relaunched && { relaunched: msg.meta.relaunched }) }); return { status: 'accepted', via: 'fake' } },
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
/** A resume that starts `next` in the old one's thread; `gate` holds it, as a real launch waits for its bridge. */
function resumeAs(next: string, seen: Record<string, unknown>[], gate?: Promise<void>) {
  return (async (dead: Record<string, unknown>) => {
    seen.push(dead)
    const old = registry.get(registry.getByThread(dead.threadId as string) ?? '')
    const info = mk(next, { threadId: dead.threadId, tmuxName: old?.tmuxName ?? next })
    await gate
    return { name: info.tmuxName, sessionId: info.sessionId, threadId: info.threadId, url: '' }
  }) as any
}
const note = (text: string) => ({ type: 'notification', content: text, meta: { chat_id: 'c', message_id: text } })
/** Mark `infos` due as a boot with a changed tools hash does. */
function markDue(...infos: SessionInfo[]): void {
  writeFileSync(TOOLS_FILE, JSON.stringify({ hash: 'an-older-build', relaunch: [] }))
  markToolsDue(infos, 'this-build')
}

beforeEach(() => {
  sent.length = 0; landed.length = 0
  ;(gateway as any).send = async (to: string, text: string) => { sent.push({ to, text }); return { id: `m${sent.length}`, channelId: to } }
  ;(registry as any).persist = () => {}
  ;(threadRegistry as any).persist = () => {}
  setDeliveryGate(() => undefined)
  setBeforeDelivery(relaunchOnUse)
})
afterEach(() => {
  _resetRecoveryDeps()
  setBeforeDelivery(undefined); setDeliveryGate(undefined)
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

describe('a relaunch on use', () => {
  // Guards: a burst of messages relaunching the session once per message, or landing out of order, or on the old launch.
  test('a burst to a due session: one relaunch, every message on the new launch in the order sent, each with its new session id', async () => {
    const parent = mk('rl-bp')
    // The router marks the message to answer on the record it chose, before delivering.
    const s = mk('rl-burst', { parentId: parent.sessionId, originType: 'spawn', lastUserMessageAt: 1234 }); inThread(s)
    const seen: Record<string, unknown>[] = []
    _setRecoveryDeps({ tryResume: resumeAs('rl-burst-2', seen) })
    markDue(s)
    const results = await Promise.all(['one', 'two', 'three'].map(t => transport.deliver(s.sessionId, note(t))))
    expect(results.map(r => r.status)).toEqual(['accepted', 'accepted', 'accepted'])
    expect(seen).toHaveLength(1)
    // Only the message that caused the relaunch says so (its pending wakeup is gone); the ones that waited carry the new id alone.
    expect(landed).toEqual(['one', 'two', 'three'].map((text, i) => ({ on: 'rl-rl-burst-2', text, sessionIdMeta: 'rl-rl-burst-2', ...(i === 0 && { relaunched: RELAUNCHED_NOTE }) })))
    expect(deliveredTo(s.sessionId)).toBe('rl-rl-burst-2')
    expect(registry.get('rl-rl-burst-2')!.lastUserMessageAt).toBe(1234)
    expect(relaunchDue(s.sessionId)).toBe(false)
  })
  // Guards: the relaunch said in the thread and to the parent (the reason line, the ☠️ rename, ⚡ spawned, the new title, "killed by hydra").
  test('is silent when it works: nothing in its thread, nothing to its parent, and the resumed session is told nothing', async () => {
    const parent = mk('rl-sp')
    const s = mk('rl-silent', { parentId: parent.sessionId, originType: 'spawn', respawnCount: 3 }); inThread(s)
    const seen: Record<string, unknown>[] = []
    _setRecoveryDeps({ tryResume: resumeAs('rl-silent-2', seen) })
    markDue(s)
    await transport.deliver(s.sessionId, note('hello'))
    expect(sent).toEqual([])
    expect(seen[0]!.quiet).toBe(true)
    // Its count goes on as it was, so the thread's title (³) does not change.
    expect((seen[0]!.carryOver as { respawnCount?: number }).respawnCount).toBe(3)
    // The only message the new launch gets is the one that caused it: no "This session was restarted" turn of its own.
    expect(landed.map(l => l.text)).toEqual(['hello'])
  })
  // Guards: a message that arrives while the new launch starts, landing before the one that started it, or on the old launch.
  test('a message arriving during the relaunch waits for it, to the old id or the new one, and lands after the first', async () => {
    const s = mk('rl-during'); inThread(s)
    let open!: () => void
    const gate = new Promise<void>(r => { open = r })
    const seen: Record<string, unknown>[] = []
    _setRecoveryDeps({ tryResume: resumeAs('rl-during-2', seen, gate) })
    markDue(s)
    const first = transport.deliver(s.sessionId, note('first'))
    while (!registry.get('rl-rl-during-2')) await new Promise(r => setTimeout(r, 1))
    const second = transport.deliver(s.sessionId, note('second'))
    const third = transport.deliver('rl-rl-during-2', note('third'))
    await new Promise(r => setTimeout(r, 5))
    expect(landed).toEqual([])
    open()
    await Promise.all([first, second, third])
    expect(landed.map(l => [l.on, l.text])).toEqual([['rl-rl-during-2', 'first'], ['rl-rl-during-2', 'second'], ['rl-rl-during-2', 'third']])
    expect(landed.map(l => l.relaunched)).toEqual([RELAUNCHED_NOTE, undefined, undefined])
    expect(seen).toHaveLength(1)
  })
  // Guards: a relaunch over a turn in flight, or over a reply still owed.
  test('a due session that is not quiet gets the message as it is and stays due', async () => {
    const s = mk('rl-busy', { adapter: fakeAdapter({
      toolsFixedAtLaunch: true, liveness: () => 'alive', usage: () => null,
      turn: () => ({ live: 'working', activityAt: null, confirmedComplete: false, answer: () => null }),
      deliver: async (x: SessionInfo, msg: { content: string }) => { landed.push({ on: x.sessionId, text: msg.content }); return { status: 'accepted', via: 'fake' } },
    }) }); inThread(s)
    const seen: Record<string, unknown>[] = []
    _setRecoveryDeps({ tryResume: resumeAs('rl-busy-2', seen) })
    markDue(s)
    await transport.deliver(s.sessionId, note('mid-turn'))
    expect(landed).toEqual([{ on: s.sessionId, text: 'mid-turn' }])
    expect(seen).toEqual([])
    expect(relaunchDue(s.sessionId)).toBe(true)
  })
  // Guards: a failed relaunch that loses the message without a word, or leaves the thread looking alive.
  test('a failed resume is said in the thread and the message is refused with why, not lost in silence', async () => {
    const s = mk('rl-fail'); inThread(s)
    _setRecoveryDeps({ tryResume: (async () => null) as any, doSpawnSession: (async () => { throw new Error('no') }) as any, tryRespawn: (async () => null) as any })
    markDue(s)
    const r = await transport.deliver(s.sessionId, note('lost?'))
    expect(r.status).toBe('rejected')
    expect((r as { reason: string }).reason).toContain("rl-fail was stopped to load hydra's new tools and did not start again")
    expect(landed).toEqual([])
    expect(sent.filter(m => m.to === s.threadId).map(m => m.text).join('\n')).toContain("**rl-fail** was stopped to load hydra's new tools and did not start again")
    expect(relaunchDue(s.sessionId)).toBe(false)
  })
  test('a session not due delivers at once: nothing waits', () => {
    const s = mk('rl-plain')
    expect(relaunchOnUse(s.sessionId, s)).toBeUndefined()
  })
})

describe('a relaunch asked for', () => {
  // Guards: a relaunch read by the parent as a crash.
  test('ends the session and revives its thread; the parent hears killed by hydra, with why', async () => {
    const parent = mk('rl-par')
    const child = mk('rl-kid', { originType: 'spawn', parentId: parent.sessionId, initiator: 'rl-par' }); inThread(child)
    _setRecoveryDeps({ tryResume: (async () => null) as any, doSpawnSession: (async () => { throw new Error('no') }) as any, tryRespawn: (async () => null) as any })
    await relaunchInThread({ tmuxName: child.tmuxName, sessionId: child.sessionId, threadId: child.threadId }, 'relaunched by the operator (hydra relaunch)', 'now')
    expect(sent.filter(m => m.to === parent.threadId).map(m => m.text)[0]).toContain('`rl-kid` killed by hydra — _relaunched by the operator (hydra relaunch)_')
  })
  test('of a session that left its thread does nothing', async () => {
    expect(await relaunchInThread({ tmuxName: 'x', sessionId: 'no-such', threadId: 'no-thread' }, 'r', 'quiet')).toEqual({ ok: false, reason: 'the session was no longer in its thread' })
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

describe('the quiet start a relaunch on use makes', () => {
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
