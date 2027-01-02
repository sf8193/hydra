// An ephemeral session that posts [done] ends only once it has read every message written to it (app/ephemeral-done.ts),
// and a message for a specialist whose session is ending goes to the next session at once (ensureSpecialist).
//
// The race this pins: a woken session is sent the resume notice and the message that woke it a moment apart. It answers the
// notice with [done] while its engine still holds the message, which it is handed only after that tool call. A kill on a timer
// from the [done] post ended the session before it answered.
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { gateway } from '../../infra/config.js'
import * as access from '../../sessions/access.js'
import { _setRecoveryDeps, _resetRecoveryDeps, reviveDeps } from '../../app/recovery.js'
import { _resetBackoff } from '../../infra/recovery-backoff.js'
import { removeSpecialist, setSpecialist } from '../../sessions/specialists.js'
import { deliverToTarget } from '../../app/targets.js'
import { killsInProgress, killTiming, untilKilled } from '../../app/session-lifecycle.js'
import { __test as bridgeServerTest } from '../../app/bridge-server.js'
import { checkDoneEnd, decideDoneEnd, endOnDone, DONE_CAP_MS, DONE_GRACE_MS, DONE_POLL_MS, _endingForTesting } from '../../app/ephemeral-done.js'
import { clearIdleLimit, resumeIdleLimit, touchIdleLimit, _idleTimersForTesting } from '../../sessions/idle-limit.js'
import { fakeAdapter } from './test-harness.js'
import { _setDaemonStartedAtForTesting } from '../../sessions/occupancy.js'
import './arm-gate.js'

const logged: string[] = []
process.stderr.write = ((line: string) => { logged.push(String(line)); return true }) as any

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
let n = 0
const sessions: string[] = []
const threads: string[] = []
const names: string[] = []
const real = { threadExists: reviveDeps.threadExists, send: gateway.send, rp: registry.persist, tp: threadRegistry.persist }
let spawns: any[][] = []
let stopped: string[] = []
let spies: { mockRestore(): void }[] = []

type Live = { live: 'working' | 'idle' | null; liveSince?: number }

/** A session in `threadId`, bridged; its turn reads `turn` (live state and since when); a stop is recorded. */
function occupy(threadId: string, o: { ephemeral?: boolean; turn?: Live; connected?: boolean; createdAt?: number; tmuxName?: string } = {}): { info: SessionInfo; turn: Live; written: string[] } {
  const sessionId = `ed-sess-${++n}`
  const turn: Live = o.turn ?? { live: null }
  const written: string[] = []
  const info = {
    sessionId, tmuxName: o.tmuxName ?? `ed-${n}`, topic: 't', threadId, createdAt: o.createdAt ?? Date.now() - 600_000, lastActive: 1, listening: false,
    engine: 'claude', sessionType: 'thread_owner', ...(o.ephemeral && { ephemeral: true }),
    adapter: fakeAdapter({
      liveness: () => 'alive', usage: () => null,
      stop: async (i: SessionInfo) => { stopped.push(i.sessionId); return { status: 'stopped' } },
      turn: () => ({ activityAt: null, confirmedComplete: false, answer: () => null, live: turn.live, backgroundWork: false, liveSince: turn.liveSince }),
    }),
  } as unknown as SessionInfo
  registry.set(sessionId, info)
  registry.setThread(threadId, sessionId)
  if (o.connected ?? true) transport.bridges.set(sessionId, { sessionId, socket: { destroyed: false, write: (line: string) => { written.push(line); return true } } } as any)
  sessions.push(sessionId); threads.push(threadId)
  return { info, turn, written }
}

function stubSpawn() {
  const spawn = async (...args: any[]) => {
    spawns.push(args)
    const threadId = args[3]?.existingThreadId ?? `ed-new-thread-${++n}`
    const { info } = occupy(threadId, { tmuxName: args[3]?.name, connected: false, createdAt: Date.now() })
    return { name: info.tmuxName, sessionId: info.sessionId, threadId, url: '' }
  }
  _setRecoveryDeps({
    doSpawnSession: spawn as any, tryResume: async () => null,
    tryRespawn: ((threadId: string, topic: string, from: string, model: string, extra: any) => spawn(topic, undefined, undefined, { ...extra, existingThreadId: threadId, resurrectFrom: from, model })) as any,
  })
}

const specialist = (threadId: string) => {
  const name = `edspec${++n}`
  names.push(name)
  setSpecialist(name, { threadId, channel: 'chan-ed', kickoff: 'be the specialist', idle: '2h' })
  return name
}

/** The session posts `text` to its thread with the reply tool, as its bridge would; returns any DONE_POLL_MS callback it registered. */
async function post(info: SessionInfo, text: string): Promise<(() => void) | undefined> {
  const real = globalThis.setInterval
  let poll: (() => void) | undefined
  const spy = spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
    if (ms === DONE_POLL_MS) poll = fn
    return real(fn, ms, ...(args as []))
  }) as typeof setInterval)
  try {
    const conn = { sessionId: info.sessionId, socket: { destroyed: false, write: () => true } } as any
    bridgeServerTest!.handleBridgeMessage(conn, JSON.stringify({ type: 'tool_call', id: `tc-${++n}`, name: 'reply', args: { chat_id: info.threadId, text } }))
    await sleep(50)   // the reply's hooks run after the tool's promise
    return poll
  } finally {
    spy.mockRestore()
  }
}

beforeEach(() => {
  spawns = []; stopped = []
  reviveDeps.threadExists = async () => true
  stubSpawn(); _setDaemonStartedAtForTesting(0)
  ;(gateway as any).send = async () => ({ id: `m-${++n}` })
  ;(registry as any).persist = () => {}
  ;(threadRegistry as any).persist = () => {}
  // The reply tool posts only to an allowed channel: every thread here is one.
  spies = [spyOn(gateway, 'fetchChannel').mockImplementation((async (id: string) => ({ id, isThread: true, isDM: false, parentId: 'p' })) as any), spyOn(access, 'channelPolicy').mockImplementation((() => ({ allowed: true })) as any)]
})
afterEach(() => {
  setSystemTime()
  for (const s of spies.splice(0)) s.mockRestore()
  _setDaemonStartedAtForTesting(undefined)
  _resetRecoveryDeps(); _resetBackoff()
  reviveDeps.threadExists = real.threadExists
  ;(gateway as any).send = real.send; (registry as any).persist = real.rp; (threadRegistry as any).persist = real.tp
  for (const s of sessions.splice(0)) { clearIdleLimit(s); transport.disconnect(s); transport.messageQueues.delete(s); registry.delete(s); transport.bridges.delete(s); killsInProgress.delete(s) }
  for (const t of threads.splice(0)) { registry.deleteThread(t); threadRegistry.threads.delete(t) }
  for (const name of names.splice(0)) removeSpecialist(name)
})

describe('decideDoneEnd: [done] ends a session only after its turn is over and every message written to it is read', () => {
  const doneAt = 1_000_000
  const at = (o: { live: 'working' | 'idle' | 'blocked' | null; liveSince?: number; backgroundWork?: boolean; lastWrittenAt?: number; queued?: number; now: number }) =>
    decideDoneEnd({ turn: { live: o.live, liveSince: o.liveSince, backgroundWork: o.backgroundWork ?? false }, doneAt, lastWrittenAt: o.lastWrittenAt ?? 0, queued: o.queued ?? 0, now: o.now })

  test('still in its turn (it may be reading a message queued behind the one it answered): wait, however long since the post', () => {
    expect(at({ live: 'working', liveSince: doneAt - 500, now: doneAt + 60_000 })).toBe('wait')
    expect(at({ live: 'blocked', liveSince: doneAt + 10, now: doneAt + 60_000 })).toBe('wait')
  })
  test('idle from before the post (a stale status), or idle for less than the grace (a queued message may start the next turn): wait', () => {
    expect(at({ live: 'idle', liveSince: doneAt - 1, now: doneAt + 60_000 })).toBe('wait')
    expect(at({ live: 'idle', liveSince: doneAt + 100, now: doneAt + 100 + DONE_GRACE_MS - 1 })).toBe('wait')
  })
  test('idle since after the post, for the grace: end', () => {
    expect(at({ live: 'idle', liveSince: doneAt + 100, now: doneAt + 100 + DONE_GRACE_MS })).toBe('end')
    expect(at({ live: null, backgroundWork: true, liveSince: doneAt + 100, now: doneAt + 100 + DONE_GRACE_MS })).toBe('end')
  })
  test('a message written after the idle began: wait for the idle after it', () => {
    expect(at({ live: 'idle', liveSince: doneAt + 100, lastWrittenAt: doneAt + 5_000, now: doneAt + 60_000 })).toBe('wait')
    expect(at({ live: 'idle', liveSince: doneAt + 6_000, lastWrittenAt: doneAt + 5_000, now: doneAt + 6_000 + DONE_GRACE_MS })).toBe('end')
  })
  test('an engine that cannot say whether it is idle: the grace after the post and after the last message', () => {
    expect(at({ live: null, now: doneAt + DONE_GRACE_MS - 1 })).toBe('wait')
    expect(at({ live: null, now: doneAt + DONE_GRACE_MS })).toBe('end')
    expect(at({ live: null, lastWrittenAt: doneAt + 1_000, now: doneAt + 1_000 + DONE_GRACE_MS - 1 })).toBe('wait')
    expect(decideDoneEnd({ turn: undefined, doneAt, lastWrittenAt: 0, queued: 0, now: doneAt + DONE_GRACE_MS })).toBe('end')
  })
  test('an engine that says idle but not since when: the grace after the post and after the last message; working: wait', () => {
    expect(at({ live: 'idle', now: doneAt + DONE_GRACE_MS - 1 })).toBe('wait')
    expect(at({ live: 'idle', now: doneAt + DONE_GRACE_MS })).toBe('end')
    expect(at({ live: 'idle', lastWrittenAt: doneAt + 1_000, now: doneAt + 1_000 + DONE_GRACE_MS - 1 })).toBe('wait')
    expect(at({ live: 'working', now: doneAt + 60_000 })).toBe('wait')
  })
  test('a message queued for it and not yet written: wait, however long it has been idle; at the cap: end', () => {
    expect(at({ live: 'idle', liveSince: doneAt + 100, queued: 1, now: doneAt + 60_000 })).toBe('wait')
    expect(at({ live: null, queued: 1, now: doneAt + 60_000 })).toBe('wait')
    expect(at({ live: 'idle', liveSince: doneAt + 100, queued: 1, now: doneAt + DONE_CAP_MS })).toBe('end')
  })
  test('bounded: a turn that never ends still ends DONE_CAP_MS after the post', () => {
    expect(at({ live: 'working', liveSince: doneAt, now: doneAt + DONE_CAP_MS })).toBe('end')
  })
})

describe('a delivery to an idle ephemeral specialist is answered before the session ends on [done]', () => {
  test('the session posts [done] while the message that woke it is still queued in its turn: it is not killed until that turn ends', async () => {
    let t = Date.now()
    setSystemTime(t)
    const { info, turn, written } = occupy('ed-thread-wake', { ephemeral: true, turn: { live: 'working', liveSince: t } })
    const name = specialist('ed-thread-wake')
    // The waking message lands on the woken session, right behind its resume notice.
    expect(await deliverToTarget({ to: name }, 'please post this note', { initiator: 'tester' })).toMatchObject({ ok: true, sessionId: info.sessionId })
    expect(written.some(l => l.includes('please post this note'))).toBe(true)
    // It answers the notice alone with [done]; its turn goes on (the message is handed to it after the tool call).
    const poll = await post(info, 'Restarted. Nothing new.\n[done]')
    expect(poll).toBeDefined()
    expect(_endingForTesting().has(info.sessionId)).toBe(true)
    t += DONE_GRACE_MS + DONE_POLL_MS
    setSystemTime(t)
    poll!()
    expect(stopped).not.toContain(info.sessionId)
    expect(registry.get(info.sessionId)).toBeDefined()
    // It answers the message and its turn ends: wait the full grace before ending.
    turn.live = 'idle'; turn.liveSince = t
    t += DONE_GRACE_MS - 1
    setSystemTime(t)
    poll!()
    expect(stopped).not.toContain(info.sessionId)
    t += 1
    setSystemTime(t)
    poll!()
    expect(stopped).toContain(info.sessionId)
    expect(_endingForTesting().has(info.sessionId)).toBe(false)
  }, 20_000)

  test('a message written after the [done] post holds the end until the session has been idle since it', async () => {
    let t = Date.now()
    setSystemTime(t)
    const { info, turn } = occupy('ed-thread-late', { ephemeral: true, turn: { live: 'working', liveSince: t } })
    const name = specialist('ed-thread-late')
    const poll = await post(info, '[done]')
    expect(poll).toBeDefined()
    expect(_endingForTesting().has(info.sessionId)).toBe(true)
    turn.live = 'idle'; turn.liveSince = t
    t += 500
    setSystemTime(t)
    expect(await deliverToTarget({ to: name }, 'one more thing', { initiator: 'tester' })).toMatchObject({ ok: true, sessionId: info.sessionId })
    expect(_endingForTesting().get(info.sessionId)?.lastWrittenAt).toBe(t)
    t += DONE_GRACE_MS + DONE_POLL_MS
    setSystemTime(t)
    poll!()
    // Its status still reads the idle from before the message: that idle does not count.
    expect(stopped).not.toContain(info.sessionId)
    turn.liveSince = t
    t += DONE_GRACE_MS - 1
    setSystemTime(t)
    poll!()
    expect(stopped).not.toContain(info.sessionId)
    t += 1
    setSystemTime(t)
    poll!()
    expect(stopped).toContain(info.sessionId)
  }, 20_000)
})

describe('a fresh session ends on [done] only after it has read the messages held for its first idle', () => {
  test('a message that arrives while a fresh session runs its kickoff is held until its first idle; [done] in the kickoff turn waits for it to be read', async () => {
    let t = Date.now()
    setSystemTime(t)
    const { info, turn, written } = occupy('ed-thread-fresh', { ephemeral: true, turn: { live: 'working', liveSince: t } })
    // A fresh session's bridge registers during its kickoff turn: what arrives now is held for its first idle (settleThenFlush).
    transport.settleThenFlush(info.sessionId, () => turn.live === 'idle', 30_000, 20)
    expect(transport.writeOrQueue(info.sessionId, { type: 'notification', content: 'held for the first idle' })).toBe('queued')
    // The kickoff turn ends with [done]: the held message has not been written yet.
    const poll = await post(info, 'Kickoff read.\n[done]')
    expect(poll).toBeDefined()
    expect(_endingForTesting().has(info.sessionId)).toBe(true)
    t += DONE_GRACE_MS + DONE_POLL_MS
    setSystemTime(t)
    poll!()
    expect(stopped).not.toContain(info.sessionId)
    expect(written.some(l => l.includes('held for the first idle'))).toBe(false)
    // The kickoff turn ends: the held message is written, and the idle before it does not count.
    turn.live = 'idle'; turn.liveSince = t
    for (let i = 0; i < 50 && !written.some(l => l.includes('held for the first idle')); i++) await sleep(10)
    expect(written.some(l => l.includes('held for the first idle'))).toBe(true)
    expect(_endingForTesting().get(info.sessionId)?.lastWrittenAt).toBe(t)
    t += DONE_GRACE_MS + DONE_POLL_MS
    setSystemTime(t)
    poll!()
    expect(stopped).not.toContain(info.sessionId)
    // It answers the message and goes idle again: wait the full grace before ending.
    turn.liveSince = t
    t += DONE_GRACE_MS - 1
    setSystemTime(t)
    poll!()
    expect(stopped).not.toContain(info.sessionId)
    t += 1
    setSystemTime(t)
    poll!()
    expect(stopped).toContain(info.sessionId)
  }, 20_000)
})

describe('a message queued for the session and not yet written holds the end', () => {
  test('the bridge is gone in the wait: the queued message holds the end, however long the session has been idle; with none queued, it ends', () => {
    const { info } = occupy('ed-thread-queued', { ephemeral: true, connected: false, turn: { live: 'idle' } })
    const doneAt = Date.now()
    endOnDone(info.sessionId, doneAt)
    info.adapter!.turn = (() => ({ activityAt: null, confirmedComplete: false, answer: () => null, live: 'idle', backgroundWork: false, liveSince: doneAt + 10 })) as any
    expect(transport.writeOrQueue(info.sessionId, { type: 'notification', content: 'queued in the wait' })).toBe('queued')
    checkDoneEnd(info.sessionId, doneAt + 60_000)
    expect(_endingForTesting().has(info.sessionId)).toBe(true)
    // The queue empties (dropped here, so the idle from before still counts): the session ends.
    transport.messageQueues.delete(info.sessionId)
    checkDoneEnd(info.sessionId, doneAt + 60_000)
    expect(_endingForTesting().has(info.sessionId)).toBe(false)
  })
})

describe('a delivery that arrives while the session is ending goes to the next session at once', () => {
  test('the specialist\'s session is being killed: the delivery waits for the end, fills the specialist and lands on the new session', async () => {
    const { info, written } = occupy('ed-thread-ending', { ephemeral: true })
    const name = specialist('ed-thread-ending')
    killsInProgress.add(info.sessionId)
    const delivery = deliverToTarget({ to: name }, 'arrived during the end', { initiator: 'tester' })
    await sleep(300)
    // The kill finishes: the session is gone.
    killsInProgress.delete(info.sessionId)
    registry.delete(info.sessionId); registry.deleteThread('ed-thread-ending'); transport.bridges.delete(info.sessionId)
    const r = await delivery
    expect(written.some(l => l.includes('arrived during the end'))).toBe(false)
    expect(r).toMatchObject({ ok: true, revived: true, specialist: name })
    expect(r.ok && r.sessionId).not.toBe(info.sessionId)
    expect(spawns).toHaveLength(1)
  }, 10_000)
  test('the kill outlasts the wait: the delivery is refused (exit 5), nothing is written to the ending session and nothing is filled', async () => {
    const { info, written } = occupy('ed-thread-stuck', { ephemeral: true })
    const name = specialist('ed-thread-stuck')
    killsInProgress.add(info.sessionId)
    const saved = killTiming.untilKilledMs
    killTiming.untilKilledMs = 200
    try {
      const r = await deliverToTarget({ to: name }, 'arrived during a stuck end', { initiator: 'tester' })
      expect(r).toMatchObject({ ok: false, failure: { kind: 'deferred' } })
      expect(!r.ok && r.failure.reason).toContain('still ending; nothing was delivered')
    } finally { killTiming.untilKilledMs = saved }
    expect(written.some(l => l.includes('arrived during a stuck end'))).toBe(false)
    expect(spawns).toHaveLength(0)
  }, 10_000)
})

describe('untilKilled: the wait for an ending session is bounded', () => {
  test('true once the kill finishes; false when it is still running at the cap; true at once for a session not being killed', async () => {
    killsInProgress.add('ed-uk-1')
    setTimeout(() => killsInProgress.delete('ed-uk-1'), 150)
    expect(await untilKilled('ed-uk-1', 2_000, 20)).toBe(true)
    killsInProgress.add('ed-uk-2')
    expect(await untilKilled('ed-uk-2', 100, 20)).toBe(false)
    killsInProgress.delete('ed-uk-2')
    expect(await untilKilled('ed-uk-never-killed', 100, 20)).toBe(true)
  })
})

describe('the wait after [done] is the session\'s own: its idle clock stops at the post', () => {
  test('an ephemeral session with an armed idle limit posts [done] and is still in its turn: the idle clock is cleared at once, before the end', async () => {
    const { info } = occupy('ed-thread-idle', { ephemeral: true, turn: { live: 'working', liveSince: Date.now() } })
    resumeIdleLimit(info.sessionId)
    expect(_idleTimersForTesting().has(info.sessionId)).toBe(true)
    await post(info, '[done]')
    // Still waiting for its turn to end, and no nudge or reap can reach it in that wait.
    expect(_endingForTesting().has(info.sessionId)).toBe(true)
    expect(stopped).not.toContain(info.sessionId)
    expect(_idleTimersForTesting().has(info.sessionId)).toBe(false)
  })
  test('the bridge re-registers in the wait: the idle clock stays stopped (it would re-arm from the deadline still on the record); a person\'s message still restarts it', async () => {
    const { info } = occupy('ed-thread-rereg', { ephemeral: true, turn: { live: 'working', liveSince: Date.now() } })
    resumeIdleLimit(info.sessionId)
    expect(info.idleDeadline).toBeDefined()
    await post(info, '[done]')
    expect(_idleTimersForTesting().has(info.sessionId)).toBe(false)
    // The bridge reconnects while the session is still in its turn, as after a bridge restart.
    const conn = { sourceHost: 'local', sessionId: info.sessionId, socket: { destroyed: false, write: () => true, end: () => {} } } as any
    bridgeServerTest!.handleBridgeMessage(conn, JSON.stringify({ type: 'register', sessionId: info.sessionId }))
    await sleep(50)
    expect(logged.some(l => l.includes(`bridge registered for session ${info.sessionId}`))).toBe(true)
    expect(_endingForTesting().has(info.sessionId)).toBe(true)
    expect(_idleTimersForTesting().has(info.sessionId)).toBe(false)
    // A person posts in the thread: their window starts over, as it did after [done] before the wait.
    touchIdleLimit(info.sessionId)
    expect(_idleTimersForTesting().has(info.sessionId)).toBe(true)
  })
})

describe('the cap ends a session honestly: it says the cap forced the end, and how many messages it may not have read', () => {
  test('one line, naming the cap and the messages written since [done] and still held; never "has read every message"', () => {
    const { info } = occupy('ed-thread-cap', { ephemeral: true, turn: { live: 'working', liveSince: Date.now() } })
    endOnDone(info.sessionId, Date.now() - DONE_CAP_MS)
    expect(transport.writeOrQueue(info.sessionId, { type: 'notification', content: 'written after [done]' })).not.toBe('queued')
    transport.messageQueues.set(info.sessionId, [{ type: 'notification', content: 'held' }, { type: 'notification', content: 'held too' }])
    logged.length = 0
    checkDoneEnd(info.sessionId)
    const ending = logged.filter(l => l.includes(info.tmuxName))
    expect(ending).toEqual([`daemon: ephemeral session ${info.tmuxName} posted [done] 10m ago and is not done; the cap ends it with 1 message(s) written to it since [done] and 2 held unwritten, which it may not have read, killing\n`])
    expect(_endingForTesting().has(info.sessionId)).toBe(false)
  })
  test('a turn read that throws on every poll does not keep the session from ending at the cap', () => {
    const { info } = occupy('ed-thread-throws', { ephemeral: true })
    info.adapter!.turn = (() => { throw new Error('unreadable transcript') }) as any
    const doneAt = Date.now()
    endOnDone(info.sessionId, doneAt)
    expect(() => checkDoneEnd(info.sessionId, doneAt + DONE_CAP_MS - 1)).toThrow('unreadable transcript')
    expect(_endingForTesting().has(info.sessionId)).toBe(true)
    logged.length = 0
    expect(() => checkDoneEnd(info.sessionId, doneAt + DONE_CAP_MS)).not.toThrow()
    expect(_endingForTesting().has(info.sessionId)).toBe(false)
    expect(logged.some(l => l.includes(`ephemeral session ${info.tmuxName} posted [done] 10m ago and is not done; the cap ends it`))).toBe(true)
  })
  test('a session that is done says it has read every message, in one line', () => {
    const { info } = occupy('ed-thread-done-log', { ephemeral: true, turn: { live: 'idle', liveSince: Date.now() + 10 } })
    const doneAt = Date.now()
    endOnDone(info.sessionId, doneAt)
    logged.length = 0
    checkDoneEnd(info.sessionId, doneAt + 10 + DONE_GRACE_MS)
    expect(logged.filter(l => l.includes(info.tmuxName))).toEqual([`daemon: ephemeral session ${info.tmuxName} is done and has read every message written to it, killing\n`])
  })
})
