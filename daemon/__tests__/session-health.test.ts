// Pins one session-health pass (pollSessionsOnce): crash detection, orphan
// alert (+ Claude id discovery, C4) and the context alert. Real tmux checks
// and discovery run against a PATH-shim tmux (see fake-tmux.ts).
//
// The alert sets are module-level and keyed by sessionId, so every case uses
// fresh ids. Only messages to this file's threads are asserted — the registry
// is a process-wide singleton.

import { engines } from '../../sessions/engine-instances.js'
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, setSystemTime } from 'bun:test'
import { rmSync, writeFileSync, mkdirSync } from 'fs'
import { join } from 'path'
import { pollSessionsOnce } from '../../app/session-health.js'
import { registry, threadRegistry } from '../../sessions/registry.js'
import type { SessionInfo } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { gateway, envPercent } from '../../infra/config.js'
import { setHydra } from './test-hydra.js'
import { noteMainChannel } from '../../sessions/main.js'
import { occupancy } from '../../sessions/session-reachability.js'
import { ORPHAN_GRACE_MS, _setDaemonStartedAtForTesting, paneProbe } from '../../sessions/occupancy.js'
import { createResumeDetector, installResumeDetector } from '../../shared/resume.js'
import { requestHandoff } from '../../app/session-lifecycle.js'
import { pendingPermissions } from '../../app/permission.js'
import { HANDOFF_TEMPLATE_DIR } from '../../app/handoff-templates.js'
import { claudeConfigDir } from '../../shared/constants.js'
import { fakeAdapter } from './test-harness.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { autoHandoffIO } from '../../app/auto-handoff.js'
import { bornPolicy, policyDrifted } from '../../app/restricted.js'
import type { HydraConfig, Specialist } from '../../config/types.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'
import { rewrite } from './rewrite.js'

const SID = '66666666-7777-4888-8999-aaaaaaaaaaaa'
const PID = '515151'

let tmux: FakeTmux
let sent: Array<{ threadId: string; text: string }> = []
let stderr: string[] = []
let seq = 0
const seededSessions = new Set<string>()
const seededThreads = new Set<string>()
let orig: Record<string, any> = {}

beforeAll(() => {
  orig = { send: gateway.send, registryPersist: registry.persist, threadPersist: threadRegistry.persist }
  ;(registry as any).persist = () => {}
  ;(threadRegistry as any).persist = () => {}
})

afterAll(() => {
  ;(gateway as any).send = orig.send
  ;(registry as any).persist = orig.registryPersist
  ;(threadRegistry as any).persist = orig.threadPersist
})

beforeEach(() => {
  _setDaemonStartedAtForTesting(0)
  tmux = withFakeTmux()
  sent = []; stderr = []
  ;(gateway as any).send = async (threadId: string, text: string) => { sent.push({ threadId, text }); return { id: 'm1' } }
  orig.stderrWrite = process.stderr.write
  process.stderr.write = ((s: string) => { stderr.push(String(s)); return true }) as any
})

afterEach(() => {
  setSystemTime()
  _setDaemonStartedAtForTesting(undefined)
  process.stderr.write = orig.stderrWrite
  tmux.restore()
  for (const id of seededSessions) { registry.delete(id); transport.bridges.delete(id) }
  for (const t of seededThreads) threadRegistry.threads.delete(t)
  seededSessions.clear(); seededThreads.clear()
})

function seed(extra: Partial<SessionInfo> & { ageMs: number }): SessionInfo {
  const n = ++seq
  const { ageMs, ...rest } = extra
  const info: SessionInfo = {
    sessionId: `sess-sh-${n}`,
    topic: 'topic',
    threadId: `thread-sh-${n}`,
    createdAt: NOW - ageMs,
    lastActive: NOW,
    tmuxName: `hydra-t3-sh-${n}`,
    listening: false,
    engine: 'claude',
    adapter: engines[rest.engine ?? 'claude'],
    sessionType: 'thread_owner',
    ...rest,
  }
  registry.set(info.sessionId, info)
  seededSessions.add(info.sessionId)
  seededThreads.add(info.threadId)
  threadRegistry.recordSpawn(info.threadId, {
    topic: 'topic', respawnCount: 0, sessionId: info.sessionId, tmuxName: info.tmuxName,
    originType: 'spawn', engine: 'claude', label: undefined,
  })
  return info
}

const NOW = Date.now()
const OLD = ORPHAN_GRACE_MS + 60_000
const to = (info: SessionInfo, marker: string) => sent.filter(m => m.threadId === info.threadId && m.text.includes(marker))
const history = (info: SessionInfo) => threadRegistry.get(info.threadId)!.sessionHistory.find(h => h.sessionId === info.sessionId)!

describe('crash detection', () => {
  test('tmux and bridge gone past spawn grace: deadAt set, history closed, 💀 sent once', () => {
    const info = seed({ ageMs: OLD })

    pollSessionsOnce(NOW)
    pollSessionsOnce(NOW + 1000)

    expect(info.deadAt).toBe(NOW)
    expect(history(info).endedAt).toBeDefined()
    expect(to(info, '💀')).toHaveLength(1)
    expect(to(info, '💀')[0].text).toContain(`**${info.tmuxName}** died`)
  })

  test('an agy session whose tmux is gone is a crash too: agy has no runtime of its own to finalise it', () => {
    const info = seed({ ageMs: OLD, engine: 'agy' })

    pollSessionsOnce(NOW)

    expect(info.deadAt).toBe(NOW)
    expect(to(info, '💀')).toHaveLength(1)
  })

  test('a fresh session whose tmux is gone is a crash: a missing execution gets no grace', () => {
    const info = seed({ ageMs: 1000 })
    pollSessionsOnce(NOW)
    expect(info.deadAt).toBe(NOW)
    expect(to(info, '💀')).toHaveLength(1)
  })

  test('a session whose tmux does not answer is neither a crash nor an orphan: no 💀, no stamp, no orphan alert, even past the grace window', () => {
    const info = seed({ ageMs: OLD })
    tmux.hang()
    pollSessionsOnce(NOW)
    expect(info.deadAt).toBeUndefined()
    expect(to(info, '💀')).toHaveLength(0)
    expect(to(info, '⚠️')).toHaveLength(0)
  })

  test('a fresh session whose tmux is alive is starting, not a crash and not an orphan', () => {
    const info = seed({ ageMs: 1000 })
    tmux.alive(info.tmuxName)
    pollSessionsOnce(NOW)
    expect(info.deadAt).toBeUndefined()
    expect(to(info, '💀')).toHaveLength(0)
    expect(to(info, '⚠️')).toHaveLength(0)
  })
})

describe('orphan detection', () => {
  test('a session spawned a minute before a 99-min sleep is starting on wake, not orphaned: only awake time counts', () => {
    const detector = createResumeDetector({ lastSleep: async () => null, log: () => {} })
    installResumeDetector(detector)
    try {
      const info = seed({ ageMs: 100 * 60_000 })
      tmux.alive(info.tmuxName)
      detector.noteResume(99 * 60_000, NOW, NOW - 99 * 60_000)
      expect(occupancy(info, NOW)).toBe('starting')
      pollSessionsOnce(NOW)
      expect(stderr.join('')).not.toContain(`orphan detected: ${info.tmuxName}`)
      expect(to(info, '⚠️')).toHaveLength(0)
      expect(occupancy(info, NOW + ORPHAN_GRACE_MS)).toBe('orphaned') // its grace runs on, awake
    } finally { installResumeDetector(undefined) }
  })

  test('a session that never connected because a dialog holds it gets no orphan alert ("resume or respawn"); once the dialog is gone, it does', () => {
    const info = seed({ ageMs: OLD, claudeSessionId: 'known' })
    tmux.alive(info.tmuxName)
    const was = paneProbe.stuckState
    try {
      paneProbe.stuckState = name => name === info.tmuxName ? { kind: 'unknown_dialog', planPath: null, loginStage: null, oauthUrl: null } : null
      pollSessionsOnce(NOW)
      expect(to(info, '⚠️')).toHaveLength(0)
      expect(stderr.join('')).not.toContain(`orphan detected: ${info.tmuxName}`)
      paneProbe.stuckState = () => null
      pollSessionsOnce(NOW + 1000)
      expect(to(info, '⚠️')).toHaveLength(1)
    } finally { paneProbe.stuckState = was }
  })

  test('a record stamped dead whose tmux is still alive is alerted as an orphan, not left silent', () => {
    const info = seed({ ageMs: OLD, claudeSessionId: 'known', deadAt: NOW - 1000 })
    tmux.alive(info.tmuxName)
    pollSessionsOnce(NOW)
    expect(to(info, '⚠️')).toHaveLength(1)
    expect(to(info, '💀')).toHaveLength(0)
  })

  test("a restarted daemon gives an old session's bridge the full grace window to reconnect", () => {
    const info = seed({ ageMs: OLD, claudeSessionId: 'known' })
    tmux.alive(info.tmuxName)
    _setDaemonStartedAtForTesting(NOW)

    pollSessionsOnce(NOW + ORPHAN_GRACE_MS)
    expect(to(info, '⚠️')).toHaveLength(0)

    pollSessionsOnce(NOW + ORPHAN_GRACE_MS + 1)
    expect(to(info, '⚠️')).toHaveLength(1)
  })

  test('alert fires once per episode and clears when the bridge returns', () => {
    const info = seed({ ageMs: OLD, claudeSessionId: 'known' })
    tmux.alive(info.tmuxName)

    pollSessionsOnce(NOW)
    pollSessionsOnce(NOW + 1000)
    expect(to(info, '⚠️')).toHaveLength(1)
    expect(to(info, '⚠️')[0].text).toContain(`**${info.tmuxName}** is running but its bridge isn't connected`)

    transport.bridges.set(info.sessionId, {} as any)
    pollSessionsOnce(NOW + 2000)
    expect(to(info, '⚠️')).toHaveLength(1)

    transport.bridges.delete(info.sessionId)
    pollSessionsOnce(NOW + 3000)
    expect(to(info, '⚠️')).toHaveLength(2)
    expect(info.deadAt).toBeUndefined()
  })

  test('an orphan episode keeps its one alert across a tmux that stops answering: no second alert when it answers again', () => {
    const info = seed({ ageMs: OLD, claudeSessionId: 'known' })
    tmux.alive(info.tmuxName)
    pollSessionsOnce(NOW)
    tmux.hang()
    pollSessionsOnce(NOW + 1000)
    tmux.unhang()
    pollSessionsOnce(NOW + 2000)
    expect(to(info, '⚠️')).toHaveLength(1)
  })

  test('a session with no bridge inside its grace reads starting, not orphaned: an alerted orphan whose grace restarted gets no second alert when it is an orphan again', () => {
    const info = seed({ ageMs: OLD, claudeSessionId: 'known' })
    tmux.alive(info.tmuxName)
    pollSessionsOnce(NOW)
    expect(to(info, '⚠️')).toHaveLength(1)
    transport.bridges.delete(info.sessionId)
    tmux.hang()
    pollSessionsOnce(NOW + 1000)
    tmux.unhang()
    _setDaemonStartedAtForTesting(NOW + 2000)   // the restarted grace: the session reads starting
    pollSessionsOnce(NOW + 3000)
    pollSessionsOnce(NOW + 3000 + ORPHAN_GRACE_MS + 1)
    expect(to(info, '⚠️')).toHaveLength(1)
  })

  test('an orphan whose bridge connected and dropped again between two checks is alerted again', () => {
    const info = seed({ ageMs: OLD, claudeSessionId: 'known' })
    tmux.alive(info.tmuxName)
    pollSessionsOnce(NOW - 10_000)
    expect(to(info, '⚠️')).toHaveLength(1)
    transport.set(info.sessionId, {} as any)
    transport.delete(info.sessionId)
    pollSessionsOnce(Date.now() + 1000)   // the drop is new: starting
    pollSessionsOnce(Date.now() + 1000 + ORPHAN_GRACE_MS + 1)
    expect(to(info, '⚠️')).toHaveLength(2)
  })

  test("the alert names a launch-time cause when the launch recorded one, and only then", () => {
    const noted = seed({ ageMs: OLD, claudeSessionId: 'known', channelNote: 'Claude Code had the bridge marked needs-auth (cleared at launch)' })
    tmux.alive(noted.tmuxName)
    pollSessionsOnce(NOW)
    const plain = seed({ ageMs: OLD, claudeSessionId: 'known' })
    tmux.alive(plain.tmuxName)
    pollSessionsOnce(NOW + 1000)
    expect(to(noted, '⚠️')[0].text).toContain("isn't connected — replies can't reach this thread. Claude Code had the bridge marked needs-auth (cleared at launch). Use `resume`")
    expect(to(plain, '⚠️')[0].text).toContain("replies can't reach this thread. Use `resume`")
    expect(stderr.join('')).toContain(`orphan detected: ${noted.tmuxName}`)
  })

  describe('several orphans in one pass', () => {
    let dms: Array<{ userId: string; text: string }> = []
    let origSendDM: any
    let failSlowDM: () => void = () => {}

    beforeEach(() => {
      dms = []
      origSendDM = gateway.sendDM
      ;(gateway as any).sendDM = async (userId: string, text: string) => {
        if (userId.startsWith('U-closed')) throw new Error('DMs closed')
        if (userId === 'U-slow') return new Promise<void>((_, reject) => { failSlowDM = () => reject(new Error('timed out')) })
        dms.push({ userId, text })
        return { id: 'm', channelId: 'dm' }
      }
    })

    afterEach(() => {
      ;(gateway as any).sendDM = origSendDM
      _setHydraConfigForTesting(undefined)
    })

    const settle = () => new Promise(r => setTimeout(r, 0))
    const seedOrphans = (n: number) => Array.from({ length: n }, () => {
      const info = seed({ ageMs: OLD, claudeSessionId: 'known' })
      tmux.alive(info.tmuxName)
      return info
    })

    test('one operator summary replaces the per-thread alerts', async () => {
      setHydra({ operators: ['U-op'] })
      const [a, b, c, d] = seedOrphans(4)
      threadRegistry.get(a.threadId)!.threadUrl = 'https://chat/a'
      b.description = '  fixing the thing\r\nsecond line'
      b.channelNote = 'bridge marked needs-auth'
      threadRegistry.get(a.threadId)!.topic = 'z'.repeat(150)
      threadRegistry.get(d.threadId)!.topic = `short\n${'y'.repeat(500)}`
      d.description = '\r\nhidden'

      pollSessionsOnce(NOW)
      await settle()

      expect(to(a, '⚠️')).toHaveLength(0)
      expect(to(b, '⚠️')).toHaveLength(0)
      expect(dms).toHaveLength(1)
      expect(dms[0].userId).toBe('U-op')
      expect(dms[0].text).toStartWith('⚠️ **4 sessions lost their bridge**')
      expect(dms[0].text).toContain(`• [${a.tmuxName}](https://chat/a) — ${'z'.repeat(97)}...\n`)
      expect(dms[0].text).toContain(`• \`${b.tmuxName}\` — fixing the thing (bridge marked needs-auth)\n`)
      expect(dms[0].text).toContain(`• \`${c.tmuxName}\` — topic\n`)
      expect(dms[0].text).toEndWith(`• \`${d.tmuxName}\` — short`)

      pollSessionsOnce(NOW + 1000)
      await settle()
      expect(dms).toHaveLength(1)
    })

    test('a summary past the platform limit is split, not dropped', async () => {
      setHydra({ operators: ['U-op'] })
      const orphans = seedOrphans(20)
      for (const info of orphans) {
        threadRegistry.get(info.threadId)!.threadUrl = `https://chat/${info.threadId}/${'x'.repeat(200)}`
      }

      pollSessionsOnce(NOW)
      await settle()

      expect(dms.length).toBeGreaterThan(1)
      expect(dms[0].text).toStartWith('⚠️ **20 sessions lost their bridge**')
      for (const dm of dms) expect(dm.text.length).toBeLessThanOrEqual(gateway.maxMessageLength)
      const joined = dms.map(d => d.text).join('\n')
      for (const info of orphans) expect(joined).toContain(`[${info.tmuxName}](https://chat/${info.threadId}/${'x'.repeat(200)})`)
    })

    test('when no operator DM lands, each thread gets its own alert', async () => {
      setHydra({ operators: ['U-closed-1', 'U-closed-2'] })
      const [a, b] = seedOrphans(2)

      pollSessionsOnce(NOW)
      await settle()

      expect(dms).toHaveLength(0)
      expect(to(a, '⚠️')).toHaveLength(1)
      expect(to(b, '⚠️')).toHaveLength(1)
    })

    test('the fallback skips sessions that reconnected, died or were replaced while the DMs were failing', async () => {
      setHydra({ operators: ['U-closed'] })
      const [reconnected, died, replaced, stillOrphaned] = seedOrphans(4)

      pollSessionsOnce(NOW)
      transport.bridges.set(reconnected.sessionId, {} as any)
      tmux.dead(died.tmuxName)
      registry.set(replaced.sessionId, { ...replaced })
      await settle()

      expect(to(reconnected, '⚠️')).toHaveLength(0)
      expect(to(died, '⚠️')).toHaveLength(0)
      expect(to(replaced, '⚠️')).toHaveLength(0)
      expect(to(stillOrphaned, '⚠️')).toHaveLength(1)

      transport.bridges.delete(reconnected.sessionId)
      pollSessionsOnce(NOW + 1000)
      await settle()
      expect(to(reconnected, '⚠️')).toHaveLength(1)
    })

    test('a DM that fails after a newer episode was alerted does not alert again', async () => {
      setHydra({ operators: ['U-slow'] })
      const [a] = seedOrphans(2)

      pollSessionsOnce(NOW)
      transport.bridges.set(a.sessionId, {} as any)
      pollSessionsOnce(NOW + 1000)
      transport.bridges.delete(a.sessionId)
      pollSessionsOnce(NOW + 2000)
      expect(to(a, '⚠️')).toHaveLength(1)

      failSlowDM()
      await settle()
      expect(to(a, '⚠️')).toHaveLength(1)
    })

    test('one recipient failing does not stop the others or trigger the fallback', async () => {
      setHydra({ operators: ['U-closed', 'U-op'] })
      const [a, b] = seedOrphans(2)

      pollSessionsOnce(NOW)
      await settle()

      expect(dms.map(d => d.userId)).toEqual(['U-op'])
      expect(to(a, '⚠️')).toHaveLength(0)
      expect(to(b, '⚠️')).toHaveLength(0)
    })
  })

  test('C4: Claude orphan without an id discovers it and updates the open history entry', () => {
    const info = seed({ ageMs: OLD })
    tmux.alive(info.tmuxName)
    tmux.pid(info.tmuxName, PID)
    tmux.seedClaudeSession(PID, SID)

    pollSessionsOnce(NOW)

    expect(info.claudeSessionId).toBe(SID)
    expect(history(info).claudeSessionId).toBe(SID)
    expect(history(info).endedAt).toBeUndefined()
    expect(stderr.join('')).toContain(`daemon: orphan ${info.tmuxName}: discovered claudeSessionId=${SID}`)
    expect(to(info, '⚠️')).toHaveLength(1)
  })

  test('C4: discovery retries on a later poll when the id was not yet available', () => {
    const info = seed({ ageMs: OLD })
    tmux.alive(info.tmuxName)
    tmux.pid(info.tmuxName, PID)

    pollSessionsOnce(NOW)
    expect(info.claudeSessionId).toBeUndefined()

    tmux.seedClaudeSession(PID, SID)
    pollSessionsOnce(NOW + 1000)
    expect(info.claudeSessionId).toBe(SID)
    expect(history(info).claudeSessionId).toBe(SID)
  })

  test('C4: a disconnected Codex is neither an orphan nor a crash here, whatever its anchor tmux says (its runtime owns its death), and never asks tmux for the pane', () => {
    // The real Codex adapter, disconnected: its socket is its execution, so it cannot be running without a channel.
    const adapter = Object.assign(Object.create(engines.codex), { isConnected: () => false })
    const info = seed({ ageMs: OLD, engine: 'codex', adapter })
    tmux.alive(info.tmuxName); tmux.pid(info.tmuxName, PID); tmux.seedClaudeSession(PID, SID)
    pollSessionsOnce(NOW)
    expect(tmux.calls().filter(c => c.startsWith('list-panes'))).toEqual([])
    expect(info.claudeSessionId).toBeUndefined()
    expect(to(info, '⚠️')).toHaveLength(0)
    expect(to(info, '💀')).toHaveLength(0)
    expect(info.deadAt).toBeUndefined()
  })

  test('C4: discovery persists the registry', () => {
    let n = 0; const p = registry.persist; (registry as any).persist = () => { n++ }
    const info = seed({ ageMs: OLD })
    tmux.alive(info.tmuxName); tmux.pid(info.tmuxName, PID); tmux.seedClaudeSession(PID, SID)
    pollSessionsOnce(NOW)
    ;(registry as any).persist = p
    expect(n).toBe(1)
  })

  test('guest sessions are never orphans', () => {
    const guest = seed({ ageMs: OLD, sessionType: 'thread_guest', claudeSessionId: 'k2' })
    tmux.alive(guest.tmuxName)

    pollSessionsOnce(NOW)
    expect(to(guest, '⚠️')).toHaveLength(0)
  })
})

describe('context alert', () => {
  test('≥70% fires once; below 50 does not', () => {
    const hot = seed({ ageMs: 1000, adapter: fakeAdapter({ usage: () => ({ usedTokens: 0, contextWindow: 0, percent: 70 }) }) })
    const cool = seed({ ageMs: 1000, adapter: fakeAdapter({ usage: () => ({ usedTokens: 0, contextWindow: 0, percent: 49 }) }) })
    tmux.alive(hot.tmuxName); tmux.alive(cool.tmuxName)

    pollSessionsOnce(NOW)
    pollSessionsOnce(NOW + 1000)

    expect(to(hot, 'context')).toHaveLength(1)
    expect(to(hot, 'context')[0].text).toBe(`**${hot.tmuxName}** is at **70%** context, at its 70% alert line. Consider a \`handoff\` to a fresh session (\`handoff: <note>\` passes a note to it).`)
    expect(to(cool, 'context')).toHaveLength(0)
  })

  test('the alert says what hydra does on its own at the full line, when that is on', () => {
    process.env.AUTO_HANDOFF_FULL = '1'; process.env.AUTO_HANDOFF_FULL_PCT = '90'
    try {
      const info = seed({ ageMs: 1000, adapter: fakeAdapter({ usage: () => ({ usedTokens: 0, contextWindow: 0, percent: 72 }) }) })
      tmux.alive(info.tmuxName)
      pollSessionsOnce(NOW)
      expect(to(info, 'context')[0].text).toBe(`**${info.tmuxName}** is at **72%** context, at its 70% alert line. At 90% hydra asks it to hand off once it is idle. Consider a \`handoff\` to a fresh session (\`handoff: <note>\` passes a note to it).`)
    } finally { delete process.env.AUTO_HANDOFF_FULL; delete process.env.AUTO_HANDOFF_FULL_PCT }
  })

  test('a session that cannot be handed off is not promised an automatic handoff', () => {
    process.env.AUTO_HANDOFF_FULL = '1'
    try {
      const guest = seed({ ageMs: 1000, sessionType: 'thread_guest', adapter: fakeAdapter({ usage: () => ({ usedTokens: 0, contextWindow: 0, percent: 72 }) }) })
      tmux.alive(guest.tmuxName)
      pollSessionsOnce(NOW)
      expect(to(guest, 'context')[0].text).toBe(`**${guest.tmuxName}** is at **72%** context, at its 70% alert line. Consider a \`handoff\` to a fresh session (\`handoff: <note>\` passes a note to it).`)
    } finally { delete process.env.AUTO_HANDOFF_FULL }
  })

  test('50% then 70% each fire once; a jump past both fires once', () => {
    let pct = 50
    const climbing = seed({ ageMs: 1000, adapter: fakeAdapter({ usage: () => ({ usedTokens: 0, contextWindow: 0, percent: pct }) }) })
    const jumping = seed({ ageMs: 1000, adapter: fakeAdapter({ usage: () => ({ usedTokens: 0, contextWindow: 0, percent: 85 }) }) })
    tmux.alive(climbing.tmuxName); tmux.alive(jumping.tmuxName)

    pollSessionsOnce(NOW)
    pollSessionsOnce(NOW + 1000)
    expect(to(climbing, 'context')).toHaveLength(1)
    expect(to(climbing, 'context')[0].text).toBe(`**${climbing.tmuxName}** is at **50%** context, at its 50% alert line. Consider a \`handoff\` to a fresh session (\`handoff: <note>\` passes a note to it).`)
    pct = 70
    pollSessionsOnce(NOW + 2000)
    pollSessionsOnce(NOW + 3000)
    expect(to(climbing, 'context')).toHaveLength(2)
    expect(to(jumping, 'context')).toHaveLength(1)
  })

  test('a drop in context (/clear, /compact) re-arms the alerts', () => {
    let pct = 70
    const info = seed({ ageMs: 1000, adapter: fakeAdapter({ usage: () => ({ usedTokens: 0, contextWindow: 0, percent: pct }) }) })
    tmux.alive(info.tmuxName)
    pollSessionsOnce(NOW)
    pct = 10
    pollSessionsOnce(NOW + 1000)
    pct = 70
    pollSessionsOnce(NOW + 2000)
    expect(to(info, 'context')).toHaveLength(2)
  })

  test('the main session alerts into the main channel, once per climb', () => {
    noteMainChannel('')
    try {
      const pane = (p: number) => `text\n${'─'.repeat(20)}\n❯ \n${'─'.repeat(20)}\n  main ctx:${p}%\n`
      const mainSent = () => sent.filter(m => m.threadId === 'main-chan-ctx' && m.text.includes('context'))
      tmux.alive('discord-byte')
      tmux.pane('discord-byte', pane(72))
      pollSessionsOnce(NOW)  // main has not been messaged yet: nowhere to alert, and nothing is marked alerted
      expect(sent.filter(m => m.text.includes('discord-byte'))).toHaveLength(0)
      noteMainChannel('main-chan-ctx')
      pollSessionsOnce(NOW + 500)
      pollSessionsOnce(NOW + 1000)
      expect(mainSent()).toHaveLength(1)
      expect(mainSent()[0].text).toContain('**discord-byte** is at **72%**')
      tmux.pane('discord-byte', pane(5))
      pollSessionsOnce(NOW + 2000)
      tmux.pane('discord-byte', pane(72))
      pollSessionsOnce(NOW + 3000)
      expect(mainSent()).toHaveLength(2)
    } finally { noteMainChannel('') }
  })

  test('unknown usage ("?") never alerts', () => {
    const info = seed({ ageMs: 1000, adapter: fakeAdapter({ usage: () => null }) })
    tmux.alive(info.tmuxName)
    pollSessionsOnce(NOW)
    expect(to(info, 'context')).toHaveLength(0)
  })
})

describe('auto handoff', () => {
  let asked: string[] = []
  let requests: string[] = []   // what each request told the session
  let sent: any[] = []           // each message as sent
  let timers: Array<{ fn: () => void; ms: number }> = []
  let origSendOrQueue: any
  let origSetTimeout: any
  beforeEach(() => {
    asked = []; requests = []; sent = []; timers = []
    origSendOrQueue = transport.sendOrQueue
    ;(transport as any).sendOrQueue = (sid: string, m: { content: string }) => { asked.push(sid); requests.push(m.content); sent.push(m) }
    process.env.AUTO_HANDOFF_CACHE = '1'
    process.env.AUTO_HANDOFF_FULL = '1'
    origSetTimeout = globalThis.setTimeout
    // Only the handoff retry timer is captured; everything else keeps its real delay.
    ;(globalThis as any).setTimeout = (fn: () => void, ms?: number, ...rest: unknown[]) =>
      ms === 3 * 60_000 ? (timers.push({ fn, ms }), 0) : origSetTimeout(fn, ms, ...rest)
  })
  afterEach(() => {
    globalThis.setTimeout = origSetTimeout
    ;(transport as any).sendOrQueue = origSendOrQueue
    delete process.env.AUTO_HANDOFF_CACHE
    delete process.env.AUTO_HANDOFF_FULL
    delete process.env.AUTO_HANDOFF_FULL_PCT
    delete process.env.AUTO_CONVERGE_PCT
    pendingPermissions.clear()
    _setHydraConfigForTesting(undefined)
  })

  const MIN = 60_000
  const session = (o: { pct?: () => number; live?: string; engine?: 'claude' | 'codex'; lastActive?: number; type?: SessionInfo['sessionType']; bridge?: boolean; policy?: SessionInfo['policy']; tmuxName?: string } = {}) => {
    const info = seed({
      ...(o.policy && { policy: o.policy }),
      ...(o.tmuxName && { tmuxName: o.tmuxName }),
      ageMs: OLD, lastActive: o.lastActive ?? NOW - 120 * MIN, engine: o.engine ?? 'claude', sessionType: o.type ?? 'thread_owner',
      adapter: fakeAdapter({
        usage: () => ({ usedTokens: 0, contextWindow: 0, percent: (o.pct ?? (() => 60))() }),
        turn: () => ({ activityAt: null, confirmedComplete: false, answer: () => null, live: o.live ?? 'idle' }),
      }),
    })
    if (o.bridge !== false) transport.bridges.set(info.sessionId, {} as any)
    return info
  }
  const LATER = NOW + 51 * MIN  // past the 50-minute idle line
  // The idle clock starts at the first poll that sees a session idle, so a first poll one minute in comes before the one under test.
  const pollAt = (t: number) => { pollSessionsOnce(NOW + MIN); pollSessionsOnce(t) }

  test('50%+ and untouched 50 min: asks once, tells the thread', () => {
    const info = session()
    pollAt(LATER)
    pollAt(LATER + MIN)
    expect(asked).toEqual([info.sessionId])
    expect(to(info, 'Asked')).toHaveLength(1)
  })

  test('below 50%: nothing; climbing back past it after a drop asks again', () => {
    let pct = 49
    const info = session({ pct: () => pct })
    pollAt(LATER)
    expect(asked).toEqual([])
    pct = 60; pollAt(LATER)
    pct = 40; pollAt(LATER)
    pct = 60; pollAt(LATER)
    expect(asked).toEqual([info.sessionId, info.sessionId])
  })

  test('touched less than 50 min ago: nothing', () => {
    session({ lastActive: LATER - 49 * MIN })
    pollAt(LATER)
    expect(asked).toEqual([])
  })

  test('a session seen for the first time (a daemon restart) is not idle for 50 minutes yet, however stale its lastActive', () => {
    session({ lastActive: NOW - 600 * MIN })
    pollSessionsOnce(LATER)
    expect(asked).toEqual([])
  })

  test('working, waiting on a permission, or a Codex session: nothing', () => {
    session({ live: 'working' })
    const waiting = session()
    pendingPermissions.set('req1', { tool_name: 't', description: 'd', input_preview: 'p', sessionId: waiting.sessionId })
    session({ engine: 'codex' })
    pollAt(LATER)
    expect(asked).toEqual([])
  })

  test('a guest session, or one with no bridge: nothing', () => {
    session({ type: 'thread_guest' })
    session({ bridge: false })
    pollAt(LATER)
    expect(asked).toEqual([])
  })

  test('a failed request does not stop the pass for the other sessions', () => {
    ;(transport as any).sendOrQueue = () => { throw new Error('disk full') }
    session()
    const crashed = seed({ ageMs: OLD })
    pollAt(LATER)
    expect(to(crashed, '💀')).toHaveLength(1)
    expect(stderr.join('')).toContain('auto-handoff failed')
  })

  test('both are off until their flag is 1: unset or 0 asks nothing', () => {
    session({ pct: () => 90 })
    delete process.env.AUTO_HANDOFF_CACHE
    delete process.env.AUTO_HANDOFF_FULL
    pollAt(LATER)
    process.env.AUTO_HANDOFF_CACHE = '0'
    process.env.AUTO_HANDOFF_FULL = '0'
    pollAt(LATER + MIN)
    expect(asked).toEqual([])
  })

  test('AUTO_HANDOFF_CACHE=1 alone turns on only the cache handoff', () => {
    delete process.env.AUTO_HANDOFF_FULL
    session({ pct: () => 95, lastActive: LATER - MIN })  // full-context only: needs the other flag
    const stale = session({ pct: () => 60 })
    pollAt(LATER)
    expect(asked).toEqual([stale.sessionId])
  })

  test('85%+ and idle: asks even when touched a minute ago, on any engine', () => {
    const claude = session({ pct: () => 85, lastActive: LATER - MIN })
    const codex = session({ pct: () => 90, lastActive: LATER - MIN, engine: 'codex' })
    pollAt(LATER)
    pollAt(LATER + MIN)
    expect(asked.sort()).toEqual([claude.sessionId, codex.sessionId].sort())
  })

  test('84%, or working, or a guest: the full handoff leaves it alone', () => {
    session({ pct: () => 84, lastActive: LATER - MIN })
    session({ pct: () => 95, live: 'working', lastActive: LATER - MIN })
    session({ pct: () => 95, type: 'thread_guest', lastActive: LATER - MIN })
    pollAt(LATER)
    expect(asked).toEqual([])
  })

  test('a session due for both is asked once, and a drop below 85% re-arms the full handoff', () => {
    let pct = 90
    const info = session({ pct: () => pct })
    pollAt(LATER)
    pollAt(LATER + MIN)
    expect(asked).toEqual([info.sessionId])
    pct = 60; pollAt(LATER)  // re-arms the full one; the cache one stays asked while above 50%
    pct = 90; pollAt(LATER)
    expect(asked).toEqual([info.sessionId, info.sessionId])
  })

  test('AUTO_HANDOFF_FULL=1 alone turns on only the full handoff', () => {
    delete process.env.AUTO_HANDOFF_CACHE
    const fresh = session({ pct: () => 95, lastActive: LATER - MIN })
    session({ pct: () => 60 })  // cache-only case: needs the other flag
    pollAt(LATER)
    expect(asked).toEqual([fresh.sessionId])
  })

  test('still the same session and no letter after 3 minutes: asks once more, and not a third time', () => {
    const info = session()
    pollAt(LATER)
    expect(timers).toHaveLength(1)
    timers[0].fn()
    expect(asked).toEqual([info.sessionId, info.sessionId])
    expect(timers).toHaveLength(1)  // the retry sets no timer of its own
  })

  test('no retry when the session wrote its letter, or is already gone', () => {
    const wrote = session()
    pollAt(LATER)
    const letter = requests[0].match(/path="([^"]+)"/)![1]
    writeFileSync(letter, '# Goal\nx')
    const gone = session()
    pollAt(LATER + MIN)
    registry.delete(gone.sessionId)
    for (const t of timers) t.fn()
    rmSync(letter, { force: true })
    expect(asked).toEqual([wrote.sessionId, gone.sessionId])
  })

  test('a manual handoff after the automatic ask keeps its model and note: no retry', async () => {
    const info = session()
    pollAt(LATER)
    await Bun.sleep(2)  // the letter path carries the millisecond
    requestHandoff(info, { channelId: info.threadId, threadId: info.threadId, requester: 'sam', options: { selection: { model: 'claude-opus-5-5', engine: 'claude' }, note: 'keep X' } })
    timers[0].fn()
    expect(asked).toHaveLength(2)
    expect(info.handoffSelection?.model).toBe('claude-opus-5-5')
    expect(info.handoffNote?.text).toBe('keep X')
  })

  test('an automatic ask leaves the model choice and note of a pending manual handoff alone', () => {
    const info = session()
    requestHandoff(info, { channelId: info.threadId, threadId: info.threadId, requester: 'sam', options: { selection: { model: 'claude-opus-5-5', engine: 'claude' }, note: 'keep X' } })
    pollAt(LATER)
    expect(asked).toHaveLength(2)
    expect(info.handoffSelection?.model).toBe('claude-opus-5-5')
    expect(info.handoffNote?.text).toBe('keep X')
  })

  test('the retry waits for the session to be idle: one that is busy again at 3 minutes is not asked a third time', () => {
    let live = 'idle'
    const info = seed({
      ageMs: OLD, lastActive: NOW - 120 * MIN, engine: 'claude',
      adapter: fakeAdapter({
        usage: () => ({ usedTokens: 0, contextWindow: 0, percent: 60 }),
        turn: () => ({ activityAt: null, confirmedComplete: false, answer: () => null, live }),
      }),
    })
    transport.bridges.set(info.sessionId, {} as any)
    pollAt(LATER)
    live = 'working'
    timers[0].fn()
    expect(asked).toEqual([info.sessionId])
  })

  test('the request an automatic ask sends does not claim anyone typed it', () => {
    session()
    pollAt(LATER)
    expect(requests[0]).toStartWith('[system] hydra is handing this thread off')
    expect(requests[0]).toContain('Open questions for the user;')
  })

  test('the retry skips a session that was messaged or called a tool after the ask', () => {
    const info = session()
    pollAt(LATER)
    info.lastActive = Date.now() + 1000
    timers[0].fn()
    expect(asked).toEqual([info.sessionId])
  })

  test('a session that only ran native tools is idle from the first poll that saw it idle, not from its last hydra activity', () => {
    const info = session()  // lastActive two hours before NOW
    pollSessionsOnce(NOW + 60 * MIN)
    pollSessionsOnce(NOW + 100 * MIN)
    expect(asked).toEqual([])
    pollSessionsOnce(NOW + 112 * MIN)
    expect(asked).toEqual([info.sessionId])
  })

  test('a poll that sees the session working restarts that clock', () => {
    let live = 'idle'
    const info = seed({
      ageMs: OLD, lastActive: NOW - 120 * MIN, engine: 'claude',
      adapter: fakeAdapter({
        usage: () => ({ usedTokens: 0, contextWindow: 0, percent: 60 }),
        turn: () => ({ activityAt: null, confirmedComplete: false, answer: () => null, live }),
      }),
    })
    transport.bridges.set(info.sessionId, {} as any)
    pollSessionsOnce(NOW + 60 * MIN)
    live = 'working'; pollSessionsOnce(NOW + 90 * MIN)
    live = 'idle'; pollSessionsOnce(NOW + 120 * MIN)
    pollSessionsOnce(NOW + 160 * MIN)
    expect(asked).toEqual([])
    pollSessionsOnce(NOW + 175 * MIN)
    expect(asked).toEqual([info.sessionId])
  })

  test('dropping below 50% resets the idle clock: the climb back starts a fresh one', () => {
    let pct = 60
    const info = session({ pct: () => pct })
    pollSessionsOnce(NOW + 60 * MIN)       // idle clock starts here
    pct = 40; pollSessionsOnce(NOW + 70 * MIN)
    pct = 60; pollSessionsOnce(NOW + 100 * MIN)  // fresh clock; the old one would make this 40 minutes
    pollSessionsOnce(NOW + 140 * MIN)
    expect(asked).toEqual([])
    pollSessionsOnce(NOW + 151 * MIN)
    expect(asked).toEqual([info.sessionId])
  })

  test('a request that threw before it went out is tried again on the next poll', () => {
    const info = session()
    let fail = true
    ;(transport as any).sendOrQueue = (sid: string) => { if (fail) throw new Error('disk full'); asked.push(sid) }
    pollAt(LATER)
    fail = false
    pollSessionsOnce(LATER + 5 * MIN)
    expect(asked).toEqual([info.sessionId])
  })

  test('a full-context request that threw before it went out is tried again on the next poll', () => {
    const info = session({ pct: () => 90, lastActive: LATER - MIN })
    let fail = true
    ;(transport as any).sendOrQueue = (sid: string) => { if (fail) throw new Error('disk full'); asked.push(sid) }
    pollAt(LATER)
    fail = false
    pollSessionsOnce(LATER + 5 * MIN)
    expect(asked).toEqual([info.sessionId])
  })

  test('the cache request also answers the full-context case: one ask when both become due together', () => {
    const info = session({ pct: () => 90 })
    pendingPermissions.set('req1', { tool_name: 't', description: 'd', input_preview: 'p', sessionId: info.sessionId })
    pollAt(LATER)
    expect(asked).toEqual([])
    pendingPermissions.clear()
    pollSessionsOnce(LATER + MIN)
    expect(asked).toEqual([info.sessionId])
  })

  test('AUTO_HANDOFF_FULL_PCT moves the full-handoff line', () => {
    process.env.AUTO_HANDOFF_FULL_PCT = '70'
    delete process.env.AUTO_HANDOFF_CACHE
    const at70 = session({ pct: () => 70, lastActive: LATER - MIN })
    session({ pct: () => 69, lastActive: LATER - MIN })
    pollAt(LATER)
    expect(asked).toEqual([at70.sessionId])
  })

  test('an AUTO_HANDOFF_FULL_PCT that is not a whole number 1-99 keeps 85', () => {
    delete process.env.AUTO_HANDOFF_CACHE
    for (const bad of ['abc', '0', '00', '100', '70.5', '0x46', '1e1', '+70', '-5', '']) {
      process.env.AUTO_HANDOFF_FULL_PCT = bad
      expect(envPercent('AUTO_HANDOFF_FULL_PCT', 85)).toBe(85)
    }
    process.env.AUTO_HANDOFF_FULL_PCT = ' 70 '
    expect(envPercent('AUTO_HANDOFF_FULL_PCT', 85)).toBe(70)
    process.env.AUTO_HANDOFF_FULL_PCT = '07'
    expect(envPercent('AUTO_HANDOFF_FULL_PCT', 85)).toBe(7)
    process.env.AUTO_HANDOFF_FULL_PCT = 'abc'
    session({ pct: () => 80, lastActive: LATER - MIN })
    pollAt(LATER)
    expect(asked).toEqual([])
  })

  test('a write-confined session is neither asked nor nudged under AUTO_HANDOFF_FULL=1, AUTO_HANDOFF_CACHE=1 and AUTO_CONVERGE_PCT: it has no handoff tool', () => {
    process.env.AUTO_CONVERGE_PCT = '50'
    const confined = { specialist: 'docs', restricted: false, id: 'writes:x', canOnlyWriteTo: { workdir: '/w', denyCommands: [], cannotRead: [], servers: [] } } as SessionInfo['policy']
    session({ pct: () => 90, policy: confined })
    const plain = session({ pct: () => 90 })
    pollAt(LATER)
    expect(asked).toEqual([plain.sessionId])
  })

  describe('a specialist\'s handoff_at_pct', () => {
    // hydra.toml as the poll reads it: only the specialists matter here.
    const withSpecialists = (...s: Array<Partial<Specialist> & { id: string }>) =>
      _setHydraConfigForTesting({ specialists: Object.fromEntries(s.map(x => [x.id, { workdir: '/w', reachableBy: [], sessions: 'shared', maxSessions: 20, restricted: false, renamedFrom: [], ...x }])) } as unknown as HydraConfig)
    const of = (specialist: string): SessionInfo['policy'] => ({ specialist, restricted: false, id: 'operator' })
    beforeEach(() => { delete process.env.AUTO_HANDOFF_CACHE; delete process.env.AUTO_HANDOFF_FULL })

    test('handoff_at_pct = 30 asks an idle session at 30% with AUTO_HANDOFF_FULL unset, and not at 29%', () => {
      withSpecialists({ id: 'ops', handoffAtPct: 30 })
      let pct = 29
      const info = session({ pct: () => pct, policy: of('ops'), lastActive: LATER - MIN })
      pollAt(LATER)
      expect(asked).toEqual([])
      pct = 30; pollAt(LATER + MIN)
      expect(asked).toEqual([info.sessionId])
      expect(stderr.join('')).toContain(`full handoff: ${info.tmuxName} at 30%`)
    })

    test('a specialist without it is not asked (AUTO_HANDOFF_FULL unset), and a plain session is not either', () => {
      withSpecialists({ id: 'ops', handoffAtPct: 30 }, { id: 'docs' })
      session({ pct: () => 90, policy: of('docs'), lastActive: LATER - MIN })
      session({ pct: () => 90, lastActive: LATER - MIN })
      pollAt(LATER)
      expect(asked).toEqual([])
    })

    test('a specialist without it keeps the env line: AUTO_HANDOFF_FULL=1 asks it at 85%, not at 30%', () => {
      process.env.AUTO_HANDOFF_FULL = '1'
      withSpecialists({ id: 'docs' })
      const at85 = session({ pct: () => 85, policy: of('docs'), lastActive: LATER - MIN })
      session({ pct: () => 30, policy: of('docs'), lastActive: LATER - MIN })
      pollAt(LATER)
      expect(asked).toEqual([at85.sessionId])
    })

    test('it wins over the env line both ways: AUTO_HANDOFF_FULL=0, and AUTO_HANDOFF_FULL_PCT=20 does not ask at 25%', () => {
      process.env.AUTO_HANDOFF_FULL = '0'
      withSpecialists({ id: 'ops', handoffAtPct: 30 })
      const at30 = session({ pct: () => 30, policy: of('ops'), lastActive: LATER - MIN })
      process.env.AUTO_HANDOFF_FULL_PCT = '20'
      session({ pct: () => 25, policy: of('ops'), lastActive: LATER - MIN })
      pollAt(LATER)
      expect(asked).toEqual([at30.sessionId])
    })

    test('the same idle rule: a working session at its line is not asked', () => {
      withSpecialists({ id: 'ops', handoffAtPct: 30 })
      session({ pct: () => 50, policy: of('ops'), live: 'working', lastActive: LATER - MIN })
      pollAt(LATER)
      expect(asked).toEqual([])
    })

    test('a session born under an old id finds its specialist through renamed_from', () => {
      withSpecialists({ id: 'ops', handoffAtPct: 30, renamedFrom: ['operations'] })
      const info = session({ pct: () => 40, policy: of('operations'), lastActive: LATER - MIN })
      pollAt(LATER)
      expect(asked).toEqual([info.sessionId])
    })

    test('a session with no stored policy finds its specialist as every other setting does (here: a per-conversation session by its name)', () => {
      withSpecialists({ id: 'crm', handoffAtPct: 30, sessions: 'per-conversation' })
      const info = session({ pct: () => 40, tmuxName: 'crm_c0abc-1-2', lastActive: LATER - MIN })
      pollAt(LATER)
      expect(asked).toEqual([info.sessionId])
    })

    test('a session born write-confined is never asked by it, even after hydra.toml drops can_only_write_to and adds handoff_at_pct: it has no handoff tool', () => {
      withSpecialists({ id: 'ops', handoffAtPct: 30 })
      const confined = { specialist: 'ops', restricted: false, id: 'writes:x', canOnlyWriteTo: { workdir: '/w', denyCommands: [], cannotRead: [], servers: [] } } as SessionInfo['policy']
      session({ pct: () => 40, policy: confined, lastActive: LATER - MIN })
      pollAt(LATER)
      expect(asked).toEqual([])
    })

    test('a change to handoff_at_pct reaches a running session on the next poll', () => {
      withSpecialists({ id: 'ops', handoffAtPct: 50 })
      const info = session({ pct: () => 40, policy: of('ops'), lastActive: LATER - MIN })
      pollAt(LATER)
      expect(asked).toEqual([])
      withSpecialists({ id: 'ops', handoffAtPct: 30 })
      pollSessionsOnce(LATER + MIN)
      expect(asked).toEqual([info.sessionId])
    })

    test('it is not part of the launch policy: adding or changing it drifts nothing', () => {
      const policyWith = (handoffAtPct?: number) => { withSpecialists({ id: 'ops', ...(handoffAtPct !== undefined && { handoffAtPct }) }); return bornPolicy('ops') }
      expect(policyDrifted(policyWith(undefined), policyWith(30))).toEqual([])
      expect(policyDrifted(policyWith(30), policyWith(60))).toEqual([])
    })

    test('the converge nudge names the specialist\'s line', () => {
      process.env.AUTO_CONVERGE_PCT = '20'
      withSpecialists({ id: 'ops', handoffAtPct: 30 })
      session({ pct: () => 25, policy: of('ops'), lastActive: LATER - MIN })
      pollAt(LATER)
      expect(requests.filter(r => r.includes('converg'))).toEqual([expect.stringContaining('At 30% hydra asks you to hand off.')])
    })
  })

  describe('handoff_protocol = "kill_and_respawn"', () => {
    const withSpecialists = (...s: Array<Partial<Specialist> & { id: string }>) =>
      _setHydraConfigForTesting({ specialists: Object.fromEntries(s.map(x => [x.id, { workdir: '/w', reachableBy: [], sessions: 'shared', maxSessions: 20, restricted: false, renamedFrom: [], ...x }])) } as unknown as HydraConfig)
    const of = (specialist: string): SessionInfo['policy'] => ({ specialist, restricted: false, id: 'operator' })
    const restrictedOf = (specialist: string) => ({ specialist, restricted: true, id: 'restricted:x', workdir: '/w', tools: ['Read'], servers: [] }) as unknown as SessionInfo['policy']
    let restarted: string[] = []
    const realIO = { ...autoHandoffIO }
    beforeEach(() => {
      delete process.env.AUTO_HANDOFF_CACHE; delete process.env.AUTO_HANDOFF_FULL
      restarted = []
      autoHandoffIO.killAndRespawn = async (info: SessionInfo) => { restarted.push(info.sessionId) }
    })
    afterEach(() => Object.assign(autoHandoffIO, realIO))

    test('an idle session at its line is restarted fresh, and is sent no handoff request (no letter)', () => {
      withSpecialists({ id: 'ops', handoffAtPct: 30, handoffProtocol: 'kill_and_respawn' })
      let pct = 29
      const info = session({ pct: () => pct, policy: of('ops'), lastActive: LATER - MIN })
      pollAt(LATER)
      expect(restarted).toEqual([])
      pct = 30; pollAt(LATER + MIN)
      expect(restarted).toEqual([info.sessionId])
      expect(asked).toEqual([])
      expect(to(info, 'Asked')).toHaveLength(0)
    })

    // The idle check before a restart reads the status file afresh: one read kept for the whole pass would be from before the turn.
    test.each([['just written', 0], ['long unchanged, so remembered', 60_000]])('a session that starts a turn during the pass is not restarted (its status file %s)', (_when, ago) => {
      setSystemTime(new Date(Date.now() + ago))
      withSpecialists({ id: 'ops', handoffAtPct: 30, handoffProtocol: 'kill_and_respawn' })
      const dir = join(process.env.CLAUDE_CONFIG_DIR ?? claudeConfigDir(), 'sessions'); mkdirSync(dir, { recursive: true })
      const f = join(dir, 'probe.json')
      const real = engines.claude
      const turn = (i: any, ms: number) => real.turn(i, ms)
      const first = seed({ ageMs: OLD, lastActive: LATER - MIN, adapter: fakeAdapter({ turn, usage: (i: any) => {
        real.turnEndedAt(i) // a status lookup early in the pass, as usage() makes one
        // The second session starts a turn while the pass is still running.
        rewrite(f, JSON.stringify({ pid: process.pid, sessionId: 'c', status: 'busy', tmux: `${second.tmuxName}:@1.%1` }))
        return null } } as any) })
      const second = seed({ ageMs: OLD, lastActive: LATER - MIN, policy: of('ops'), adapter: fakeAdapter({ turn, usage: () => ({ usedTokens: 0, contextWindow: 0, percent: 40 }) } as any) })
      writeFileSync(f, JSON.stringify({ pid: process.pid, sessionId: 'c', status: 'idle', tmux: `${second.tmuxName}:@1.%1` }))
      for (const x of [first, second]) transport.bridges.set(x.sessionId, {} as any)
      try { pollSessionsOnce(LATER); expect(restarted).toEqual([]) } finally { rmSync(f, { force: true }) }
    })

    test('a busy session at its line waits, and is restarted once it is idle', () => {
      withSpecialists({ id: 'ops', handoffAtPct: 30, handoffProtocol: 'kill_and_respawn' })
      let live = 'working'
      const info = seed({
        ageMs: OLD, lastActive: LATER - MIN, engine: 'claude', sessionType: 'thread_owner', policy: of('ops'),
        adapter: fakeAdapter({ usage: () => ({ usedTokens: 0, contextWindow: 0, percent: 40 }), turn: () => ({ activityAt: null, confirmedComplete: false, answer: () => null, live }) }),
      })
      transport.bridges.set(info.sessionId, {} as any)
      pollAt(LATER)
      expect(restarted).toEqual([])
      live = 'idle'
      pollSessionsOnce(LATER + MIN)
      expect(restarted).toEqual([info.sessionId])
    })

    test('a restricted session, which has no handoff tool, is restarted at its line', () => {
      withSpecialists({ id: 'ops', restricted: true, handoffAtPct: 25, handoffProtocol: 'kill_and_respawn' } as Partial<Specialist> & { id: string })
      const info = session({ pct: () => 25, policy: restrictedOf('ops'), lastActive: LATER - MIN })
      pollAt(LATER)
      expect(restarted).toEqual([info.sessionId])
      expect(asked).toEqual([])
    })

    test('without the key, the same session is asked for a letter: the default is unchanged', () => {
      withSpecialists({ id: 'ops', handoffAtPct: 30 })
      const info = session({ pct: () => 30, policy: of('ops'), lastActive: LATER - MIN })
      pollAt(LATER)
      expect(restarted).toEqual([])
      expect(asked).toEqual([info.sessionId])
    })

    test('the env line governs a specialist with no handoff_at_pct, and its protocol still decides what happens there', () => {
      process.env.AUTO_HANDOFF_FULL = '1'
      withSpecialists({ id: 'ops', handoffProtocol: 'kill_and_respawn' })
      const info = session({ pct: () => 85, policy: of('ops'), lastActive: LATER - MIN })
      pollAt(LATER)
      expect(restarted).toEqual([info.sessionId])
      expect(asked).toEqual([])
    })

    test('a per-conversation session is restarted by its own name', () => {
      withSpecialists({ id: 'crm', handoffAtPct: 30, handoffProtocol: 'kill_and_respawn', sessions: 'per-conversation' })
      const info = session({ pct: () => 40, tmuxName: 'crm_c0abc-1-2', lastActive: LATER - MIN })
      pollAt(LATER)
      expect(restarted).toEqual([info.sessionId])
    })

    test('a guest in the thread is never restarted: only the specialist\'s own sessions are', () => {
      withSpecialists({ id: 'ops', handoffAtPct: 30, handoffProtocol: 'kill_and_respawn' })
      session({ pct: () => 40, policy: of('ops'), type: 'thread_guest', lastActive: LATER - MIN })
      pollAt(LATER)
      expect(restarted).toEqual([])
    })

    test('it is never told to converge: there is no letter to write toward', () => {
      process.env.AUTO_CONVERGE_PCT = '20'
      withSpecialists({ id: 'ops', handoffAtPct: 30, handoffProtocol: 'kill_and_respawn' })
      session({ pct: () => 25, policy: of('ops'), lastActive: LATER - MIN })
      pollAt(LATER)
      expect(requests.filter(r => r.includes('converg'))).toEqual([])
    })
  })

  describe('converge nudge', () => {
    const nudges = () => requests.filter(r => r.includes('converg'))
    beforeEach(() => { delete process.env.AUTO_HANDOFF_CACHE; delete process.env.AUTO_HANDOFF_FULL })

    test('off unless AUTO_CONVERGE_PCT is set', () => {
      session({ pct: () => 60, lastActive: LATER - MIN })
      pollAt(LATER)
      expect(requests).toEqual([])
    })

    test('told once per climb, working or not; a drop below re-arms it', () => {
      process.env.AUTO_CONVERGE_PCT = '50'
      let pct = 55
      const info = session({ pct: () => pct, live: 'working', lastActive: LATER - MIN })
      pollAt(LATER)
      pollAt(LATER + MIN)
      expect(asked).toEqual([info.sessionId])
      expect(nudges()[0]).toContain('55% context')
      expect(nudges()[0]).toContain('Hand off at the next natural break.')
      expect(nudges()[0]).toContain('phase "complete"')
      expect(sent[0]).toMatchObject({ type: 'notification', meta: { chat_id: info.threadId, user: 'system' } })
      pct = 40; pollAt(LATER)
      pct = 52; pollAt(LATER)
      expect(asked).toEqual([info.sessionId, info.sessionId])
    })

    test('names the full-handoff line when that handoff is on', () => {
      process.env.AUTO_CONVERGE_PCT = '50'
      process.env.AUTO_HANDOFF_FULL = '1'
      process.env.AUTO_HANDOFF_FULL_PCT = '70'
      session({ pct: () => 55, lastActive: LATER - MIN })
      pollAt(LATER)
      expect(nudges()).toHaveLength(1)
      expect(nudges()[0]).toContain('At 70% hydra asks you to hand off')
    })

    test('not sent to a guest, a session with no bridge, or one already asked to hand off', () => {
      process.env.AUTO_CONVERGE_PCT = '50'
      process.env.AUTO_HANDOFF_FULL = '1'
      session({ pct: () => 60, type: 'thread_guest' })
      session({ pct: () => 60, bridge: false })
      const full = session({ pct: () => 90, lastActive: LATER - MIN })
      pollAt(LATER)
      expect(asked).toEqual([full.sessionId])
      expect(nudges()).toEqual([])
    })

    test('a handoff ask is forgotten once context drops below the converge line, so the next climb is told', () => {
      process.env.AUTO_CONVERGE_PCT = '50'
      process.env.AUTO_HANDOFF_FULL = '1'
      let pct = 90
      const info = session({ pct: () => pct, lastActive: LATER - MIN })
      pollAt(LATER)
      expect(asked).toEqual([info.sessionId])
      expect(nudges()).toEqual([])
      pct = 40; pollAt(LATER + MIN)
      pct = 60; pollAt(LATER + 2 * MIN)
      expect(nudges()).toHaveLength(1)
    })

    test('with both handoffs on, a full ask does not mute the nudge on a later climb above the cache line', () => {
      process.env.AUTO_HANDOFF_CACHE = '1'
      process.env.AUTO_HANDOFF_FULL = '1'
      process.env.AUTO_HANDOFF_FULL_PCT = '70'
      process.env.AUTO_CONVERGE_PCT = '60'
      let pct = 72
      const info = session({ pct: () => pct, lastActive: LATER - MIN })
      pollAt(LATER)   // full ask at 72 (which also marks the cache set)
      expect(asked).toEqual([info.sessionId])
      expect(nudges()).toEqual([])
      pct = 55; pollAt(LATER + MIN)   // /compact: below converge and full, still above the cache line's 50
      pct = 62; pollAt(LATER + 2 * MIN)
      expect(nudges()).toHaveLength(1)
    })

    test('a converge line at or above the full line: the text says the handoff comes when idle, not at a passed line', () => {
      process.env.AUTO_CONVERGE_PCT = '90'
      process.env.AUTO_HANDOFF_FULL = '1'
      session({ pct: () => 92, live: 'working', lastActive: LATER - MIN })  // working: the full ask waits
      pollAt(LATER)
      expect(nudges()).toHaveLength(1)
      expect(nudges()[0]).toContain('the next time you are idle')
      expect(nudges()[0]).not.toContain('At 85%')
    })

    test('a converge line above the full line, after an ignored full ask: the text does not promise another ask', () => {
      process.env.AUTO_CONVERGE_PCT = '90'
      process.env.AUTO_HANDOFF_FULL = '1'
      let pct = 86
      const info = session({ pct: () => pct, lastActive: LATER - MIN })
      pollAt(LATER)   // the full ask at 86
      expect(asked).toEqual([info.sessionId])
      pct = 91; pollAt(LATER + MIN)
      expect(nudges()).toHaveLength(1)
      expect(nudges()[0]).toContain('Hydra has already asked you to hand off: do it at the next natural break.')
      expect(nudges()[0]).toContain('phase "complete"')
    })

    test('an automatic ask made below the converge line does not mute the nudge when the session climbs to it', () => {
      process.env.AUTO_CONVERGE_PCT = '70'
      delete process.env.AUTO_HANDOFF_FULL
      process.env.AUTO_HANDOFF_CACHE = '1'
      let pct = 55
      const info = session({ pct: () => pct, lastActive: LATER - 60 * MIN })
      pollAt(LATER); pollAt(LATER + 5 * MIN)   // the cache ask at 55
      expect(asked).toEqual([info.sessionId])
      pct = 72; pollAt(LATER + 10 * MIN)
      expect(nudges()).toHaveLength(1)
    })

    test('a local converge.md replaces the text, with {{pct}} and {{full}} filled', () => {
      process.env.AUTO_CONVERGE_PCT = '50'
      mkdirSync(HANDOFF_TEMPLATE_DIR, { recursive: true })
      const file = join(HANDOFF_TEMPLATE_DIR, 'converge.md')
      writeFileSync(file, 'Local: {{session}} converge now at {{pct}}% (full line: "{{full}}"). {{then}}')
      try {
        const info = session({ pct: () => 61, lastActive: LATER - MIN })
        pollAt(LATER)
        expect(nudges()).toEqual([expect.stringContaining(`Local: ${info.tmuxName} converge now at 61% (full line: ""). Hand off at the next natural break.`)])
        expect(nudges()[0]).toContain('phase "complete"')
        process.env.AUTO_HANDOFF_FULL = '1'
        process.env.AUTO_HANDOFF_FULL_PCT = '70'
        const past = session({ pct: () => 75, live: 'working', lastActive: LATER - MIN })
        pollAt(LATER)
        expect(nudges()[1]).toContain(`Local: ${past.tmuxName} converge now at 75% (full line: "70"). Hydra asks you to hand off the next time you are idle.`)
        expect(nudges()[1]).toContain('phase "complete"')
      } finally { rmSync(file) }
    })
  })

  describe('finished sessions (progress complete)', () => {
    const completeProgress = (over: Partial<NonNullable<SessionInfo['progress']>> = {}): NonNullable<SessionInfo['progress']> => ({
      inFlight: 'done', next: 'none', needsYou: [], at: NOW, phase: ['complete'], ...over,
    })

    test('complete progress skips converge nudge, full handoff, and cache handoff (one or two complete tracks)', () => {
      process.env.AUTO_CONVERGE_PCT = '50'
      const one = session({ pct: () => 90 })
      one.progress = completeProgress()
      const two = session({ pct: () => 90 })
      two.progress = completeProgress({ phase: ['complete', 'complete'] })
      pollAt(LATER)
      expect(asked).toEqual([])
      expect(requests).toEqual([])
    })

    test('incomplete phase, non-empty needs_you, or an owed report is NOT complete and still gets asked', () => {
      delete process.env.AUTO_HANDOFF_CACHE
      const fixed = session({ pct: () => 90, lastActive: LATER - MIN })
      fixed.progress = completeProgress({ phase: ['fixed'] })
      const mixed = session({ pct: () => 90, lastActive: LATER - MIN })
      mixed.progress = completeProgress({ phase: ['complete', 'deciding'] })
      const needs = session({ pct: () => 90, lastActive: LATER - MIN })
      needs.progress = completeProgress({ needsYou: ['approve PR'] })
      const owes = session({ pct: () => 90, lastActive: LATER - MIN })
      owes.progress = completeProgress()
      owes.reportOwedSince = NOW
      pollAt(LATER)
      expect(asked.sort()).toEqual([fixed.sessionId, mixed.sessionId, needs.sessionId, owes.sessionId].sort())
    })

    test('moving phase off complete re-arms converge nudge on the next poll', () => {
      process.env.AUTO_CONVERGE_PCT = '50'
      delete process.env.AUTO_HANDOFF_FULL
      delete process.env.AUTO_HANDOFF_CACHE
      const nudged = session({ pct: () => 55, lastActive: LATER - MIN })
      nudged.progress = completeProgress()
      pollAt(LATER)
      expect(asked).toEqual([])
      nudged.progress = completeProgress({ phase: ['investigating'] })
      pollSessionsOnce(LATER + MIN)
      expect(asked).toEqual([nudged.sessionId])
    })

    test('moving phase off complete re-arms full handoff on the next poll (even after an earlier ask)', () => {
      delete process.env.AUTO_CONVERGE_PCT
      delete process.env.AUTO_HANDOFF_CACHE
      process.env.AUTO_HANDOFF_FULL = '1'
      const full = session({ pct: () => 90, lastActive: LATER - MIN })
      pollAt(LATER)
      expect(asked).toEqual([full.sessionId])
      full.progress = completeProgress()
      pollSessionsOnce(LATER + MIN)
      full.progress = completeProgress({ phase: ['fixing'] })
      pollSessionsOnce(LATER + 2 * MIN)
      expect(asked).toEqual([full.sessionId, full.sessionId])
    })

    test('moving phase off complete re-arms cache handoff (idle clock starts fresh off complete)', () => {
      delete process.env.AUTO_CONVERGE_PCT
      delete process.env.AUTO_HANDOFF_FULL
      process.env.AUTO_HANDOFF_CACHE = '1'
      const cached = session({ pct: () => 60, lastActive: NOW - 120 * MIN })
      cached.progress = completeProgress()
      pollSessionsOnce(NOW + MIN)
      pollSessionsOnce(NOW + 60 * MIN)
      expect(asked).toEqual([])
      cached.progress = completeProgress({ phase: ['fixing'] })
      pollSessionsOnce(NOW + 61 * MIN)
      expect(asked).toEqual([])
      pollSessionsOnce(NOW + 112 * MIN)
      expect(asked).toEqual([cached.sessionId])
    })

    test('context alert does not promise an automatic letter handoff for a complete session, and still reports kill_and_respawn', async () => {
      const { automaticHandoffSentence } = await import('../../app/auto-handoff.js')
      process.env.AUTO_HANDOFF_FULL = '1'
      const letter = session({ pct: () => 90, lastActive: LATER - MIN })
      expect(automaticHandoffSentence(letter)).toContain('asks it to hand off')
      letter.progress = completeProgress()
      expect(automaticHandoffSentence(letter)).toBe('')

      _setHydraConfigForTesting({
        specialists: {
          router: { workdir: '/w', reachableBy: [], sessions: 'shared', maxSessions: 20, restricted: false, renamedFrom: [], handoffAtPct: 30, handoffProtocol: 'kill_and_respawn' },
        },
      } as unknown as HydraConfig)
      const kr = session({ pct: () => 35, policy: { specialist: 'router', restricted: false, id: 'operator' }, lastActive: LATER - MIN })
      kr.progress = completeProgress()
      expect(automaticHandoffSentence(kr)).toContain('restarts it fresh')
    })

    test('automatic ask tells finished sessions to set phase "complete" instead of writing a letter (built-in and local departing.md), and the 3-minute retry skips one that does', () => {
      delete process.env.AUTO_HANDOFF_CACHE
      const info = session({ pct: () => 90, lastActive: LATER - MIN })
      pollAt(LATER)
      expect(requests[0]).toContain('phase "complete"')
      expect(requests[0]).toContain('do not write a letter')
      // Session sets complete without bumping lastActive (e.g. via CLI or same-ms clock): the 3-minute retry must skip it.
      info.progress = completeProgress()
      timers[0].fn()
      expect(asked).toEqual([info.sessionId])

      // Local departing.md still carries the escape sentence on automatic asks, and NOT on operator-typed handoffs.
      mkdirSync(HANDOFF_TEMPLATE_DIR, { recursive: true })
      const file = join(HANDOFF_TEMPLATE_DIR, 'departing.md')
      writeFileSync(file, 'Local departing for {{session}} -> {{artifact}}')
      try {
        const autoInfo = session({ pct: () => 90, lastActive: LATER - MIN })
        pollAt(LATER + MIN)
        const autoReq = requests.find(r => r.includes(`Local departing for ${autoInfo.tmuxName}`))!
        expect(autoReq).toContain('phase "complete"')

        requestHandoff(info, { channelId: info.threadId, threadId: info.threadId, requester: 'the-operator' })
        const manualReq = requests.at(-1)!
        expect(manualReq).toBe(`Local departing for ${info.tmuxName} -> ${info.handoffArtifact}`)
        expect(manualReq).not.toContain('phase "complete"')
      } finally { rmSync(file) }
    })

    test('kill_and_respawn specialists still restart fresh even when their progress is complete', () => {
      delete process.env.AUTO_HANDOFF_CACHE
      delete process.env.AUTO_HANDOFF_FULL
      _setHydraConfigForTesting({
        specialists: {
          router: { workdir: '/w', reachableBy: [], sessions: 'shared', maxSessions: 20, restricted: false, renamedFrom: [], handoffAtPct: 30, handoffProtocol: 'kill_and_respawn' },
        },
      } as unknown as HydraConfig)
      const restarted: string[] = []
      const realIO = { ...autoHandoffIO }
      autoHandoffIO.killAndRespawn = async (i: SessionInfo) => { restarted.push(i.sessionId) }
      try {
        const info = session({ pct: () => 35, policy: { specialist: 'router', restricted: false, id: 'operator' }, lastActive: LATER - MIN })
        info.progress = completeProgress()
        pollAt(LATER)
        expect(restarted).toEqual([info.sessionId])
      } finally {
        Object.assign(autoHandoffIO, realIO)
      }
    })
  })
})
