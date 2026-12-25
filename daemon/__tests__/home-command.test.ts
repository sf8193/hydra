import { afterEach, describe, expect, test } from 'bun:test'
import { answerHomeAutocomplete, answerHomeRequest, HOME_REFUSAL } from '../../app/home-command.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { registry, type SessionInfo } from '../../sessions/registry.js'
import { fakeAdapter } from './test-harness.js'
import type { HydraConfig } from '../../config/types.js'
import type { HomeRequest } from '../../gateways/gateway.js'
import type { HomeBoard } from '../../shared/home-board.js'
import { NEEDS_LAYOUT } from '../../shared/home-layout.js'

// The suite runs as the discord platform (CHAT_PLATFORM unset).
const config: HydraConfig = {
  operator: 'op', connectors: {}, gateways: {}, slackApps: {}, specialists: {}, places: {}, schedules: {}, rules: [],
  people: { op: { id: 'op', addresses: ['discord:100000000000000001'], roles: [], name: 'op' } },
}

const added: string[] = []
afterEach(() => {
  for (const id of added.splice(0)) {
    const s = registry.get(id)
    if (s) registry.deleteThread(s.threadId)
    registry.delete(id)
  }
  _setHydraConfigForTesting(undefined)
})

async function ask(userId: string, over: Partial<HomeRequest> = {}): Promise<{ answered?: HomeBoard; refused?: string }> {
  const got: { answered?: HomeBoard; refused?: string } = {}
  const req: HomeRequest = {
    userId, channelId: 'C-general', all: false, rows: 10, ...over,
    answer: async board => { got.answered = board },
    refuse: async text => { got.refused = text },
  }
  await answerHomeRequest(req)
  return got
}

function addSession(id: string, over: Partial<SessionInfo> = {}): void {
  const now = Date.now()
  const threadId = `t-${id}`
  registry.set(id, {
    sessionId: id, tmuxName: id, threadId, topic: id, createdAt: now, lastActive: now,
    listening: false, engine: 'claude', sessionType: 'thread_owner',
    adapter: fakeAdapter({ liveness: () => 'alive', usage: () => null }),
    ...over,
  } as SessionInfo)
  registry.setThread(threadId, id)
  added.push(id)
}

describe('/home: the operator gets the board, anyone else a refusal', () => {
  test('the operator is answered with the board', async () => {
    _setHydraConfigForTesting(config)
    const got = await ask('100000000000000001')
    expect(got.refused).toBeUndefined()
    expect(got.answered).toMatchObject({ title: 'Active Sessions', sessions: [], more: 0 })
  })

  test('anyone else is refused and shown nothing (with or without who)', async () => {
    _setHydraConfigForTesting(config)
    expect(await ask('100000000000000002')).toEqual({ refused: HOME_REFUSAL })
    expect(await ask('100000000000000002', { who: 'Ops' })).toEqual({ refused: HOME_REFUSAL })
  })

  test('with no operator in hydra.toml, everyone is refused', async () => {
    _setHydraConfigForTesting({ ...config, operator: undefined } as unknown as HydraConfig)
    expect(await ask('100000000000000001')).toEqual({ refused: HOME_REFUSAL })
  })

  test('autocomplete returns current holders for the operator (respecting scope) and [] for anyone else', async () => {
    _setHydraConfigForTesting(config)
    const now = Date.now()
    addSession('pm', {
      progress: { inFlight: 'on it', next: 'go', needsYou: [], at: now, overview: { at: now, items: [
        { key: 'K-1', move: 'confirm wire', holder: { external: 'Ops' }, seen: now - 3_000 },
        { key: 'K-2', move: 'review fee', holder: { external: 'FinOps' }, seen: now - 2_000 },
      ] } },
    })
    addSession('other', {
      progress: { inFlight: 'on it', next: 'go', needsYou: [], at: now, overview: { at: now, items: [
        { key: 'K-3', move: 'sign contract', holder: { external: 'Legal' }, seen: now - 1_000 },
      ] } },
    })
    // Non-operator gets nothing (never leaks holder names).
    expect(await answerHomeAutocomplete({ userId: '100000000000000002', channelId: 'C-general', all: false, query: '' })).toEqual([])
    // Operator in a channel sees all holders; prefix matches come before substring matches.
    expect(await answerHomeAutocomplete({ userId: '100000000000000001', channelId: 'C-general', all: false, query: '' })).toEqual(['Ops', 'FinOps', 'Legal'])
    expect(await answerHomeAutocomplete({ userId: '100000000000000001', channelId: 'C-general', all: false, query: 'op' })).toEqual(['Ops', 'FinOps'])
    // Inside pm's thread, autocomplete scopes to pm's tree unless scope: all is set.
    expect(await answerHomeAutocomplete({ userId: '100000000000000001', channelId: 't-pm', all: false, query: '' })).toEqual(['Ops', 'FinOps'])
    expect(await answerHomeAutocomplete({ userId: '100000000000000001', channelId: 't-pm', all: true, query: '' })).toEqual(['Ops', 'FinOps', 'Legal'])
  })

  test('with >40 live sessions and sessions idle for days, who reads every session past the 40-row cap', async () => {
    _setHydraConfigForTesting(config)
    const now = Date.now()
    const DAY = 86_400_000
    // 45 recently active sessions with no Ops items, then 10 sessions idle for 3+ days holding items for Ops, me, and you.
    for (let i = 0; i < 45; i++) {
      addSession(`active-${i}`, { lastActive: now - i * 1_000 })
    }
    for (let i = 0; i < 10; i++) {
      addSession(`idle-${i}`, {
        lastActive: now - (3 + i) * DAY,
        progress: {
          inFlight: 'waiting', next: 'check', needsYou: [], at: now - (3 + i) * DAY,
          overview: {
            at: now - (3 + i) * DAY,
            items: [
              { key: `OPS-${i}`, move: `confirm wire ${i}`, holder: { external: 'Ops' }, seen: now - (10 - i) * 60_000 },
              { key: `ME-${i}`, move: `verify fix ${i}`, holder: 'me', seen: now - (10 - i) * 60_000 },
              { key: `YOU-${i}`, move: `approve ${i}`, holder: 'you', seen: now - (10 - i) * 60_000 },
            ],
          },
        },
      })
    }
    const boardFor = dashboardTest!.homeBoards(async () => ({ status: 'idle', actionable: false, oauthUrl: null }))

    // Without who, the 40-row cap leaves sessions unread (`more > 0`).
    const uncappedOff = await boardFor('C-general', false, 40, NEEDS_LAYOUT)
    expect(uncappedOff.more).toBeGreaterThan(0)

    // With who, all 55 sessions (including those past 40 and idle for days) are read (`more === 0`).
    const ops = await boardFor('C-general', false, 40, NEEDS_LAYOUT, 'Ops')
    expect(ops.more).toBe(0)
    expect(ops.who).toMatchObject({ kind: 'others' })
    expect((ops.who as { holders: { name: string; items: unknown[] }[] }).holders[0]!.items).toHaveLength(10)

    const me = await boardFor('C-general', false, 40, NEEDS_LAYOUT, 'me')
    expect(me.more).toBe(0)
    expect(me.onMe?.items).toHaveLength(10)

    const you = await boardFor('C-general', false, 40, NEEDS_LAYOUT, 'you')
    expect(you.more).toBe(0)
    expect(you.onYou?.needs).toHaveLength(10)

    // Autocomplete also sees holders from sessions past the 40-row cap.
    expect(await answerHomeAutocomplete({ userId: '100000000000000001', channelId: 'C-general', all: false, query: 'ops' })).toEqual(['Ops'])
  })

  test('autocomplete never calls adapter.liveness (zero tmux calls even with 70 unconnected sessions)', async () => {
    _setHydraConfigForTesting(config)
    const now = Date.now()
    let livenessCalls = 0
    for (let i = 0; i < 70; i++) {
      addSession(`unconn-${i}`, {
        lastActive: now - i * 1_000,
        adapter: fakeAdapter({
          liveness: () => { livenessCalls++; throw new Error('autocomplete must not call liveness/tmux') },
          usage: () => null,
        }),
        ...(i === 65 ? {
          progress: {
            inFlight: 'waiting', next: 'go', needsYou: [], at: now,
            overview: { at: now, items: [{ key: 'K-65', move: 'confirm wire', holder: { external: 'Ops' }, seen: now - 1_000 }] },
          },
        } : {}),
      })
    }
    const choices = await answerHomeAutocomplete({ userId: '100000000000000001', channelId: 'C-general', all: false, query: '' })
    expect(livenessCalls).toBe(0)
    expect(choices).toEqual(['Ops'])
  })

  test('autocomplete includes both external holders when parent and builder name different holders on the same key', async () => {
    _setHydraConfigForTesting(config)
    const now = Date.now()
    addSession('pm', {
      progress: { inFlight: 'on it', next: 'go', needsYou: [], at: now, overview: { at: now, items: [
        { key: 'INC-1', move: 'wait on Ops', holder: { external: 'Ops' }, builder: 'worker', seen: now - 2_000 },
      ] } },
    })
    addSession('worker', {
      parentId: 'pm',
      progress: { inFlight: 'on it', next: 'go', needsYou: [], at: now, overview: { at: now, items: [
        { key: 'INC-1', move: 'wait on Legal', holder: { external: 'Legal' }, seen: now - 1_000 },
      ] } },
    })
    expect(await answerHomeAutocomplete({ userId: '100000000000000001', channelId: 'C-general', all: false, query: '' })).toEqual(['Ops', 'Legal'])
  })
})
