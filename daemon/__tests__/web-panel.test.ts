// The two reads of the panel beside a web chat.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { typeKeys } from '../../app/session-keys.js'
import { stepsOf } from '../../app/web-chat.js'
import { panelOf, screenOf } from '../../app/web-panel.js'
import { withInFlight } from '../../app/web-sessions.js'
import { doing } from '../../web/tree.js'
import { liveDeps, startWebServer } from '../../app/web-server.js'
import { _setWatchForTesting, unwatchBySession } from '../../connectors/github/pr-watch.js'
import { WebGateway } from '../../gateways/web.js'
import { DEFAULT_SESSION_CHANNEL, STATE_DIR } from '../../infra/config.js'
import { clearMainRecord, writeMainRecord } from '../../infra/main-record.js'
import { LocalHost } from '../../infra/host/local-host.js'
import { hosts } from '../../infra/host/pool.js'
import { claudeEngine, resolveEngine } from '../../sessions/engine-instances.js'
import { mainTmux } from '../../sessions/main.js'
import { _setDaemonStartedAtForTesting } from '../../sessions/occupancy.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { withFakeTmux } from './fake-tmux.js'
import type { PanelResponse } from '../../shared/web-api.js'
import { fakeAdapter } from './test-harness.js'
import './arm-gate.js'

const THREAD = 'web-00000000-0000-4000-8000-0000000000aa'
const screen = spyOn(hosts.local, 'screen')
afterAll(() => screen.mockRestore())

function seed(liveness: 'alive' | 'dead', over: Record<string, unknown> = {}) {
  _setDaemonStartedAtForTesting(0)
  const s = { sessionId: 'wp', tmuxName: 'wp', topic: 't', threadId: THREAD, createdAt: 5, lastActive: 1, listening: false, engine: 'claude', sessionType: 'thread_owner',
    adapter: fakeAdapter({ liveness: () => liveness }), ...over } as unknown as SessionInfo
  registry.set('wp', s)
  registry.setThread(THREAD, 'wp')
  return s
}
afterEach(() => {
  const s = registry.get('wp')
  if (s) unwatchBySession(s)
  registry.delete('wp'); registry.deleteThread(THREAD); threadRegistry.delete(THREAD); clearMainRecord(STATE_DIR); _setDaemonStartedAtForTesting(undefined); screen.mockReset()
})

// Guards: a link past the board's 5 vanished from the panel; a state hydra does not know was made up.
test('the panel lists every link with an address, and a state only where hydra has one', () => {
  const artifacts = [1, 2, 3, 4, 5, 6].map(n => `https://github.com/o/repo/pull/${n}`)
  const s = seed('alive', { artifacts, contextLinks: ['slack:channel:C0ABC123:ops'] })
  _setWatchForTesting({ prUrl: artifacts[0]!, owner: 'o', repo: 'repo', prNumber: 1, title: 'Fix it', to: s.threadId, revive: true, threadId: s.threadId, lastCheckedAt: '2026-11-08T00:00:00Z',
    lastReviewCommentId: 0, lastIssueCommentId: 0, lastReviewId: 0, lastHeadSha: 'h', lastCheckStatus: 'success', createdAt: 1 })
  const panel = panelOf(THREAD) as PanelResponse
  expect(panel.startedAt).toBe(5)
  expect(panel.links).toHaveLength(6)
  expect(panel.links[0]).toEqual({ title: 'Fix it', url: artifacts[0]!, repo: 'repo', state: 'checks passed' })
  // The newest artifact first.
  expect(panel.links[1]).toEqual({ title: 'repo#6', url: artifacts[5]!, repo: 'repo' })
})

// Guards: the page said a session had ended when only its terminal could not be read; an ended one showed a screen.
test('the screen is the running session\'s pane with its colours: 404 with none running, 503 when it cannot be read', async () => {
  const server = startWebServer(new WebGateway('/unused').page, 0, '', { ...liveDeps, isThreadId: () => true })
  const get = async (path: string) => { const r = await fetch(`http://127.0.0.1:${server.port}/api/chats/${THREAD}/${path}`); return [r.status, await r.json()] }
  try {
    seed('dead', { deadAt: 1 })
    expect([(await get('screen'))[0], (await get('panel'))[0]]).toEqual([404, 404])
    expect(screen).not.toHaveBeenCalled()
    seed('alive')   // running, never connected: starting or stuck, the terminal is what says why
    screen.mockResolvedValue('\x1b[31mred')
    expect(await get('screen')).toEqual([200, { text: '\x1b[31mred', session: 'wp' }])
    expect(screen.mock.calls[0]).toEqual([{ tmuxName: 'wp', window: undefined, exact: true }, { ansi: true }])
    screen.mockRejectedValue(new Error('tmux timed out'))
    expect(await get('screen')).toEqual([503, { error: 'the terminal could not be read: tmux timed out', terminals: [] }])
  } finally { server.stop() }
  expect(await screenOf('web-nobody')).toBeUndefined()
})

// Guards: a Codex chat showed its anchor window, and main's chat said nothing was running.
test('a Codex session is read from its chat window, and main\'s chat reads main', async () => {
  screen.mockResolvedValue('x')
  seed('alive', { engine: 'codex' })
  await screenOf(THREAD)
  const alive = spyOn(claudeEngine, 'liveness').mockReturnValue('alive'), tmux = withFakeTmux()
  tmux.activity('-t', 7)   // main's session_created, in seconds: the fake keys display-message by its third argument
  try {
    // main's id changes when its tmux session is made again, so keys aimed at the old one are refused
    expect(await screenOf(DEFAULT_SESSION_CHANNEL)).toEqual({ text: 'x', session: 'main-7000' })
    expect(panelOf(DEFAULT_SESSION_CHANNEL)).toMatchObject({ startedAt: 7000, links: [] })
  } finally { alive.mockRestore(); tmux.restore() }
  expect(screen.mock.calls.map(c => c[0])).toEqual([{ tmuxName: 'wp', window: 'hydra-chat', exact: true }, { tmuxName: mainTmux(), exact: true }])
})

// Guards: a slow tmux made main's id `main-undefined`, which refused its keys as a replaced session and could match the next main.
test('while tmux won\'t say when main started, its screen is unread and its keys are refused for that reason', async () => {
  const alive = spyOn(claudeEngine, 'liveness').mockReturnValue('alive'), tmux = withFakeTmux()
  tmux.fail('display-message')
  try {
    expect(await screenOf(DEFAULT_SESSION_CHANNEL)).toEqual({ unread: 'tmux did not say when main started', terminals: [] })
    // A guest of main stays listed, to be chosen.
    seed('alive', { sessionType: 'thread_guest', threadId: DEFAULT_SESSION_CHANNEL })
    expect(await screenOf(DEFAULT_SESSION_CHANNEL)).toMatchObject({ terminals: [{ id: 'wp', role: 'guest' }] })
    expect(await typeKeys(DEFAULT_SESSION_CHANNEL, { session: 'main-undefined', text: 'y' })).toBe('tmux did not say when main started, so nothing was typed')
  } finally { alive.mockRestore(); tmux.restore() }
})

// Guards: with only `goat-2` running, the screen of `goat` showed goat-2's terminal.
test('an exact screen read never matches a session by the start of its name', async () => {
  const host = new LocalHost()   // not the spied one
  const tmux = withFakeTmux()
  try {
    await host.screen({ tmuxName: 'goat', exact: true }).catch(() => {})
    await host.screen({ tmuxName: 'goat', window: 'w', exact: true }).catch(() => {})
    expect(tmux.calls().filter(c => c.includes('capture-pane')).map(String)).toEqual([expect.stringContaining('=goat:'), expect.stringContaining('=goat:w')])
  } finally { tmux.restore() }
})

// Guards: a fork or a resumed session listing earlier steps again or out of order, a visitor's work shown as the chat's, or the session before a hand off still being called at work.
test('the steps of a chat are its own sessions\', in order, each once, and only the running one is at work', () => {
  const said = (at: number, doing: string) => ({ at, doing })
  const logs: Record<string, ReturnType<typeof said>[]> = {
    first: [said(1, 'look'), said(2, 'fix')], fork: [said(1, 'look'), said(2, 'fix'), said(3, 'fix'), said(4, 'test'), said(6, 'fix')], guest: [said(3, 'visit')],
  }
  const record = (claudeSessionId: string, more = {}) => ({ sessionId: claudeSessionId, tmuxName: claudeSessionId, engine: 'claude' as const, claudeSessionId, startedAt: 0, ...more })
  const engine = { chat: (r: { claudeSessionId?: string }) => ({ messages: [], edits: [], deletes: [], said: logs[r.claudeSessionId!] }) }
  const steps = (now?: ReturnType<typeof said>) => stepsOf(THREAD, [record('fork'), record('first'), record('guest', { visitor: true })], () => engine, now)
  const past = [{ text: 'look', at: 1 }, { text: 'fix', at: 2 }, { text: 'test', at: 4 }, { text: 'fix', at: 6 }]
  expect(steps()).toEqual(past)
  expect(steps(said(7, 'fix'))).toEqual([...past.slice(0, 3), { text: 'fix', at: 6, now: true }])
  expect(steps(said(7, 'ship'))).toEqual([...past, { text: 'ship', at: 7, now: true }])
})

// Guards: a step the session keeps for itself, or one already answered, reading as waiting for the operator.
test('the next step is the running session\'s own, with whose turn it is until it is answered', () => {
  const next = (holder: unknown, lastOperatorMessageAt = 0) => {
    seed('alive', { lastOperatorMessageAt, progress: { inFlight: 'a', next: 'b', needsYou: ['c?'], at: 5, holder } })
    return (panelOf(THREAD) as PanelResponse).next
  }
  expect([next('me'), next('you'), next({ external: 'moss' }), next('you', 9)]).toEqual([{ text: 'b', holder: 'me' }, { text: 'b', holder: 'you' }, { text: 'b', holder: { external: 'moss' } }, { text: 'b' }])
})

// Guards: "Now" and Home's "Working on" naming the next step, which is all the shared board says once a session names a holder.
test('the page\'s board says what a session is on, a nested one too', () => {
  seed('alive', { progress: { inFlight: 'writing the tests', next: 'ask for a review', needsYou: [], at: 1, holder: 'me' } })
  const kid = { sessionId: 'wp', progress: { prs: [], ci: [], self: { move: 'ask for a review' } } }
  const board = withInFlight({ sessions: [{ sessionId: 'other', children: [kid] }] } as never)
  expect(doing(board.sessions[0]!.children![0]!)).toBe('writing the tests')
})

// Guards: a step shown under way in a session that waits on the operator or has finished its case.
test('the checklist shows no step under way once the turn is the operator\'s or the case is complete', () => {
  const state = (progress: Record<string, unknown>) => {
    seed('alive', { progress: { inFlight: 'x', next: 'y', needsYou: [], at: 5, ...progress } })
    threadRegistry.recordSpawn(THREAD, { topic: 't', respawnCount: 0, sessionId: 'wp', tmuxName: 'wp', originType: 'spawn', continuesThread: true } as any)
    threadRegistry.get(THREAD)!.plan = { steps: [{ step: 'a', state: 'now' }], at: 1 }
    return (panelOf(THREAD) as PanelResponse).plan!.steps[0]!.state
  }
  expect([state({ holder: 'me' }), state({ holder: 'you' }), state({ holder: 'me', phase: ['complete'] })]).toEqual(['now', 'left', 'left'])
})

// Guards: the summary omitting or inventing a model, leaking Bedrock ARNs or codex-default, ignoring agy's running model override (live or ended), or dropping model on a trailing foreign placeholder.
test('the panel shows the running model alias or known-prefix raw id for live sessions, main, and ended threads, omitting unknowns', () => {
  const live = (engine: string, model?: string) => {
    seed('alive', { engine, ...(model !== undefined ? { sessionMetadata: { model } } : {}) })
    return (panelOf(THREAD) as PanelResponse).model
  }
  const ended = (model?: string, over: Record<string, unknown> = {}) => {
    registry.delete('wp'); registry.deleteThread(THREAD)
    threadRegistry.delete(THREAD)
    threadRegistry.recordSpawn(THREAD, { topic: 't', respawnCount: 0, sessionId: 'wp', tmuxName: 'wp', originType: 'spawn', continuesThread: true, ...(model !== undefined ? { model } : {}), ...over } as any)
    threadRegistry.get(THREAD)!.plan = { steps: [{ step: 'a', state: 'done' }], at: 1 }
    return (panelOf(THREAD) as PanelResponse).model
  }
  expect([
    live('claude', 'claude-sonnet-5-6[1m]'),
    live('codex', 'gpt-6-astra'),
    live('omp', 'claude-opus-5-6[1m]'),
    live('codex', '  gpt-9-custom  '),
    live('codex', 'GPT-9-custom'),
    live('claude', 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123'),
    live('claude', 'us.anthropic.claude-sonnet-5'),
    live('codex', 'codex-default'),
    live('claude', '   '),
    live('claude'),
  ]).toEqual(['sonnet', 'astra', 'opus', 'gpt-9-custom', 'GPT-9-custom', undefined, undefined, undefined, undefined, undefined])

  const override = spyOn(resolveEngine('agy'), 'otherModel').mockReturnValue({ asked: 'gemini-4-hydrogen-high', running: 'gemini-4-neon-high' })
  try {
    expect(live('agy', 'gemini-4-hydrogen-high')).toBe('neon')
    expect(override).toHaveBeenCalledWith({ sessionId: 'wp', model: 'gemini-4-hydrogen-high' })
    override.mockClear()
    expect(ended('gemini-4-hydrogen-high', { engine: 'agy' })).toBe('neon')
    expect(override).toHaveBeenCalledWith({ sessionId: 'wp', model: 'gemini-4-hydrogen-high' })
  } finally { override.mockRestore() }

  const running = spyOn(resolveEngine('claude'), 'runningModel')
  try {
    running.mockReturnValue('claude-opus-5-6')
    expect(live('claude', 'claude-sonnet-5-6[1m]')).toBe('opus')
    running.mockReturnValue(undefined)
    expect(live('claude', 'claude-sonnet-5-6[1m]')).toBe('sonnet')
    expect(running).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'wp', live: true, tmuxName: 'wp', model: 'claude-sonnet-5-6[1m]' }))
    running.mockClear()
    running.mockReturnValue('claude-opus-5-6')
    expect(ended('claude-sonnet-5-6[1m]', { engine: 'claude', claudeSessionId: 'conv-1' })).toBe('opus')
    expect(running.mock.calls[0]![0]).toMatchObject({ sessionId: 'wp', live: false, claudeSessionId: 'conv-1', model: 'claude-sonnet-5-6[1m]' })
    expect(running.mock.calls[0]![0]).not.toHaveProperty('tmuxName')
    running.mockClear()
    running.mockReturnValue(undefined)
    seed('alive', { engine: 'claude', host: 'elsewhere', sessionMetadata: { model: 'claude-sonnet-5-6[1m]' } })
    expect((panelOf(THREAD) as PanelResponse).model).toBe('sonnet')
    expect(running).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'wp', live: true, host: 'elsewhere', tmuxName: 'wp', model: 'claude-sonnet-5-6[1m]' }))
  } finally { running.mockRestore() }

  const alive = spyOn(claudeEngine, 'liveness').mockReturnValue('alive'), tmux = withFakeTmux()
  tmux.activity('-t', 7)
  try {
    expect((panelOf(DEFAULT_SESSION_CHANNEL) as PanelResponse).model).toBeUndefined()
    writeMainRecord(STATE_DIR, { model: 'claude-opus-5-5[1m]' })
    expect((panelOf(DEFAULT_SESSION_CHANNEL) as PanelResponse).model).toBe('opus-5-5')
    const mainRunning = spyOn(claudeEngine, 'runningModel').mockReturnValue('claude-sonnet-5-6')
    try {
      expect((panelOf(DEFAULT_SESSION_CHANNEL) as PanelResponse).model).toBe('sonnet')
      expect(mainRunning).toHaveBeenCalledWith({ sessionId: 'main', live: true, tmuxName: mainTmux(), model: 'claude-opus-5-5[1m]' })
    } finally { mainRunning.mockRestore() }
  } finally { alive.mockRestore(); tmux.restore() }

  expect([ended('gemini-helium-high'), ended('codex-default'), ended()]).toEqual(['helium', undefined, undefined])
  ended('gemini-helium-high')
  threadRegistry.get(THREAD)!.sessionHistory.push({ sessionId: 'ph', tmuxName: 'ph', originType: 'resurrect', startedAt: 2, engine: 'claude', model: 'codex-default', messageCount: 0 })
  expect((panelOf(THREAD) as PanelResponse).model).toBe('helium')
})

test('the panel reads the status folder once, however many lookups it makes', () => {
  seed('alive', { engine: 'claude' })
  const wrap = spyOn(claudeEngine, 'withOneRead')
  try {
    panelOf(THREAD)
    expect(wrap).toHaveBeenCalledTimes(1)
  } finally { wrap.mockRestore() }
})
