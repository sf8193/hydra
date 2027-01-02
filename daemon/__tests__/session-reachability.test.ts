import { afterEach, describe, expect, it } from 'bun:test'

import { occupancy } from '../../sessions/session-reachability.js'
import { ORPHAN_GRACE_MS, _setDaemonStartedAtForTesting, blocksRecovery, bridgeWaitMs, classifyOccupancy, occupancyOf, daemonPastOrphanGrace, deliverable, occupied, paneProbe, senderRefusal } from '../../sessions/occupancy.js'
import { engines } from '../../sessions/engine-instances.js'
import { markDead, registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { deliverToAdapter, setDeliveryGate, transport } from '../../sessions/bridge-transport.js'
import { withFakeTmux } from './fake-tmux.js'
import { _setTmuxForTesting, tmuxSync } from '../../infra/tmux.js'
import { deliverToSession } from '../../app/targets.js'

const old = ORPHAN_GRACE_MS + 1
const fresh = ORPHAN_GRACE_MS - 1

function classify(over: Partial<Parameters<typeof classifyOccupancy>[0]>) {
  return classifyOccupancy({ liveness: 'alive', connected: true, waitMs: old, ...over })
}

describe('classifyOccupancy', () => {
  it('calls a running session with a connected bridge connected', () => {
    expect(classify({})).toBe('connected')
  })

  it('calls a long-running session with no bridge orphaned', () => {
    expect(classify({ connected: false })).toBe('orphaned')
  })

  it('calls a freshly spawned session with no bridge starting, not orphaned', () => {
    expect(classify({ connected: false, waitMs: fresh })).toBe('starting')
  })

  it('treats a connected bridge as connected however new the session is', () => {
    expect(classify({ waitMs: 0 })).toBe('connected')
  })

  it('calls a session that is not running and has no bridge dead', () => {
    expect(classify({ liveness: 'dead', connected: false })).toBe('dead')
  })

  it('a connected bridge is proof enough of a running session', () => {
    expect(classify({ liveness: 'dead', connected: true })).toBe('connected')
  })

  it('needs the wait to pass the grace window, not merely reach it', () => {
    expect(classify({ connected: false, waitMs: ORPHAN_GRACE_MS })).toBe('starting')
    expect(classify({ connected: false, waitMs: ORPHAN_GRACE_MS + 1 })).toBe('orphaned')
  })

  it('a session given up on that is still running is orphaned at once, not starting', () => {
    expect(classify({ connected: false, waitMs: 0, givenUp: true })).toBe('orphaned')
  })

  it('a start a dialog holds is stuck, however long it has waited: not orphaned, not starting', () => {
    expect(classify({ connected: false, waitMs: old, heldAtStart: true })).toBe('stuck')
    expect(classify({ connected: false, waitMs: fresh, heldAtStart: true })).toBe('stuck')
  })

  it('a host that cannot answer is unreachable, past the grace window or inside it, and a stamped-dead or held record changes nothing', () => {
    expect(classify({ liveness: 'unreachable', connected: false })).toBe('unreachable')
    expect(classify({ liveness: 'unreachable', connected: false, waitMs: fresh })).toBe('unreachable')
    expect(classify({ liveness: 'unreachable', connected: false, givenUp: true, heldAtStart: true })).toBe('unreachable')
    expect(classify({ liveness: 'unreachable', connected: true })).toBe('connected')
  })

  it('a dialog never outranks a connected bridge, a gone process or a record given up on', () => {
    expect(classify({ connected: true, heldAtStart: true })).toBe('connected')
    expect(classify({ liveness: 'dead', connected: false, heldAtStart: true })).toBe('dead')
    expect(classify({ connected: false, waitMs: 0, givenUp: true, heldAtStart: true })).toBe('orphaned')
  })
})

describe('occupancy of a record', () => {
  let n = 0
  const ids: string[] = []
  afterEach(() => { for (const id of ids.splice(0)) { registry.delete(id); transport.bridges.delete(id) } })

  function rec(over: Partial<SessionInfo> = {}): SessionInfo {
    const sessionId = `occ-${++n}-${Date.now()}`
    const info = {
      sessionId, topic: 't', threadId: `${sessionId}-t`, tmuxName: `occ-tmux-${n}-${Date.now()}`,
      createdAt: Date.now() - ORPHAN_GRACE_MS * 2, lastActive: Date.now(), listening: false,
      engine: 'claude', adapter: engines.claude, sessionType: 'thread_owner', ...over,
    } as SessionInfo
    registry.set(sessionId, info)
    ids.push(sessionId)
    return info
  }

  it('is none without a record', () => {
    expect(occupancy(undefined)).toBe('none')
  })

  it('a record stamped dead whose tmux is still alive is orphaned, not dead', () => {
    const tmux = withFakeTmux()
    try {
      const info = rec({ deadAt: Date.now() })
      tmux.alive(info.tmuxName)
      expect(occupancy(info)).toBe('orphaned')
      expect(occupied(occupancy(info))).toBe(true)
    } finally { tmux.restore() }
  })

  it('a record stamped dead whose tmux is gone is dead', () => {
    const tmux = withFakeTmux()
    try {
      expect(occupancy(rec({ deadAt: Date.now() }))).toBe('dead')
    } finally { tmux.restore() }
  })

  it('a record never stamped dead whose tmux is gone is dead: no spawn grace on a missing execution', () => {
    const tmux = withFakeTmux()
    try {
      expect(occupancy(rec({ createdAt: Date.now() }))).toBe('dead')
    } finally { tmux.restore() }
  })

  it('a connected bridge is connected even on a record stamped dead', () => {
    const tmux = withFakeTmux()
    try {
      const info = rec({ deadAt: Date.now() })
      tmux.alive(info.tmuxName)
      transport.bridges.set(info.sessionId, {} as any)
      expect(occupancy(info)).toBe('connected')
    } finally { tmux.restore() }
  })

  it('a running session with no bridge is stuck while its screen shows a dialog, and orphaned past the window once it does not', () => {
    const tmux = withFakeTmux()
    const was = paneProbe.stuckState
    try {
      const info = rec()
      tmux.alive(info.tmuxName)
      _setDaemonStartedAtForTesting(0)
      paneProbe.stuckState = name => name === info.tmuxName ? { kind: 'unknown_dialog', planPath: null, loginStage: null, oauthUrl: null, escEndsSession: true } : null
      expect(occupancy(info)).toBe('stuck')
      expect(occupied('stuck')).toBe(true)
      expect(deliverable('stuck')).toEqual({ ok: true })
      expect(senderRefusal(info, 'stuck')).toEqual({ exit: 5, reason: `stuck: unknown_dialog — ${info.tmuxName} is starting, but waiting on a dialog: answer it in its pane or as its thread says; it connects on its own; do not kill it`, cause: 'it is waiting on a dialog' })
      expect(senderRefusal(info, 'connected')).toEqual({ exit: 5, reason: `stuck: unknown_dialog — ${info.tmuxName} is waiting on a dialog: answer it in its pane or as its thread says; do not kill it`, cause: 'it is waiting on a dialog' })
      paneProbe.stuckState = () => null
      expect(occupancy(info)).toBe('orphaned')
      expect(senderRefusal(info, 'orphaned')?.exit).toBe(4)
      expect(senderRefusal(info, 'starting')).toBeUndefined()
      expect(senderRefusal(info, 'connected')).toBeUndefined()
      const why = deliverable('orphaned')
      expect(why.ok).toBe(false)
      if (!why.ok) expect(why.reason.indexOf('resume')).toBeLessThan(why.reason.indexOf('kill'))
    } finally { tmux.restore(); paneProbe.stuckState = was; _setDaemonStartedAtForTesting(undefined) }
  })

  it('a bridge that connected and dropped stays orphaned with a dialog on screen: answering it would not bring the bridge back', () => {
    const tmux = withFakeTmux()
    const was = paneProbe.stuckState
    try {
      _setDaemonStartedAtForTesting(0)
      const info = rec()
      tmux.alive(info.tmuxName)
      paneProbe.stuckState = name => name === info.tmuxName ? { kind: 'plan_mode', planPath: null, loginStage: null, oauthUrl: null } : null
      transport.bridges.set(info.sessionId, {} as any)
      transport.delete(info.sessionId)   // the drop, as the transport records it
      expect(occupancy(info, Date.now() + ORPHAN_GRACE_MS * 2)).toBe('orphaned')
    } finally { tmux.restore(); paneProbe.stuckState = was; _setDaemonStartedAtForTesting(undefined) }
  })

  it('a bridge that dropped past the grace window while tmux does not answer is unreachable, not orphaned: no alert, no teardown, name still held', () => {
    const tmux = withFakeTmux()
    try {
      const info = rec()
      tmux.hang()
      expect(occupancy(info)).toBe('unreachable')
      expect(occupied('unreachable')).toBe(true)
    } finally { tmux.restore() }
  })

  it('a connected bridge answers without asking tmux: occupancy sits on per-message paths', () => {
    const tmux = withFakeTmux()
    try {
      const info = rec()
      transport.bridges.set(info.sessionId, {} as any)
      expect(occupancy(info)).toBe('connected')
      expect(tmux.calls().filter(c => c.startsWith('has-session'))).toEqual([])
    } finally { tmux.restore() }
  })
})

describe('markDead', () => {
  it('writes deadAt and the history entry\'s endedAt together, and keeps the first stamp', () => {
    const origR = registry.persist, origT = threadRegistry.persist
    ;(registry as any).persist = () => {}
    ;(threadRegistry as any).persist = () => {}
    const sessionId = `md-${Date.now()}`, threadId = `${sessionId}-t`
    try {
      const info = { sessionId, threadId, tmuxName: 'md', createdAt: 0, lastActive: 0, topic: 't', listening: false, messageCount: 3 } as SessionInfo
      threadRegistry.recordSpawn(threadId, { topic: 't', respawnCount: 0, sessionId, tmuxName: 'md', originType: 'spawn', engine: 'claude', label: undefined })
      markDead(info, 'died from crash', 1_000)
      markDead(info, 'died from crash', 2_000)
      expect(info.deadAt).toBe(1_000)
      const entry = threadRegistry.get(threadId)!.sessionHistory.find(h => h.sessionId === sessionId)!
      expect(entry.endedAt).toBeDefined()
      expect(entry.messageCount).toBe(3)
    } finally {
      threadRegistry.threads.delete(threadId)
      ;(registry as any).persist = origR
      ;(threadRegistry as any).persist = origT
    }
  })
})

describe('blocksRecovery', () => {
  it('refuses recovery for sessions that are fine, still booting, waiting on a dialog, or on a host that cannot answer', () => {
    expect(blocksRecovery('unreachable')).toBe(true)
    expect(blocksRecovery('connected')).toBe(true)
    expect(blocksRecovery('starting')).toBe(true)
    expect(blocksRecovery('stuck')).toBe(true)
  })

  it('lets recovery proceed for orphaned and dead sessions', () => {
    expect(blocksRecovery('orphaned')).toBe(false)
    expect(blocksRecovery('dead')).toBe(false)
  })
})

describe('daemonPastOrphanGrace', () => {
  it('is false until the daemon has been up longer than the orphan grace window', () => {
    expect(daemonPastOrphanGrace(ORPHAN_GRACE_MS)).toBe(false)
    expect(daemonPastOrphanGrace(ORPHAN_GRACE_MS + 1)).toBe(true)
  })

  it('reads the daemon start clock by default', () => {
    _setDaemonStartedAtForTesting(Date.now())
    expect(daemonPastOrphanGrace()).toBe(false)
    _setDaemonStartedAtForTesting(Date.now() - ORPHAN_GRACE_MS - 1_000)
    expect(daemonPastOrphanGrace()).toBe(true)
    _setDaemonStartedAtForTesting(undefined)
  })
})

describe('bridgeWaitMs', () => {
  afterEach(() => _setDaemonStartedAtForTesting(undefined))

  it('counts from the spawn when the daemon was already running', () => {
    _setDaemonStartedAtForTesting(1_000)
    expect(bridgeWaitMs(5_000, 8_000)).toBe(3_000)
  })

  it('counts from the daemon start when the session is older than the daemon', () => {
    _setDaemonStartedAtForTesting(5_000)
    expect(bridgeWaitMs(1_000, 8_000)).toBe(3_000)
  })
})

describe('bridgeWaitMs across a tmux hang', () => {
  afterEach(() => { _setDaemonStartedAtForTesting(undefined); _setTmuxForTesting() })

  it('does not count the time tmux did not answer: a session with no bridge gets a full grace window from the first answer', () => {
    _setDaemonStartedAtForTesting(0)
    let now = 1_000_000
    let answering = false
    _setTmuxForTesting({ now: () => now, exec: (() => { if (!answering) throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }); return '' }) as any })
    const createdAt = now - 10_000
    const rec = { sessionId: 'h-1', tmuxName: 'h-1', createdAt, adapter: engines.claude } as any
    expect(occupancyOf(rec, { connected: false }, now, [rec])).toBe('unreachable')
    now += 3 * 60_000
    expect(occupancyOf(rec, { connected: false }, now, [rec])).toBe('unreachable')   // still not answering: a second timeout
    now += 60_000; answering = true
    expect(occupancyOf(rec, { connected: false }, now, [rec])).toBe('starting')
    expect(occupancyOf(rec, { connected: false }, now + ORPHAN_GRACE_MS, [rec])).toBe('starting')
    expect(occupancyOf(rec, { connected: false }, now + ORPHAN_GRACE_MS + 1, [rec])).toBe('orphaned')
  })

  it('a short blip does not restart the grace: a real orphan stays an orphan', () => {
    _setDaemonStartedAtForTesting(0)
    let now = 1_000_000
    let answering = true
    _setTmuxForTesting({ now: () => now, exec: (() => { if (!answering) throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }); return '' }) as any })
    const rec = { sessionId: 'h-2', tmuxName: 'h-2', createdAt: now - 10 * 60_000, adapter: engines.claude } as any
    expect(occupancyOf(rec, { connected: false }, now, [rec])).toBe('orphaned')
    answering = false
    occupancyOf(rec, { connected: false }, now, [rec])   // one timeout starts a hold
    now += 30_000; answering = true
    expect(occupancyOf(rec, { connected: false }, now, [rec])).toBe('orphaned')
  })

  it('a kill that times out inside the hold is the same stall, not a second timeout: the grace is not restarted', () => {
    _setDaemonStartedAtForTesting(0)
    let now = 1_000_000
    let answering = true
    _setTmuxForTesting({ now: () => now, exec: (() => { if (!answering) throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }); return '' }) as any })
    const rec = { sessionId: 'h-3', tmuxName: 'h-3', createdAt: now - 10 * 60_000, adapter: engines.claude } as any
    answering = false
    occupancyOf(rec, { connected: false }, now, [rec])   // read timeout starts the hold
    now += 2_000
    expect(() => tmuxSync(['kill-session', '-t', 'h-3'])).toThrow()   // an act still runs in the hold, and times out
    now += 30_000; answering = true
    expect(occupancyOf(rec, { connected: false }, now, [rec])).toBe('orphaned')
  })
})

describe('an unreachable session', () => {
  afterEach(() => setDeliveryGate(undefined))

  it('a queue send lands on it, a send without queue is told to wait (exit 5), and send_to_thread is let through', async () => {
    setDeliveryGate(() => undefined)
    const info = { sessionId: 'u-2', tmuxName: 'u-2', createdAt: 0, adapter: { liveness: () => 'unreachable', deliver: async () => ({ status: 'accepted' }) } } as any
    expect(await deliverToSession(info, 'x', { queue: true })).toMatchObject({ ok: true })
    const wait = await deliverToSession(info, 'x', {})
    expect(wait).toMatchObject({ ok: false, failure: { kind: 'deferred' } })
    expect(!wait.ok && wait.failure.reason).not.toContain('gone')
    expect(senderRefusal({ tmuxName: 'u-2' }, 'unreachable')).toBeUndefined()
  })

  it('a message to it is handed to the engine to queue, as for a booting session (an operator message during a tmux hold must not be dropped)', async () => {
    setDeliveryGate(() => undefined)
    let delivered = false
    const info = { sessionId: 'u-1', tmuxName: 'u-1', createdAt: 0, adapter: { liveness: () => 'unreachable', deliver: async () => { delivered = true; return { status: 'accepted' } } } } as any
    const result = await deliverToAdapter(info, { type: 'notification', content: 'x' } as any, { connected: false })
    expect(result).toMatchObject({ status: 'accepted' })
    expect(delivered).toBe(true)
  })
})
