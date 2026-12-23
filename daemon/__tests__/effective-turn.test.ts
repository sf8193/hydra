// The turn hydra sees for a session: its own word (progress.holder), unless a fact hydra holds says otherwise. Each override is tested at
// its start and its end, through the routes that make and end the fact, and read where the board, list_sessions and `hydra list --json` read it.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as panes from '../../app/pane-probe.js'
import { STATE_DIR, gateway } from '../../infra/config.js'
import { DECISIONS_LOG } from '../../infra/decision-log.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { operatorConfig } from './decision-fixtures.js'
import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import * as access from '../../sessions/access.js'
import { registry } from '../../sessions/registry.js'
import type { SessionInfo } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { executeTool } from '../../app/bridge-dispatch.js'
import { handleCLIRequest } from '../../app/cli-handler.js'
import { __test as dashboardTest, listedStatuses } from '../../app/dashboard.js'
import { probeAllSessions, _setIO, _resetIO, _resetForTesting, paneProbeSeams, type PaneProbeIO } from '../../app/pane-probe.js'
import { bindProbeSeams } from '../../app/login-outage.js'
import { CLAUDE_LOGIN, detectBlockingState } from '../../engines/claude-blocking.js'
import { effectiveTurnOf, turnOf } from '../../app/turn.js'
import { _resetReplyGuardForTesting, notePendingReply } from '../../app/reply-guard.js'
import { __test as bridgeServerTest } from '../../app/bridge-server.js'
import { owesReply } from '../../app/reply-guard.js'
import { _askersForTesting, _clearAsks, asksOf } from '../../sessions/asks.js'
import { effectiveTurn, homeStatusMove, withTurn } from '../../infra/home-status.js'
import { OWES_REPORT, needsOf, waitMark, type HomeStatus } from '../../shared/home-board.js'

process.stderr.write = (() => true) as any
bindProbeSeams(paneProbeSeams)

const NOW = 1_786_503_000_000
const old = Date.now() - 60_000
const mk = (id: string, name: string, over: Partial<SessionInfo> = {}): SessionInfo => {
  const info = {
    sessionId: id, tmuxName: name, topic: 't', threadId: `${id}-thread`, createdAt: old, lastActive: NOW - 1000,
    threadUrl: `https://chat.test/${id}`, listening: false, engine: 'claude', adapter: { stop: async () => {}, liveness: (i: any) => i.deadAt ? 'dead' : 'alive', isConnected: () => false, usage: () => null }, sessionType: 'thread_owner', ...over,
  } as SessionInfo
  registry.set(id, info)
  return info
}
const progress = (over: Record<string, unknown> = {}) => ({ inFlight: 'building', next: 'open the PR', needsYou: [] as string[], at: NOW - 5000, ...over }) as NonNullable<SessionInfo['progress']>
const pending = (sid: string, over: Record<string, string> = {}) => notePendingReply(sid, { chat_id: `${sid}-thread`, message_id: 'm1', user: 'op', user_id: 'u1', ts: '2026-01-01T00:00:00Z', operator: 'true', ...over })

const saved = { send: gateway.send, deliver: transport.deliver, getThreadUrl: gateway.getThreadUrl }
beforeEach(() => {
  _resetReplyGuardForTesting(); _clearAsks(); operatorConfig()   // decisions on: the cards below are the feature's
  ;(gateway as any).send = async (channel: string) => ({ id: 'm', channelId: channel })
  ;(transport as any).deliver = async () => ({ status: 'accepted' })
})
afterEach(() => {
  ;(gateway as any).send = saved.send
  ;(transport as any).deliver = saved.deliver
  for (const s of [...registry.values()]) if (s.sessionId.startsWith('et-')) registry.delete(s.sessionId)
  _resetReplyGuardForTesting(); _clearAsks(); _setHydraConfigForTesting(undefined)
})

const OPERATOR_STATUSES: HomeStatus[] = ['login_required', 'usage_limit', 'plan_mode', 'resume_prompt', 'unknown_dialog']
const OTHER_STATUSES: HomeStatus[] = ['disconnected', 'working', 'blocked', 'needs_you', 'idle']

describe('effectiveTurn: the order of facts', () => {
  const declared = { holder: { external: 'legal' } as const, next: 'review', nextUrl: 'https://x.test/r', at: 100 }
  const base = { declared, threadUrl: 'T' }
  const cedar = { name: 'cedar', url: 'C', since: 200 }
  test('a status that holds the session on the operator wins, with the move its button makes, done in its thread', () => {
    for (const status of OPERATOR_STATUSES) {
      const t = effectiveTurn({ ...base, status, statusSince: 7, owesReply: true, asked: [cedar] })
      expect(t).toEqual({ holder: 'you', next: homeStatusMove(status)!, nextUrl: 'T', fact: 'status', since: 7 })
    }
    expect(OPERATOR_STATUSES.map(homeStatusMove)).toEqual(['Send /login', 'Dismiss usage limit', 'Approve plan', 'Resume from summary', 'Answer the dialog'])
  })
  test('no other status overrides', () => {
    for (const status of OTHER_STATUSES) expect(effectiveTurn({ ...base, status })).toEqual({ holder: { external: 'legal' }, next: 'review', nextUrl: 'https://x.test/r' })
  })
  test('then a reply owed to the operator (me), then an ask made since it last said its turn (that session, linked), then its own word', () => {
    const asked = [cedar, { name: 'fir', url: 'F', since: 300 }]
    expect(effectiveTurn({ ...base, owesReply: true, asked })).toEqual({ holder: 'me', next: 'answer the operator', fact: 'reply' })
    expect(effectiveTurn({ ...base, asked })).toEqual({ holder: { external: 'cedar' }, next: 'answer to my question', nextUrl: 'C', fact: 'ask', since: 200 })
    expect(effectiveTurn(base)).toEqual({ holder: { external: 'legal' }, next: 'review', nextUrl: 'https://x.test/r' })
    expect(effectiveTurn({ declared: {}, threadUrl: 'T' })).toEqual({})
  })
  test('a declaration newer than the ask wins over it, and the first ask made after the declaration is the turn', () => {
    expect(effectiveTurn({ ...base, declared: { ...declared, at: 250 }, asked: [cedar] })).toEqual({ holder: { external: 'legal' }, next: 'review', nextUrl: 'https://x.test/r' })
    expect(effectiveTurn({ ...base, declared: { ...declared, at: 250 }, asked: [cedar, { name: 'fir', url: 'F', since: 300 }] })).toMatchObject({ holder: { external: 'fir' }, fact: 'ask' })
    expect(effectiveTurn({ declared: { next: 'n', at: 999 }, threadUrl: 'T', asked: [cedar] })).toMatchObject({ holder: { external: 'cedar' } })   // no holder declared: nothing to win
  })
  test('a declared "you" is the operator\'s need still: only a status replaces it', () => {
    const you = { holder: 'you' as const, next: 'pick one', at: 100 }
    expect(effectiveTurn({ declared: you, threadUrl: 'T', owesReply: true, asked: [cedar] })).toEqual({ holder: 'you', next: 'pick one' })
    expect(effectiveTurn({ declared: you, threadUrl: 'T', status: 'plan_mode' })).toMatchObject({ holder: 'you', next: 'Approve plan', fact: 'status' })
  })
  test('withTurn hands back the very progress when no fact decided, makes none for a session without, and replaces the turn\'s three fields', () => {
    const p = progress()
    expect(withTurn(p, {})).toBe(p)
    expect(withTurn(undefined, { holder: 'you', next: 'Send /login', nextUrl: 'T', fact: 'status' })).toBeUndefined()
    expect(withTurn(progress({ nextUrl: 'own' }), { holder: 'me', next: 'answer the operator', fact: 'reply' })).toMatchObject({ holder: 'me', next: 'answer the operator', by: 'reply' })
    expect(withTurn(progress({ nextUrl: 'own' }), { holder: 'me', next: 'answer the operator', fact: 'reply' })).not.toHaveProperty('nextUrl')
  })
})

describe('the operator is needed, as the status says (rule 1)', () => {
  const probeOf = (status: HomeStatus) => async () => ({ status, actionable: true, oauthUrl: null })
  const boardOf = async (ss: SessionInfo[], status: HomeStatus) => {
    const { rows } = await dashboardTest!.rowsOf(ss, 5, new Map(), probeOf(status))
    return { rows, board: dashboardTest!.buildBoard(rows, 0, [], { at: Date.now(), fits: () => true }) }
  }

  test('starts with the status and ends when it clears: On you lists the move, the row says On you, list_sessions and the CLI carry it', async () => {
    const s = mk('et-a', 'eta', { progress: progress({ holder: 'me' }) })
    for (const status of OPERATOR_STATUSES) {
      const { rows, board } = await boardOf([s], status)
      expect(rows[0]!.progress).toMatchObject({ holder: 'you', next: homeStatusMove(status), nextUrl: 'https://chat.test/et-a', by: 'status' })
      expect(rows[0]!.statusNeed).toMatchObject({ move: homeStatusMove(status), moveUrl: 'https://chat.test/et-a' })
      expect(board.onYou!.needs.map(n => n.text)).toEqual([homeStatusMove(status)!])
      expect(board.onYou!.needs[0]!.moveUrl).toBe(rows[0]!.url)
      expect(board.sessions[0]!.progress!.self).toMatchObject({ holder: 'you', move: homeStatusMove(status), declared: true })
      expect(turnOf(s, status)).toMatchObject({ holder: 'you', next: homeStatusMove(status), next_url: 'https://chat.test/et-a' })
    }
    const { rows, board } = await boardOf([s], 'idle')
    expect(board.onYou?.needs ?? []).toEqual([])
    expect(rows[0]!.progress).toEqual(s.progress)
    expect(rows[0]).not.toHaveProperty('statusNeed')
    expect(turnOf(s, 'idle')).toMatchObject({ holder: 'me', next: 'open the PR' })
  })

  // Guards: a step on the operator with no act unseen by a script: `hydra list --json` and list_sessions read the turn here (each row spreads turnOf).
  test("a session's turn act is in the turn a script reads; a turn a fact decides has none", () => {
    const act = { verb: 'send', via: 'slack' } as const
    const s = mk('et-act', 'etact', { progress: progress({ holder: 'you', next: 'to Ops: the answer', act }) })
    expect(turnOf(s, 'idle')).toEqual({ holder: 'you', next: 'to Ops: the answer', act })
    expect(turnOf(s, 'login_required')).not.toHaveProperty('act')
    expect(turnOf(mk('et-noact', 'etnoact', { progress: progress({ holder: 'you', next: 'approve the wire' }) }), 'idle')).not.toHaveProperty('act')
  })

  test('it counts beside the session\'s own lines, and for a session that never sent a progress, whose progress and so whose folding it leaves alone', async () => {
    const lined = mk('et-b', 'etb', { progress: progress({ at: Date.now() - 5000, overview: { at: Date.now(), items: [{ key: 'T-9', move: 'sign it', holder: 'you', seen: Date.now() - 1000 }] } as never }) })
    expect((await boardOf([lined], 'plan_mode')).board.onYou!.needs.map(n => n.text).sort()).toEqual(['Approve plan', 'sign it'])
    const bare = mk('et-c', 'etc')
    const { rows, board } = await boardOf([bare], 'login_required')
    expect(rows[0]!.progress).toBeUndefined()
    expect(board.onYou!.needs.map(n => n.text)).toEqual(['Send /login'])
    // Folding reads only the session's own progress: a child with none stays where it is while its status holds it on the operator.
    const parent = mk('et-pf', 'etpf', { progress: progress({ at: Date.now() - 5000, overview: { at: Date.now(), items: [{ key: 'T', move: 'm', holder: 'me', seen: Date.now() }] } as never }) })
    const kid = mk('et-kf', 'etkf', { parentId: 'et-pf' })
    const rootsOf = async (status: HomeStatus) => (await boardOf([parent, kid], status)).board.sessions.map(x => x.name)
    expect(await rootsOf('login_required')).toEqual(await rootsOf('working'))   // the kid is no root of its own: the parent's overview holds it, as before
    expect(JSON.stringify((await boardOf([parent, kid], 'login_required')).board.sessions[0]!.progress!.overview)).toContain('etkf')
  })

  test('the row\'s own count agrees with the top On you: a stated overview stuck at plan approval says 1 on you in both, on the list and on its own board', async () => {
    const s = mk('et-hc', 'ethc', { progress: progress({ at: Date.now() - 5000, overview: { at: Date.now(), items: [{ key: 'T-1', move: 'ship', holder: 'me', seen: Date.now() - 1000 }] } as never }) })
    const { rows } = await dashboardTest!.rowsOf([s], 5, new Map(), probeOf('plan_mode'))
    for (const scope of [undefined, { own: 'et-hc' }] as const) {
      const board = dashboardTest!.buildBoard(rows, 0, [], { at: Date.now(), fits: () => true, ...(scope ? { scope } : {}) } as never)
      const headline = board.sessions[0]!.progress?.overview?.headline ?? ''
      expect(headline, JSON.stringify(scope)).toMatch(/^1 on you · 1 on me/)
      if (!scope) expect(board.onYou!.needs.map(n => n.text)).toEqual(['Approve plan'])
    }
    const calm = await dashboardTest!.rowsOf([s], 5, new Map(), probeOf('working'))
    expect(dashboardTest!.buildBoard(calm.rows, 0, [], { at: Date.now(), fits: () => true }).sessions[0]!.progress?.overview?.headline).toMatch(/^0 on you · 1 on me/)
  })

  test('the need shows how long it has waited, as far as hydra saw: from the first read of the status, until it clears', () => {
    const s = mk('et-w', 'etw')
    expect(effectiveTurnOf(s, 'plan_mode', 1000).since).toBe(1000)
    expect(effectiveTurnOf(s, 'plan_mode', 9000).since).toBe(1000)
    expect(effectiveTurnOf(s, 'usage_limit', 9500).since).toBe(9500)   // another status is another wait
    expect(effectiveTurnOf(s, 'plan_mode', 9600).since).toBe(9600)
    expect(effectiveTurnOf(s, 'idle', 10_000).fact).toBeUndefined()
    expect(effectiveTurnOf(s, 'plan_mode', 20_000).since).toBe(20_000)   // the same status again after it cleared is a new wait
  })
  test('a need read an hour ago is drawn with its wait', async () => {
    const s = mk('et-w2', 'etw2', { progress: progress() })
    const { rows } = await dashboardTest!.rowsOf([s], 5, new Map(), probeOf('plan_mode'))
    const since = NOW - 3 * 86_400_000
    const need = needsOf({ ...rows[0]!, statusNeed: { ...rows[0]!.statusNeed!, since } }).find(n => n.text === 'Approve plan')!
    expect(need.since).toBe(since)
    expect(waitMark(need.since, NOW)).toBe('⚠ 3d')
    // On the board itself the first need to wait this long is listed with its mark, as every long wait is.
    const board = dashboardTest!.buildBoard([{ ...rows[0]!, statusNeed: { ...rows[0]!.statusNeed!, since } }], 0, [], { at: NOW, fits: () => true })
    expect(board.onYou!.needs.map(n => n.wait)).toEqual(['⚠ 3d'])
  })
})

describe('rule 1 through the real screen probe, not a stubbed status', () => {
  const T0 = 1_700_000_000_000
  const PLAN = `⏺ Entered plan mode\n▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔\n   Claude has written up a plan and is ready to execute. Would you like to\n   proceed?\n\n   ❯ 1. Yes, and bypass permissions\n     2. Yes, manually approve edits\n     3. Tell Claude what to change\n\n   ctrl+g to edit in VS Code · .claude/plans/witty-humming-beaver.md`
  let tail = ''
  const io = (): PaneProbeIO => ({
    capturePaneTail: async () => tail, getWindowActivity: async () => Math.floor(T0 / 1000) - 60, sendKeys: async () => true, readFile: () => null, lastAssistantText: () => null,
    pastePrompt: async () => true, now: () => T0, safeSend: async () => ['m'], react: async () => {}, editMessage: async () => {},
    getSessions: () => registry.values(), transportHas: () => true, occupancy: () => 'connected', transportSendOrQueue: () => {}, platform: 'discord', defaultChannel: 'root',
  })
  beforeEach(() => { _resetForTesting(); _setIO(io()) })
  afterEach(() => { _resetIO(); _resetForTesting() })

  test('a screen held on a dialog turns the session to the operator once the probe confirms it, and the turn goes back to its own word when the screen clears', async () => {
    const adapter = { stop: async () => {}, liveness: () => 'alive', isConnected: () => true, usage: () => null, channel: 'bridge', login: CLAUDE_LOGIN, detectBlockingState: (_i: unknown, t: string) => detectBlockingState(t) } as any
    const s = mk('et-pr', 'etpr', { adapter, lastActive: T0 - 60_000, progress: progress({ holder: { external: 'legal' } }) })
    const has = spyOn(transport, 'has').mockReturnValue(true)
    try {
      tail = PLAN
      await probeAllSessions(T0)
      expect((await listedStatuses([s]))[0]).not.toBe('plan_mode')   // one reading is not enough
      await probeAllSessions(T0 + 60_000)
      const status = (await listedStatuses([s]))[0]
      expect(status).toBe('plan_mode')
      expect(effectiveTurnOf(s, status)).toMatchObject({ holder: 'you', next: 'Approve plan', nextUrl: 'https://chat.test/et-pr', fact: 'status' })
      expect(turnOf(s, status)).toMatchObject({ holder: 'you', next: 'Approve plan' })
      tail = 'all done\n❯\n  ctx: 1%'
      await probeAllSessions(T0 + 120_000)
      const after = (await listedStatuses([s]))[0]
      expect(after).not.toBe('plan_mode')
      expect(effectiveTurnOf(s, after).fact).toBeUndefined()
      expect(turnOf(s, after)).toMatchObject({ holder: { external: 'legal' }, next: 'open the PR' })
    } finally { has.mockRestore() }
  })

  test('list_sessions and hydra list say Needs you of a session whose thread has a decision card waiting, the log read once for all of them', async () => {
    const adapter = { stop: async () => {}, isAlive: () => true, isConnected: () => true, usage: () => null, channel: 'bridge', login: CLAUDE_LOGIN, detectBlockingState: (_i: unknown, t: string) => detectBlockingState(t) } as any
    const s = mk('et-card', 'etcard', { adapter, lastActive: T0 - 60_000 })
    registry.setThread(s.threadId, s.sessionId)
    const ask = { event: 'asked', kind: 'ask', id: 'd1', session: 'etcard', thread: s.threadId, messageId: 'm1', question: 'Q?', options: ['x', 'y'], pick: 'a', at: new Date().toISOString() }
    writeFileSync(join(STATE_DIR, DECISIONS_LOG), '\n' + JSON.stringify(ask))
    const has = spyOn(transport, 'has').mockReturnValue(true)
    try {
      tail = 'all done\n❯\n  ctx: 1%'
      await probeAllSessions(T0)
      expect(await listedStatuses([s])).toEqual(['needs_you'])
    } finally { has.mockRestore(); registry.deleteThread(s.threadId); rmSync(join(STATE_DIR, DECISIONS_LOG), { force: true }) }
  })

  // Regression guard: a guest in a thread carries the host's thread id, so it read the host's cards and showed Needs you for them.
  test("a guest in a thread shows only the cards it asked itself; the host's card is not on the guest's row", async () => {
    const adapter = { stop: async () => {}, isAlive: () => true, isConnected: () => true, usage: () => null, channel: 'bridge', login: CLAUDE_LOGIN, detectBlockingState: (_i: unknown, t: string) => detectBlockingState(t) } as any
    const host = mk('et-host', 'ethost', { adapter, lastActive: T0 - 60_000 })
    const guest = mk('et-guest', 'etguest', { adapter, lastActive: T0 - 60_000, threadId: host.threadId, sessionType: 'thread_guest' })
    registry.setThread(host.threadId, host.sessionId)
    const ask = (id: string, session: string) => JSON.stringify({ event: 'asked', kind: 'ask', id, session, thread: host.threadId, messageId: `m-${id}`, question: 'Q?', options: ['x', 'y'], pick: 'a', at: new Date().toISOString() })
    const has = spyOn(transport, 'has').mockReturnValue(true)
    try {
      tail = 'all done\n❯\n  ctx: 1%'
      await probeAllSessions(T0)
      writeFileSync(join(STATE_DIR, DECISIONS_LOG), '\n' + ask('d1', 'ethost'))
      expect(await listedStatuses([host, guest])).toEqual(['needs_you', 'idle'])
      writeFileSync(join(STATE_DIR, DECISIONS_LOG), '\n' + ask('d2', 'etguest'))
      expect(await listedStatuses([host, guest])).toEqual(['needs_you', 'needs_you'])
    } finally { has.mockRestore(); registry.deleteThread(host.threadId); rmSync(join(STATE_DIR, DECISIONS_LOG), { force: true }) }
  })

  // Regression guard: readLog throws on anything but a missing file, which failed Home, `hydra list` and `list_sessions` with it.
  test('a decision log that cannot be read leaves the statuses working with no card shown, and says so once', async () => {
    const adapter = { stop: async () => {}, isAlive: () => true, isConnected: () => true, usage: () => null, channel: 'bridge', login: CLAUDE_LOGIN, detectBlockingState: (_i: unknown, t: string) => detectBlockingState(t) } as any
    const s = mk('et-bad', 'etbad', { adapter, lastActive: T0 - 60_000 })
    const has = spyOn(transport, 'has').mockReturnValue(true)
    const err = spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      tail = 'all done\n❯\n  ctx: 1%'
      await probeAllSessions(T0)
      mkdirSync(join(STATE_DIR, DECISIONS_LOG))
      expect(await listedStatuses([s])).toEqual(['idle'])
      expect(await listedStatuses([s])).toEqual(['idle'])
      expect(err.mock.calls.filter(c => String(c[0]).includes('decisions.jsonl unreadable'))).toHaveLength(1)
    } finally { has.mockRestore(); err.mockRestore(); rmSync(join(STATE_DIR, DECISIONS_LOG), { recursive: true, force: true }) }
  })
})

describe('the session owes the operator an answer (rule 2)', () => {
  test('only the operator\'s message arms it: a coworker\'s never changes the turn, and does not take away an operator message still unanswered', () => {
    const s = mk('et-r0', 'etr0', { progress: progress({ holder: 'me' }) })
    pending('et-r0', { operator: 'false', user: 'coworker' })
    expect(effectiveTurnOf(s).fact).toBeUndefined()
    pending('et-r0')
    expect(effectiveTurnOf(s).fact).toBe('reply')
    pending('et-r0', { operator: 'false', message_id: 'm2', user: 'coworker', ts: '2026-01-01T00:00:05Z' })
    expect(effectiveTurnOf(s).fact).toBe('reply')
  })
  test('a declared turn of "you" is still the operator\'s need while a reply is owed', async () => {
    const s = mk('et-r2', 'etr2', { progress: progress({ holder: 'you' }) })
    const needs = async () => { const { rows } = await dashboardTest!.rowsOf([s], 5, new Map(), async () => ({ status: 'needs_you', actionable: false, oauthUrl: null })); return dashboardTest!.buildBoard(rows, 0, [], { at: NOW, fits: () => true }).onYou?.needs.length ?? 0 }
    expect(await needs()).toBe(1)
    pending('et-r2')
    expect(await needs()).toBe(1)
    expect(effectiveTurnOf(s)).toMatchObject({ holder: 'you', next: 'open the PR' })
  })

  // The reply and react tools post only to an allowed channel: every thread here is one.
  let spies: { mockRestore(): void }[] = []
  beforeEach(() => {
    spies = [spyOn(gateway, 'fetchChannel').mockImplementation((async (id: string) => ({ id, isThread: true, isDM: false, parentId: 'p' })) as any), spyOn(access, 'channelPolicy').mockImplementation((() => ({ allowed: true })) as any), spyOn(registry, 'persist').mockImplementation(() => {}), spyOn(registry, 'debouncedPersist').mockImplementation(() => {})]
  })
  afterEach(() => { for (const x of spies) x.mockRestore() })
  const call = async (sid: string, name: string, args: Record<string, unknown>) => {
    const written: string[] = []
    const conn = { sessionId: sid, socket: { destroyed: false, write: (c: string) => { written.push(c); return true } } } as any
    bridgeServerTest!.handleBridgeMessage(conn, JSON.stringify({ type: 'tool_call', id: `tc-${name}`, name, args }))
    for (let i = 0; i < 100 && !written.length; i++) await new Promise(r => setTimeout(r, 5))
    await new Promise(r => setTimeout(r, 30))   // the post-result hooks (settle the guard) run after the result is written
    return written.map(l => JSON.parse(l))
  }
  test('it ends on the reply tool, through the bridge as a session calls it, and the turn is the declared one again', async () => {
    const s = mk('et-r3', 'etr3', { progress: progress({ holder: { external: 'legal' } }) })
    pending('et-r3')
    expect(effectiveTurnOf(s)).toMatchObject({ holder: 'me', fact: 'reply' })
    const out = await call('et-r3', 'reply', { chat_id: 'et-r3-thread', text: 'on it' })
    expect(JSON.stringify(out)).not.toContain('isError')
    expect(owesReply('et-r3')).toBe(false)
    expect(effectiveTurnOf(s)).toEqual({ holder: { external: 'legal' }, next: 'open the PR', since: expect.any(Number) })
  })
  test('it ends on a reaction to that message, where the platform posts reactions, and not on a reaction to another', async () => {
    const s = mk('et-r4', 'etr4')
    ;(gateway as any).postsReactions = true
    const react = (gateway as any).react
    ;(gateway as any).react = async () => {}
    try {
      pending('et-r4')
      await call('et-r4', 'react', { chat_id: 'et-r4-thread', message_id: 'other', emoji: '👍' })
      expect(effectiveTurnOf(s).fact).toBe('reply')
      await call('et-r4', 'react', { chat_id: 'et-r4-thread', message_id: 'm1', emoji: '👍' })
      expect(effectiveTurnOf(s).fact).toBeUndefined()
    } finally { (gateway as any).react = react }
  })
  test('it ends with the session', () => {
    const s = mk('et-r5', 'etr5')
    pending('et-r5')
    s.deadAt = Date.now()
    expect(effectiveTurnOf(s).fact).toBeUndefined()
  })
})

describe('the session asked another session and is waiting (rule 3)', () => {
  const send = (from: string, target: string, type: string) => executeTool('send_to_thread', { target, type, text: 'x' }, from)
  const asker = () => mk('et-ask', 'etask', { progress: progress({ holder: 'me', at: 1 }) })

  test('send_to_thread question starts it, naming the target and linking its thread; the target\'s result or question back ends it; progress and a stranger do not', async () => {
    const a = asker(); const b = mk('et-b1', 'etb1'); mk('et-other', 'etother')
    expect(effectiveTurnOf(a).fact).toBeUndefined()
    await send('et-ask', 'etb1', 'progress')
    expect(effectiveTurnOf(a).fact).toBeUndefined()
    await send('et-ask', 'etb1', 'question')
    expect(effectiveTurnOf(a)).toMatchObject({ holder: { external: 'etb1' }, next: 'answer to my question', nextUrl: 'https://chat.test/et-b1', fact: 'ask' })
    expect(turnOf(a)).toMatchObject({ holder: { external: 'etb1' }, next_url: 'https://chat.test/et-b1' })
    await send('et-b1', 'etask', 'progress'); await send('et-other', 'etask', 'result'); await send('et-ask', 'etother', 'result')
    expect(effectiveTurnOf(a).fact).toBe('ask')
    await send('et-b1', 'etask', 'result')
    expect(effectiveTurnOf(a)).toMatchObject({ holder: 'me' })
    expect(effectiveTurnOf(a).fact).toBeUndefined()
    await send('et-ask', 'etb1', 'question')
    expect(effectiveTurnOf(a).fact).toBe('ask')
    await send('et-b1', 'etask', 'question')
    expect(effectiveTurnOf(a).fact).toBeUndefined()
    expect(effectiveTurnOf(b).fact).toBe('ask')   // the question back is now an ask of the first session
  })
  test('a declared "you" is not replaced by an ask; a session that declares a turn after asking has said its turn since', async () => {
    const a = mk('et-ask2', 'etask2', { progress: progress({ holder: 'you', at: 1 }) }); mk('et-b7', 'etb7')
    await send('et-ask2', 'etb7', 'question')
    expect(effectiveTurnOf(a)).toMatchObject({ holder: 'you' })
    expect(effectiveTurnOf(a).fact).toBeUndefined()
    a.progress = progress({ holder: 'me', at: Date.now() + 1000 })
    expect(effectiveTurnOf(a).fact).toBeUndefined()
    a.progress = progress({ holder: 'me', at: 1 })
    expect(effectiveTurnOf(a).fact).toBe('ask')
  })
  test('a private result from a child ends its parent\'s ask', async () => {
    const parent = mk('et-p', 'etp'); mk('et-k', 'etk', { parentId: 'et-p' })
    await send('et-p', 'etk', 'question')
    expect(effectiveTurnOf(parent).fact).toBe('ask')
    await executeTool('send_to_thread', { target: 'parent', type: 'result', text: 'done', visibility: 'private' }, 'et-k')
    expect(effectiveTurnOf(parent).fact).toBeUndefined()
  })
  test('the target\'s death or kill ends it; a refused send never starts it', async () => {
    const a = asker(); const b = mk('et-b2', 'etb2')
    await send('et-ask', 'etb2', 'question')
    expect(asksOf('et-ask')).toHaveLength(1)
    b.deadAt = Date.now()
    expect(effectiveTurnOf(a).fact).toBeUndefined()
    expect(asksOf('et-ask')).toHaveLength(0)
    const c = mk('et-b3', 'etb3')
    await send('et-ask', 'etb3', 'question')
    registry.delete(c.sessionId)
    expect(effectiveTurnOf(a).fact).toBeUndefined()
    ;(transport as any).deliver = async () => ({ status: 'rejected', reason: 'no', retryable: false })
    mk('et-b4', 'etb4')
    await send('et-ask', 'etb4', 'question').catch(() => {})
    expect(effectiveTurnOf(a).fact).toBeUndefined()
  })
  test('the asker\'s death clears its asks, whoever it asked', async () => {
    const a = asker(); mk('et-b8', 'etb8')
    await send('et-ask', 'etb8', 'question')
    expect(_askersForTesting()).toEqual(['et-ask'])
    a.deadAt = Date.now()
    asksOf('et-b8')   // any read drops the asks of a session that is gone
    expect(_askersForTesting()).toEqual([])
  })
  test('with several asks open, the oldest is the turn, and the next shows when it is answered', async () => {
    const a = asker(); mk('et-b5', 'etb5'); mk('et-b6', 'etb6')
    await send('et-ask', 'etb5', 'question'); await new Promise(r => setTimeout(r, 5)); await send('et-ask', 'etb6', 'question')
    expect(effectiveTurnOf(a).holder).toEqual({ external: 'etb5' })
    await send('et-b5', 'etask', 'result')
    expect(effectiveTurnOf(a).holder).toEqual({ external: 'etb6' })
  })
})

describe('a child that owes its parent a report (the report guard)', () => {
  test('its chip in the parent\'s overview says so, until it reports through the real route; any other turn it holds is said instead', async () => {
    const parent = mk('et-pp', 'etpp', { progress: progress({ overview: { at: NOW - 1000, items: [{ key: 'T-1', move: 'ship', holder: 'me', seen: NOW - 9000, builder: 'etkid' }] } as never }) })
    const kid = mk('et-kid', 'etkid', { parentId: 'et-pp', reportOwedSince: NOW - 4000, progress: progress({ holder: 'me' }) })
    const chip = async () => {
      const { rows } = await dashboardTest!.rowsOf([parent, kid], 5, new Map(), async () => ({ status: 'working', actionable: false, oauthUrl: null }))
      const b = dashboardTest!.buildBoard(rows, 0, [], { at: NOW, fits: () => true })
      // The item is held by me, so the board's On me lists it (the row says how many listed above) and its chip is drawn there.
      return JSON.stringify([b.onMe, b.onOthers, b.sessions[0]!.progress!.overview])
    }
    expect(await chip()).toContain(OWES_REPORT)
    kid.progress = progress({ holder: { external: 'legal' } })
    expect(await chip()).toContain('On legal')
    expect(await chip()).not.toContain(OWES_REPORT)
    kid.progress = progress({ holder: 'me' })
    expect(await chip()).toContain(OWES_REPORT)
    // The child's result to its parent settles the debt (reportSent), and the chip stops saying it.
    await executeTool('send_to_thread', { target: 'parent', type: 'result', text: 'done', visibility: 'private' }, 'et-kid')
    expect(kid.reportOwedSince).toBeUndefined()
    expect(await chip()).not.toContain(OWES_REPORT)
  })
})

describe('list_sessions and `hydra list --json`', () => {
  test('rows carry the Home status (not only connected/disconnected) and the effective turn', async () => {
    const s = mk('et-l', 'etl', { progress: progress({ holder: { external: 'legal' }, nextUrl: 'https://x.test/r' }) })
    const tool = async () => (JSON.parse((await executeTool('list_sessions', {}, 'main')).content[0]!.text) as any[]).find(r => r.name === 'etl')
    const cli = async () => ((await handleCLIRequest({ type: 'cli', id: 'x', command: 'list', params: {} } as any)).data as any[]).find(r => r.name === 'etl')
    const fromCli = await cli()
    expect(fromCli).toMatchObject({ status: 'disconnected', holder: { external: 'legal' }, next: 'open the PR', next_url: 'https://x.test/r' })
    const fromTool = await tool()
    if (fromTool) expect(fromTool).toMatchObject({ status: 'disconnected', holder: { external: 'legal' } })
    // Connected: the status is the board's own read of its screen, so a session held by a dialog says it, and the turn follows.
    const has = spyOn(transport, 'has').mockReturnValue(true)
    const bridge = spyOn(transport, 'bridgeState').mockReturnValue({ connected: true } as never)
    const stuck = spyOn(panes, 'confirmedStuckState').mockReturnValue({ kind: 'login_required' } as never)
    try {
      const want = { status: 'login_required', holder: 'you', next: 'Send /login', next_url: 'https://chat.test/et-l' }
      expect(await cli()).toMatchObject(want)
      expect(await tool()).toMatchObject(want)
    } finally { has.mockRestore(); bridge.mockRestore(); stuck.mockRestore() }
    pending('et-l')
    const row = await cli()
    expect(row).toMatchObject({ holder: 'me', next: 'answer the operator' })
    expect(row).not.toHaveProperty('next_url')
  })

  test('`hydra list --json` carries the overview as stored, and no overview field for a session that sent none', async () => {
    const overview = { lead: 'two cases', at: NOW - 4000, items: [{ key: 'INC-1', name: 'Stuck wire', label: 'cause fixed · impact restoring', builder: 'frog', url: 'https://x.test/i', move: 'call the bank', moveUrl: 'https://x.test/m', holder: { external: 'the bank' }, since: NOW - 9000, seen: NOW - 9000, links: ['https://x.test/l'] }] }
    mk('et-ov', 'etov', { progress: progress({ overview }) })
    mk('et-no', 'etno', { progress: progress() })
    const rows = (await handleCLIRequest({ type: 'cli', id: 'x', command: 'list', params: {} } as any)).data as any[]
    expect(rows.find(r => r.name === 'etov').overview).toEqual(overview)
    expect(rows.find(r => r.name === 'etno')).not.toHaveProperty('overview')
    expect(rows.find(r => r.name === 'etov')).toMatchObject({ next: 'open the PR', status: 'disconnected' })
  })
})
