// Trouble hydra knows without a probe ranks first, and the row cap never hides what waits on the operator: it limits the rows, not which needs exist or how many are counted.
import { afterAll, beforeEach, expect, spyOn, test } from 'bun:test'
import { rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from '../../infra/config.js'
import { DECISIONS_LOG, openCards } from '../../infra/decision-log.js'
import { cardsByThread } from '../../infra/home-status.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { operatorConfig } from './decision-fixtures.js'
import { registry } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { DEFAULT_LAYOUT } from '../../shared/home-layout.js'
import { fakeAdapter } from './test-harness.js'

import * as paneProbeModule from '../../app/pane-probe.js'
import { __test as dashboardTest } from '../../app/dashboard.js'

const STUCK = 'stuck-name'

const BASE = Date.now()
const ids = Array.from({ length: 60 }, (_, i) => `kt-${i}`)
const wire = (id: string) => transport.set(id, { sessionId: id, buf: '', socket: { write: () => true, end() {}, destroyed: false } } as never)
for (const [i, id] of ids.entries()) {
  registry.set(id, {
    sessionId: id, tmuxName: id === 'kt-59' ? STUCK : `kt${i}`, threadId: `${id}-thread`, topic: 't', createdAt: BASE, lastActive: BASE - i,
    listening: false, engine: 'claude', sessionType: 'thread_owner', adapter: fakeAdapter({ liveness: () => 'alive', usage: () => null }),
  } as never)
}
beforeEach(() => { operatorConfig() })   // decisions on: the card below is the feature's
afterAll(() => { for (const id of ids) { registry.delete(id); transport.delete(id) } _setHydraConfigForTesting(undefined) })

const probe = async (s: { sessionId: string }) => ({ status: (transport.has(s.sessionId) ? 'idle' : 'disconnected') as 'idle' | 'disconnected', actionable: false, oauthUrl: null })

// Guards: removing the confirmed-stuck branch of knownTrouble: a connected session whose dialog a probe confirmed, least active of 60, would rank by activity, past the cap.
test('a session with a confirmed stuck dialog, least recently active of 60, is read among the first 40 rows', async () => {
  for (const id of ids) wire(id)
  const stuck = spyOn(paneProbeModule, 'confirmedStuckState').mockImplementation((name: string) => name === STUCK ? { kind: 'unknown_dialog', planPath: null, loginStage: null, oauthUrl: null } as never : null)
  try {
  const board = await dashboardTest!.homeBoards(probe)('C-general', true, 40, DEFAULT_LAYOUT)
  expect(board.sessions.map(s => s.sessionId)).toContain('kt-59')
  expect(board.sessions).toHaveLength(40)
  } finally { stuck.mockRestore() }
})

// Guards: trouble ranked first pushing a need off the board: the cap filled with sessions that have no bridge, one session waiting on the operator past it.
test('the cap filled with sessions in trouble does not hide a session waiting on the operator: its On you item and the count show', async () => {
  for (const id of ids) transport.delete(id)
  for (const [i, id] of ids.slice(0, 50).entries()) registry.get(id)!.lastActive = BASE + 1000 - i        // 50 sessions with no bridge: more than the 40 rows
  const waiting = registry.get('kt-55')!
  wire('kt-55')
  waiting.progress = { inFlight: 'x', next: 'y', needsYou: ['pick the refund'], at: Date.now() }
  const board = await dashboardTest!.homeBoards(probe)('C-general', true, 40, DEFAULT_LAYOUT)
  const needs = board.onYou?.needs ?? []
  expect(needs.map(n => n.text)).toContain('pick the refund')
  expect((board.onYou?.needs.length ?? 0) + (board.onYou?.more ?? 0)).toBe(1)
  expect(board.sessions.some(s => s.sessionId === 'kt-55')).toBe(true)
})

// Guards: a session stuck at a login dialog, which has no need line of its own, dropped past a cap filled with sessions that have no bridge.
test('the cap filled with sessions in trouble does not hide a session stuck at a login: it is read, in On you and counted', async () => {
  for (const id of ids) transport.delete(id)
  for (const [i, id] of ids.slice(0, 50).entries()) registry.get(id)!.lastActive = BASE + 1000 - i
  registry.get('kt-55')!.progress = undefined
  wire('kt-59')
  const stuck = spyOn(paneProbeModule, 'confirmedStuckState').mockImplementation((name: string) => name === STUCK ? { kind: 'login_required', planPath: null, loginStage: null, oauthUrl: null } as never : null)
  try {
    const stuckProbe = async (s: { sessionId: string; tmuxName: string }) => ({ status: (!transport.has(s.sessionId) ? 'disconnected' : s.tmuxName === STUCK ? 'login_required' : 'idle') as 'idle' | 'disconnected' | 'login_required', actionable: false, oauthUrl: null })
    const board = await dashboardTest!.homeBoards(stuckProbe)('C-general', true, 40, DEFAULT_LAYOUT)
    expect(board.sessions.some(s => s.sessionId === 'kt-59')).toBe(true)
    expect(board.sessions.find(s => s.sessionId === 'kt-59')!.status.state).toBe('login_required')
    expect((board.onYou?.needs.length ?? 0) + (board.onYou?.more ?? 0)).toBe(1)
  } finally { stuck.mockRestore() }
})

// Guards: the past-cap read taking only Progress and a confirmed dialog: a session whose one need is a decision card, past a cap filled with sessions that have no bridge, cut from the board and from On you.
test('the cap filled with sessions in trouble does not hide a session whose only need is a decision card: it is read, its card in On you and counted', async () => {
  for (const id of ids) transport.delete(id)
  for (const [i, id] of ids.slice(0, 50).entries()) registry.get(id)!.lastActive = BASE + 1000 - i
  for (const id of ids) registry.get(id)!.progress = undefined
  const carded = registry.get('kt-56')!
  wire('kt-56')
  registry.setThread(carded.threadId, carded.sessionId)
  const asked = { event: 'asked', kind: 'ask', id: 'c1', session: carded.tmuxName, thread: carded.threadId, messageId: 'm-c1', question: 'Q c1?', options: ['x', 'y'], pick: 'a', at: new Date().toISOString() }
  writeFileSync(join(STATE_DIR, DECISIONS_LOG), '\n' + JSON.stringify(asked))
  try {
    const board = await dashboardTest!.homeBoards(probe)('C-general', true, 40, DEFAULT_LAYOUT)
    expect(board.sessions.some(s => s.sessionId === 'kt-56')).toBe(true)
    expect((board.onYou?.needs ?? []).map(n => n.text)).toEqual(['Q c1?'])
    expect(board.onYou?.more ?? 0).toBe(0)
  } finally {
    rmSync(join(STATE_DIR, DECISIONS_LOG), { force: true })
    registry.deleteThread(carded.threadId)
  }
})

// Guards: the row order ignoring cards (its read past the cap still finds the session, so only this order shows it): the session whose only need is a card is read before an idle one active more recently.
test('a session whose only need is a decision card is ordered before sessions with no need, however recently they were active', () => {
  for (const id of ids) wire(id)
  for (const id of ids) registry.get(id)!.progress = undefined
  const carded = registry.get('kt-58')!, now = Date.now()
  registry.setThread(carded.threadId, carded.sessionId)
  const asked = { event: 'asked', kind: 'ask', id: 'c2', session: carded.tmuxName, thread: carded.threadId, messageId: 'm-c2', question: 'Q c2?', options: ['x', 'y'], pick: 'a', at: new Date(now).toISOString() }
  writeFileSync(join(STATE_DIR, DECISIONS_LOG), '\n' + JSON.stringify(asked))
  try {
    const order = dashboardTest!.liveSessions(cardsByThread(openCards(STATE_DIR, now))).map(s => s.sessionId)
    expect(order[0]).toBe('kt-58')   // kt-0 is the most recently active, kt-58 the second least
    expect(order.slice(1, 4)).toEqual(['kt-0', 'kt-1', 'kt-2'])
  } finally {
    rmSync(join(STATE_DIR, DECISIONS_LOG), { force: true })
    registry.deleteThread(carded.threadId)
  }
})
