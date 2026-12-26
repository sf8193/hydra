// Which board the Home tab publishes (app/dashboard.ts tabBoard): the classic one unless hydra.toml sets a layout for the surface the active gateway draws
// (`homeDrawing.surface`). The platform is a module-load constant, so this file is its own: it sets CHAT_PLATFORM before the first daemon import.
import { describe, test, expect, afterAll } from 'bun:test'
import { rmSync, writeFileSync } from 'fs'
import { join } from 'path'

const env = { p: process.env.CHAT_PLATFORM, b: process.env.SLACK_BOT_TOKEN, a: process.env.SLACK_APP_TOKEN }
process.env.CHAT_PLATFORM = 'slack'; process.env.SLACK_BOT_TOKEN = 'x'; process.env.SLACK_APP_TOKEN = 'x'
const { gateway, STATE_DIR } = await import('../../infra/config.js')
for (const [k, v] of [['CHAT_PLATFORM', env.p], ['SLACK_BOT_TOKEN', env.b], ['SLACK_APP_TOKEN', env.a]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
const { registry } = await import('../../sessions/registry.js')
const { _setHydraConfigForTesting } = await import('../../infra/hydra-config.js')
const { refreshDashboardNow, __test: dashboardTest } = await import('../../app/dashboard.js')
const { fakeAdapter } = await import('./test-harness.js')
const { transport } = await import('../../sessions/bridge-transport.js')
const { DECISIONS_LOG } = await import('../../infra/decision-log.js')
const { HOME_DRAWING } = await import('../../gateways/discord-home.js')
const { DEFAULT_LAYOUT } = await import('../../shared/home-layout.js')

process.stderr.write = (() => true) as any
const ACCESS = join(STATE_DIR, 'access.json')
writeFileSync(ACCESS, JSON.stringify({ dmPolicy: 'pairing', allowFrom: ['U1'], groups: {}, pending: {} }))
afterAll(() => { rmSync(ACCESS, { force: true }); registry.delete('hts-1'); _setHydraConfigForTesting(undefined) })

const config = (home?: Record<string, unknown>) => _setHydraConfigForTesting({
  operator: 'op', connectors: {}, gateways: {}, slackApps: {}, places: {}, schedules: {}, rules: [], specialists: {},
  people: { op: { id: 'op', addresses: ['slack:U1'], roles: [], name: 'op' } },
  ...(home ? { home } : {}),
} as any)
registry.set('hts-1', {
  sessionId: 'hts-1', tmuxName: 'prism', threadId: 'hts-1-thread', topic: 'x', description: 'x', createdAt: Date.now(), lastActive: Date.now(),
  listening: false, engine: 'claude', sessionType: 'thread_owner', adapter: fakeAdapter({ liveness: () => 'alive', usage: () => null }),
} as any)
const slackDrawing = (gateway as any).homeDrawing
const tab = () => dashboardTest!.tabBoard().then(t => t.board as unknown as Record<string, unknown>)
const published = () => new Promise<Record<string, unknown>>((resolve, reject) => {
  ;(gateway as any).publishHomeTab = async (_user: string, board: Record<string, unknown>) => { resolve(board) }
  setTimeout(() => reject(new Error('the dashboard did not publish')), 5000).unref()
  refreshDashboardNow()
})

describe('the Home tab is the classic board unless hydra.toml sets a layout for the surface the gateway draws', () => {
  test('the Slack gateway names its surface "slack" and draws the tree, nested; it has no default layout, so the tab is the classic board until one is set', () => {
    expect(slackDrawing).toMatchObject({ surface: 'slack', nests: true })
    expect(slackDrawing.layout).toBeUndefined()
  })

  test('no [home] table: the classic board, and that is what is published', async () => {
    config()
    expect('layout' in await tab()).toBe(false)
    expect('layout' in await published()).toBe(false)
  })

  test('[home.slack] set: the board of that layout, nested', async () => {
    config({ slack: { modules: ['on_you', 'tree'] } })
    const b = await tab()
    expect(b.layout).toEqual(['on_you', 'tree'])
    expect(b.nested).toBe(true)
    expect(((await published()).layout)).toEqual(['on_you', 'tree'])
  })

  test('the publish key moves with what the tab draws, not only with statuses: a tree_root that is not live is a line on the tab, and a second read of the same board has the same key', async () => {
    const key = async () => (await dashboardTest!.tabBoard()).key
    config({ slack: { modules: ['on_you', 'tree'] } })
    const before = await key()
    expect(await key()).toBe(before)
    config({ slack: { modules: ['on_you', 'tree'], treeRoot: 'ghost' } })
    expect(await key()).not.toBe(before)
  })

  test('only [home.discord] set: the Slack tab stays classic', async () => {
    config({ discord: { modules: ['on_you', 'on_me', 'on_others'] } })
    expect('layout' in await tab()).toBe(false)
  })

  test('a Discord gateway never draws the Slack tree: with only [home.slack] set it is the classic board, and with [home.discord] set it is the Discord layout, not nested', async () => {
    ;(gateway as any).homeDrawing = HOME_DRAWING
    try {
      config({ slack: { modules: ['on_you', 'tree'] } })
      expect('layout' in await tab()).toBe(false)
      config({ discord: { modules: ['on_you', 'on_me', 'on_others'] } })
      const b = await tab()
      expect(b.layout).toEqual(['on_you', 'on_me', 'on_others'])   // a session in trouble is an item in a holder group, so no tree is added
      expect(b.nested).toBe(false)
    } finally { ;(gateway as any).homeDrawing = slackDrawing }
  })
})

describe('the agent a board names is the gateway\'s bot name', () => {
  // Guards: `gateway.botName` never reaching the board, so every On me group drew without the agent the operator reads it as.
  const probe = async () => ({ status: 'working' as const, actionable: false, oauthUrl: null })
  test('homeBoards puts the gateway\'s botName on the board as `agent`; a gateway with none leaves it off', async () => {
    ;(gateway as any).homeDrawing = HOME_DRAWING
    try {
      ;(gateway as any).botName = 'hydra'
      expect((await dashboardTest!.homeBoards(probe)('none', true, 10)).agent).toBe('hydra')
      ;(gateway as any).botName = null
      expect((await dashboardTest!.homeBoards(probe)('none', true, 10)).agent).toBeUndefined()
    } finally { delete (gateway as any).botName; ;(gateway as any).homeDrawing = slackDrawing }
  })
})

describe('rowsOf reads what the board nests and orders by: a guest\'s host, and its specialist\'s home_layout', () => {
  const probe = async () => ({ status: 'working' as const, actionable: false, oauthUrl: null })
  const live = (id: string, over: Record<string, unknown> = {}) => {
    const info = { sessionId: id, tmuxName: id, threadId: `${id}-thread`, topic: 'x', description: 'x', createdAt: Date.now(), lastActive: Date.now(), listening: false, engine: 'claude', sessionType: 'thread_owner', adapter: fakeAdapter({ liveness: () => 'alive', usage: () => null }), ...over }
    registry.set(id, info as any)
    return info as any
  }
  const done = (...ids: string[]) => { for (const id of ids) registry.delete(id) }

  test('a guest in its host\'s thread has the host as hostId; a session that spawned another has no hostId', async () => {
    const host = live('hts-host')
    const guest = live('hts-guest', { sessionType: 'thread_guest', threadId: host.threadId })
    registry.setThread(host.threadId, 'hts-host')
    try {
      const { rows } = await dashboardTest!.rowsOf([host, guest], 10, new Map(), probe)
      expect(rows.find(r => r.name === 'hts-guest')!.hostId).toBe('hts-host')
      expect(rows.find(r => r.name === 'hts-host')!.hostId).toBeUndefined()
    } finally { done('hts-host', 'hts-guest'); registry.deleteThread('hts-host-thread') }
  })

  test('a session\'s row carries the home_layout of the specialist it acts for, by its policy (actsFor), not by its name', async () => {
    _setHydraConfigForTesting({
      operator: 'op', connectors: {}, gateways: {}, slackApps: {}, places: {}, schedules: {}, rules: [],
      people: { op: { id: 'op', addresses: ['slack:U1'], roles: [], name: 'op' } },
      specialists: { ops: { id: 'ops', workdir: '/srv/x', kickoff: 'k', homePlace: '555', reachableBy: [], sessions: 'shared', maxSessions: 20, renamedFrom: [], restricted: false, homeLayout: ['on_others', 'on_you', 'on_me'] } },
    } as any)
    const bornFor = live('hts-ops', { policy: { specialist: 'ops', restricted: false } })
    const plain = live('ops')   // named as the specialist: a lookup by the session's name would hand it the layout
    try {
      const { rows } = await dashboardTest!.rowsOf([bornFor, plain], 10, new Map(), probe)
      expect(rows.find(r => r.name === 'hts-ops')!.holders).toEqual(['on_others', 'on_you', 'on_me'])
      expect(rows.find(r => r.name === 'ops')!.holders).toBeUndefined()
    } finally { done('hts-ops', 'ops') }
  })
})

describe('a decision card on the Slack tab', () => {
  const ids = Array.from({ length: 70 }, (_, i) => `htc-${i}`)
  const wire = (id: string) => transport.set(id, { sessionId: id, buf: '', socket: { write: () => true, end() {}, destroyed: false } } as never)
  // Guards: the docs saying the Slack tab shows no cards: with [home.slack] set it is built from the board, so a card shows, past the tab's 60-row cap too.
  test('with [home.slack] set, a card on a session past the tab\'s row cap (60 sessions with no bridge rank first) is in On you; off, it is nowhere', async () => {
    const base = Date.now()
    for (const [i, id] of ids.entries()) {
      registry.set(id, { sessionId: id, tmuxName: `htc${i}`, threadId: `${id}-thread`, topic: 't', createdAt: base, lastActive: base - i, listening: false, engine: 'claude', sessionType: 'thread_owner',
        adapter: fakeAdapter({ liveness: () => 'alive', usage: () => null }) } as never)
      if (id === 'htc-69') wire(id)
    }
    const carded = registry.get('htc-69')!
    registry.setThread(carded.threadId, carded.sessionId)
    writeFileSync(join(STATE_DIR, DECISIONS_LOG), '\n' + JSON.stringify({ event: 'asked', kind: 'ask', id: 'c1', session: carded.tmuxName, thread: carded.threadId, messageId: 'm-c1', question: 'Q c1?', options: ['x', 'y'], pick: 'a', at: new Date().toISOString() }))
    const needs = async () => ((await tab()).onYou as { needs: Array<{ text: string }> } | undefined)?.needs.map(n => n.text) ?? []
    try {
      _setHydraConfigForTesting({ decisions: { enabled: true }, operator: 'op', connectors: {}, gateways: {}, slackApps: {}, places: {}, schedules: {}, rules: [], specialists: {}, people: { op: { id: 'op', addresses: ['slack:U1'], roles: [], name: 'op' } }, home: { slack: { modules: ['on_you', 'tree'] } } } as any)
      expect(await needs()).toEqual(['Q c1?'])
      config({ slack: { modules: ['on_you', 'tree'] } })
      expect(await needs()).toEqual([])
    } finally {
      rmSync(join(STATE_DIR, DECISIONS_LOG), { force: true })
      registry.deleteThread(carded.threadId)
      for (const id of ids) { registry.delete(id); transport.delete(id) }
    }
  })
})
