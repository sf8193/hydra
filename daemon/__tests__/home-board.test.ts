// The Home board on demand reads a status only for the rows it will show, and asks that arrive while one board is being built share it.
import { afterAll, expect, test } from 'bun:test'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { registry } from '../../sessions/registry.js'
import { fakeAdapter } from './test-harness.js'

const ids = Array.from({ length: 200 }, (_, i) => `board-${i}`)
for (const [i, id] of ids.entries()) {
  registry.set(id, {
    sessionId: id, tmuxName: `board${i}`, threadId: `${id}-thread`, topic: 't', createdAt: Date.now(), lastActive: Date.now() - i,
    listening: false, engine: 'claude', sessionType: 'thread_owner', adapter: fakeAdapter({ isAlive: () => true, usage: () => null }),
  } as never)
}
afterAll(() => { for (const id of ids) registry.delete(id) })

// Guards: a status probe (a pane read, a liveness check) for every live session on each /home, and one burst of /home reading each of them again.
test('200 live sessions: 40 rows read once for two asks at the same time, the other 160 counted unread', async () => {
  let probes = 0
  const boardFor = dashboardTest!.homeBoards(async () => { probes++; await Bun.sleep(5); return { status: 'idle', actionable: false, oauthUrl: null } })
  const [a, b] = await Promise.all([boardFor('C-general', false, 40), boardFor('C-general', false, 40)])
  expect(probes).toBe(40)
  expect(b).toBe(a)
  expect(a.sessions.map(s => s.sessionId)).toEqual(ids.slice(0, 40))
  expect(a.more).toBe(160)
  // Once built, the next ask reads afresh.
  await boardFor('C-general', false, 40)
  expect(probes).toBe(80)
})
