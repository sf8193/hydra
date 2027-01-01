import { describe, expect, test } from 'bun:test'
import { isSessionWorking, isSessionWorkingAsync, sessionLiveAsync } from '../../sessions/session-activity.js'
import { engines } from '../../sessions/engine-instances.js'
import { CLAUDE_WORKING_SILENCE_S } from '../../engines/claude-engine.js'
import { defaultClaudeTurnSources } from '../../engines/claude-transcript.js'
import { liveStateOf } from '../../engines/claude-status.js'
import { fakeAdapter } from './test-harness.js'
import { codexHomeDir } from '../../engines/codex-engine-adapter.js'
import { codexStateFile, codexStateDir } from '../../engines/codex-session.js'
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { withFakeTmux } from './fake-tmux.js'
import type { SessionInfo } from '../../sessions/registry.js'
import type { LiveState } from '../../engines/engine-adapter.js'

const withLive = (live: LiveState | null, extra: Partial<SessionInfo> = {}) =>
  ({ sessionId: 's1', tmuxName: 'cedar', adapter: fakeAdapter({ turn: () => ({ live, activityAt: null, confirmedComplete: false, answer: () => null }) }), ...extra }) as unknown as SessionInfo

describe('isSessionWorking', () => {
  test('sessionLiveAsync passes the engine\'s backgroundWork through, and leaves it out when absent', async () => {
    const withBackground = { sessionId: 's1', tmuxName: 'cedar', adapter: fakeAdapter({ turn: () => ({ live: null, backgroundWork: true, activityAt: null, confirmedComplete: false, answer: () => null }) }) } as unknown as SessionInfo
    const tmux = withFakeTmux()
    try {
      expect(await sessionLiveAsync(withBackground)).toMatchObject({ live: null, background: true })
      expect((await sessionLiveAsync(withLive('idle'))).background).toBeUndefined()
    } finally { tmux.restore() }
  })

  test('sessionLiveAsync passes the provider state through alongside working', async () => {
    const fake = withFakeTmux()
    try {
      fake.activity('cedar', Math.floor(Date.now() / 1000) - 120)
      expect(await sessionLiveAsync(withLive('blocked'))).toEqual({ live: 'blocked', working: false })
      expect(await sessionLiveAsync(withLive('idle'))).toEqual({ live: 'idle', working: false })
      expect(await sessionLiveAsync(withLive(null))).toEqual({ live: null, working: false })
    } finally { fake.restore() }
  })
  test('the provider signal decides when it has one; tmux is not consulted', async () => {
    const fake = withFakeTmux()
    try {
      fake.activity('cedar', Math.floor(Date.now() / 1000)) // pane looks active
      expect(isSessionWorking(withLive('working'))).toBe(true)
      for (const live of ['idle', 'blocked'] as const) {
        expect(isSessionWorking(withLive(live))).toBe(false)
        expect(await isSessionWorkingAsync(withLive(live))).toBe(false)
      }
      expect(fake.calls().filter(c => c.startsWith('display'))).toEqual([])
    } finally { fake.restore() }
  })
  test('unknown provider signal falls back to tmux activity in the last 60s', async () => {
    const fake = withFakeTmux()
    try {
      const now = Math.floor(Date.now() / 1000)
      fake.activity('cedar', now - 10)
      expect(isSessionWorking(withLive(null))).toBe(true)
      expect(await isSessionWorkingAsync(withLive(null))).toBe(true)
      fake.activity('cedar', now - 120)
      expect(isSessionWorking(withLive(null))).toBe(false)
      expect(await isSessionWorkingAsync(withLive(null))).toBe(false)
    } finally { fake.restore() }
  })
  test('a working claim from an engine with a silence limit holds only while the pane was active within it (hung busy)', async () => {
    const fake = withFakeTmux()
    try {
      const now = Math.floor(Date.now() / 1000)
      const limited = () => ({ sessionId: 's1', tmuxName: 'cedar', adapter: fakeAdapter({ turn: () => ({ live: 'working', workingSilenceLimitS: 600, activityAt: null, confirmedComplete: false, answer: () => null }) }) }) as unknown as SessionInfo
      fake.activity('cedar', now - 300) // 5 min ago: inside the limit (and outside the 60s fallback window)
      expect(isSessionWorking(limited())).toBe(true)
      expect(await isSessionWorkingAsync(limited())).toBe(true)
      fake.activity('cedar', now - 700) // silent past the limit: a hung busy
      expect(isSessionWorking(limited())).toBe(false)
      expect(await isSessionWorkingAsync(limited())).toBe(false)
      // tmux cannot answer (no such window / error): unknown is not silence, the claim stands
      const gone = () => ({ sessionId: 's1', tmuxName: 'no-such-window', adapter: fakeAdapter({ turn: () => ({ live: 'working', workingSilenceLimitS: 600, activityAt: null, confirmedComplete: false, answer: () => null }) }) }) as unknown as SessionInfo
      expect(isSessionWorking(gone())).toBe(true)
      expect(await isSessionWorkingAsync(gone())).toBe(true)
      // no limit advertised (Codex): the claim stands whatever the pane says
      expect(isSessionWorking(withLive('working'))).toBe(true)
      expect(await isSessionWorkingAsync(withLive('working'))).toBe(true)
    } finally { fake.restore() }
  })
  test('no adapter, or an adapter that throws, is unknown (tmux fallback), never an exception', () => {
    const fake = withFakeTmux()
    try {
      fake.activity('cedar', Math.floor(Date.now() / 1000))
      expect(isSessionWorking({ sessionId: 's1', tmuxName: 'cedar' } as SessionInfo)).toBe(true) // no adapter: tmux says active
      const boom = { sessionId: 's1', tmuxName: 'cedar', adapter: fakeAdapter({ turn: () => { throw new Error('x') } }) } as unknown as SessionInfo
      expect(isSessionWorking(boom)).toBe(true)
    } finally { fake.restore() }
  })
})

describe('adapter live state', () => {
  test('liveStateOf: busy/idle/waiting map; anything else, shell included, is unknown', () => {
    expect(['busy', 'shell', 'idle', 'waiting', 'weird', ''].map(liveStateOf)).toEqual(['working', null, 'idle', 'blocked', null, null])
  })
  test('claude: read from the status file, null when unreadable, lazily', () => {
    const fake = withFakeTmux(); fake.activity('cedar', Math.floor(Date.now() / 1000))
    const saved = { ...defaultClaudeTurnSources }
    let reads = 0
    let status: { sessionId: string; status: string } | null = { sessionId: 'c', status: 'busy' }
    Object.assign(defaultClaudeTurnSources, { readClaudeStatus: (n: string) => { reads++; return n === 'cedar' ? status : null } })
    try {
      const info = { sessionId: 's1', tmuxName: 'cedar' } as SessionInfo
      const t = engines.claude.turn(info, 0)
      expect(reads).toBe(0)
      expect(t.live).toBe('working')
      status = { sessionId: 'c', status: 'waiting' }
      expect(engines.claude.turn(info, 0).live).toBe('blocked')
      status = null
      expect(engines.claude.turn(info, 0).live).toBeNull()
      status = { sessionId: 'c', status: 'shell' }
      expect(engines.claude.turn(info, 0).live).toBeNull()
    } finally { Object.assign(defaultClaudeTurnSources, saved); fake.restore() }
  })
  test('claude shell (idle with a background shell): working only while the pane was active in the last 60s', async () => {
    const fake = withFakeTmux()
    const saved = { ...defaultClaudeTurnSources }
    Object.assign(defaultClaudeTurnSources, { readClaudeStatus: (n: string) => n === 'cedar' ? { sessionId: 'c', status: 'shell' } : null })
    try {
      const info = { sessionId: 's1', tmuxName: 'cedar', adapter: engines.claude } as unknown as SessionInfo
      const now = Math.floor(Date.now() / 1000)
      fake.activity('cedar', now - 10)
      expect(isSessionWorking(info)).toBe(true)
      expect(await isSessionWorkingAsync(info)).toBe(true)
      fake.activity('cedar', now - 120)
      expect(isSessionWorking(info)).toBe(false)
      expect(await isSessionWorkingAsync(info)).toBe(false)
    } finally { Object.assign(defaultClaudeTurnSources, saved); fake.restore() }
  })
  test('claude: live reports working from the status file alone; the engine advertises the silence limit', () => {
    const fake = withFakeTmux()
    const saved = { ...defaultClaudeTurnSources }
    Object.assign(defaultClaudeTurnSources, { readClaudeStatus: (n: string) => n === 'cedar' ? { sessionId: 'c', status: 'busy' } : null })
    try {
      fake.activity('cedar', Math.floor(Date.now() / 1000) - CLAUDE_WORKING_SILENCE_S - 60) // pane silent past the limit
      const t = engines.claude.turn({ sessionId: 's1', tmuxName: 'cedar' } as SessionInfo, 0)
      expect(t.live).toBe('working') // no tmux in the adapter: isSessionWorking bounds it
      expect(t.workingSilenceLimitS).toBe(CLAUDE_WORKING_SILENCE_S)
      expect(fake.calls().filter(c => c.startsWith('display'))).toEqual([])
    } finally { Object.assign(defaultClaudeTurnSources, saved); fake.restore() }
  })
  test('claude: live shares the outcome snapshot with confirmedComplete (one status read per turn object)', () => {
    const fake = withFakeTmux(); fake.activity('cedar', Math.floor(Date.now() / 1000))
    const saved = { ...defaultClaudeTurnSources }
    let reads = 0
    Object.assign(defaultClaudeTurnSources, { readClaudeStatus: () => { reads++; return { sessionId: 'c', status: 'busy' } } })
    try {
      const t = engines.claude.turn({ sessionId: 's1', tmuxName: 'cedar' } as SessionInfo, 0)
      expect([t.live, t.confirmedComplete, t.live]).toEqual(['working', false, 'working'])
      expect(reads).toBe(1)
    } finally { Object.assign(defaultClaudeTurnSources, saved); fake.restore() }
  })
  test('codex: live comes from the hook file and flips to idle on a newer closed rollout boundary', () => {
    const t0 = Date.parse('2027-01-01T12:00:00.000Z')
    const ev = (type: string, ts: number) => JSON.stringify({ timestamp: new Date(ts).toISOString(), type: 'event_msg', payload: { type } })
    const rollout = (name: string, thread: string, lines: string[]) => {
      const dir = join(codexHomeDir(name), 'sessions', '2026', '09', '28')
      mkdirSync(dir, { recursive: true })
      const p = join(dir, `rollout-2026-09-28T07-00-00-${thread}.jsonl`)
      writeFileSync(p, lines.join('\n') + '\n')
      return p
    }
    const { utimesSync } = require('fs') as typeof import('fs')
    const writeState = (sid: string, live: 'working' | 'idle', transcriptPath: string, mtimeMs: number) => {
      mkdirSync(codexStateDir(), { recursive: true })
      const f = codexStateFile(sid)
      writeFileSync(f, JSON.stringify({ threadId: 'th', transcriptPath, live }))
      utimesSync(f, mtimeMs / 1000, mtimeMs / 1000)
    }
    const rClosed = rollout('live-tab', 'th-closed', [ev('task_started', t0), ev('task_complete', t0 + 5000)])
    const rOpen = rollout('live-tab', 'th-open', [ev('task_started', t0)])
    const live = (id: string) => engines.codex.turn({ sessionId: id, tmuxName: 'x' } as unknown as SessionInfo, 0).live
    writeState('cx-closed-newer', 'working', rClosed, t0 + 1000)
    writeState('cx-open', 'working', rOpen, t0 + 1000)
    writeState('cx-idle', 'idle', rOpen, t0 + 1000)
    expect([live('cx-closed-newer'), live('cx-open'), live('cx-idle'), live('cx-none')]).toEqual(['idle', 'working', 'idle', null])
  })
})
