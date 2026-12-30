// The Slack home-tab dashboard shows each live session with its emoji (app/dashboard.ts `rowsOf`): a session born for a specialist with
// `emoji = "🔐"` is on that specialist's row, which wears it (🧩 when it declares none), and an ordinary session and a name outside the catalog keep their catalog prism (🌈, 🔹).
// The dashboard publishes only on the Slack platform, a module-load constant, so this file is its own: it sets CHAT_PLATFORM before the first daemon import
// (the suite runs each file isolated) and drives `refreshDashboardNow` into a stubbed `publishHomeTab`.
import { describe, test, expect, afterAll } from 'bun:test'
import { rmSync, writeFileSync } from 'fs'
import { join } from 'path'

const env = { p: process.env.CHAT_PLATFORM, b: process.env.SLACK_BOT_TOKEN, a: process.env.SLACK_APP_TOKEN }
process.env.CHAT_PLATFORM = 'slack'; process.env.SLACK_BOT_TOKEN = 'x'; process.env.SLACK_APP_TOKEN = 'x'
const { gateway, STATE_DIR, PLATFORM } = await import('../../infra/config.js')
for (const [k, v] of [['CHAT_PLATFORM', env.p], ['SLACK_BOT_TOKEN', env.b], ['SLACK_APP_TOKEN', env.a]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
const { registry } = await import('../../sessions/registry.js')
const { _setHydraConfigForTesting } = await import('../../infra/hydra-config.js')
const { refreshDashboardNow, __test: dashboardTest } = await import('../../app/dashboard.js')
const { fakeAdapter } = await import('./test-harness.js')
const { slackClassicHomeBlocks } = await import('../../gateways/slack-home-classic.js')
type ClassicBoard = import('../../shared/home-board-classic.js').ClassicBoard

process.stderr.write = (() => true) as any

const decl = (id: string, over: Record<string, unknown> = {}) => ({ id, workdir: '/srv/x', kickoff: 'k', homePlace: '555', reachableBy: [], sessions: 'shared', maxSessions: 20, renamedFrom: [], restricted: false, ...over })
const ACCESS = join(STATE_DIR, 'access.json')
writeFileSync(ACCESS, JSON.stringify({ dmPolicy: 'pairing', allowFrom: ['U1'], groups: {}, pending: {} }))
afterAll(() => { rmSync(ACCESS, { force: true }); _setHydraConfigForTesting(undefined) })

/** The home tab as the dashboard publishes it and Slack draws it: every block's text, one string. */
function published(): Promise<string> {
  return new Promise((resolve, reject) => {
    ;(gateway as any).publishHomeTab = async (_user: string, board: ClassicBoard) => { resolve(JSON.stringify(slackClassicHomeBlocks(board))) }
    setTimeout(() => reject(new Error('the dashboard did not publish')), 5000).unref()
    refreshDashboardNow()
  })
}

let n = 0
describe('dashboard.ts rows', () => {
  test('the platform is Slack here', () => { expect(PLATFORM).toBe('slack') })

  test('each live session\'s row wears its emoji', async () => {
    _setHydraConfigForTesting({
      operator: 'op', connectors: {}, gateways: {}, slackApps: {}, places: {}, schedules: {}, rules: [],
      people: { op: { id: 'op', addresses: ['slack:U1'], roles: [], name: 'op' } },
      specialists: { ops: decl('ops', { emoji: '🔐' }), plain: decl('plain') },
    } as any)
    const kinds = [
      { name: 'prism', specialist: 'ops', row: '🔐 *ops* · no run on record' },     // born for a specialist with an emoji: on that specialist's row
      { name: 'prism', row: '🌈 *prism* — fixing auth middleware' },          // ordinary
      { name: 'prism', specialist: 'plain', row: '🧩 *plain* · no run on record' },  // a specialist with no emoji
      { name: 'not-in-the-catalog', row: '🔹 *not-in-the-catalog* — fixing auth middleware' }, // outside the catalog
    ]
    for (const k of kinds) {
      const id = `eve-dash-${++n}`
      registry.set(id, {
        sessionId: id, tmuxName: k.name, threadId: `${id}-thread`, topic: 'fixing auth middleware', description: 'fixing auth middleware', createdAt: Date.now(), lastActive: Date.now(),
        listening: false, engine: 'claude', sessionType: 'thread_owner', ...(k.specialist && { policy: { specialist: k.specialist, restricted: false } }),
        adapter: fakeAdapter({ liveness: () => 'alive', usage: () => null }),
      } as any)
      try {
        const tab = await published()
        expect(tab).toContain(k.row)
        expect(tab).toContain(`home:status:${id}`)
      } finally { registry.delete(id) }
    }
  })

  // Guards: the tab publishing the board other surfaces draw instead of the classic one (its sessions carry `status.state`, its title is fixed),
  // and a periodic status check publishing when no status changed, or never publishing again once one did.
  test('the tab is the classic board, and a status check publishes only when a status changed', async () => {
    const id = `eve-dash-${++n}`
    const info = {
      sessionId: id, tmuxName: 'prism', threadId: `${id}-thread`, topic: 'x', description: 'x', createdAt: Date.now(), lastActive: Date.now(),
      listening: false, engine: 'claude', sessionType: 'thread_owner', adapter: fakeAdapter({ liveness: () => 'alive', usage: () => null }),
    }
    registry.set(id, info as any)
    const boards: ClassicBoard[] = []
    const users: string[] = []
    let failNext = true
    ;(gateway as any).publishHomeTab = async (user: string, board: ClassicBoard) => { users.push(user); if (failNext) { failNext = false; throw new Error('slack down') } boards.push(board) }
    try {
      await dashboardTest!.publish(true)   // fails: the next unchanged check must try again, not skip as already published
      expect(boards).toHaveLength(0)
      await dashboardTest!.publish(true)
      await dashboardTest!.publish(true)
      expect(boards).toHaveLength(1)
      expect(users).toEqual(['U1', 'U1'])
      expect(boards[0]!.title).toBe('Active Sessions')
      expect(boards[0]!.sessions.find(s => s.sessionId === id)!.status.state).toBeDefined()
      ;(info as any).adapter = fakeAdapter({ liveness: () => 'alive', isConnected: () => true, usage: () => null })   // it connects: the status changes
      await dashboardTest!.publish(true)
      expect(boards).toHaveLength(2)
    } finally { registry.delete(id) }
  })
})
