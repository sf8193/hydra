// The kill rule: a kill is authority over a session, not over the operator's questions. A session's kill (`kill_session`, any caller,
// main's too, or `hydra kill` from a session's shell with its token) is refused while the target's thread has decisions waiting on the operator, listing them,
// unless it drops them; the operator's own kill is not held. A kill that goes ahead withdraws them and names every one, in the thread
// and to the killer (a destroy deletes the thread, and the notice with it).

import { afterEach, beforeAll, afterAll, beforeEach, expect, spyOn, test } from 'bun:test'
import * as lifecycle from '../../app/session-lifecycle.js'
import { rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { engines } from '../../sessions/engine-instances.js'
import { executeTool } from '../../app/bridge-dispatch.js'
import { handleCLIRequest } from '../../app/cli-handler.js'
import { killSession } from '../../app/session-lifecycle.js'
import { bindDecisionWithdrawals, killDecisions, withdrawThread, withdrawableDecisions } from '../../app/decisions.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { sessionTokenHash } from '../../sessions/cli-caller.js'
import { STATE_DIR, gateway } from '../../infra/config.js'
import { DECISIONS_LOG, closedLine, readLog } from '../../infra/decision-log.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'

const NOW = Date.parse('2026-12-13T00:30:00Z')
const at = '2026-12-13T00:00:00Z'
const ask = (id: string, thread: string, extra = {}) => ({ event: 'asked', kind: 'ask', id, session: 'kid', thread, messageId: `m-${id}`, question: `Q ${id}?`, options: ['x', 'y'], pick: 'a', at, ...extra })
const act = (id: string, thread: string) => ({ event: 'acted', id, session: 'kid', thread, messageId: `m-${id}`, did: `did ${id}`, rule: 'r', at })
const writeLog = (lines: object[]) => writeFileSync(join(STATE_DIR, DECISIONS_LOG), lines.map(l => '\n' + JSON.stringify(l)).join(''))

let tmux: FakeTmux, orig: Record<string, unknown> = {}, posts: string[] = [], deleted: string[] = [], seq = 0, offWithdrawals = () => {}
const seeded: SessionInfo[] = []
beforeAll(() => {
  orig = { send: gateway.send, edit: gateway.edit, react: gateway.react, delete: gateway.delete, deleteThread: gateway.deleteThread, fetchChannel: gateway.fetchChannel, getThreadStarterInfo: gateway.getThreadStarterInfo, rp: registry.persist, tp: threadRegistry.persist }
  ;(registry as any).persist = () => {}
  ;(threadRegistry as any).persist = () => {}
})
afterAll(() => {
  const { rp, tp, ...g } = orig
  Object.assign(gateway as any, g)
  ;(registry as any).persist = rp
  ;(threadRegistry as any).persist = tp
})
beforeEach(() => {
  tmux = withFakeTmux()
  posts = []
  deleted = []
  offWithdrawals = bindDecisionWithdrawals()
  Object.assign(gateway as any, {
    send: async (c: string, t: string) => { posts.push(`${c}: ${t}`); return { id: 'p', channelId: c } }, edit: async (_c: string, id: string) => id, react: async () => {}, delete: async () => {},
    deleteThread: async (id: string) => { deleted.push(id) }, fetchChannel: async () => ({ isThread: true, isDM: false, parentId: 'ch-parent' }), getThreadStarterInfo: async () => ({ starterId: 'anchor' }),
  })
})
afterEach(() => {
  offWithdrawals()
  tmux.restore()
  for (const s of seeded.splice(0)) { registry.delete(s.sessionId); registry.deleteThread(s.threadId); threadRegistry.threads.delete(s.threadId) }
  rmSync(join(STATE_DIR, DECISIONS_LOG), { force: true })
})

function seed(name: string, threadId: string, extra: Partial<SessionInfo> = {}): SessionInfo {
  const info = { sessionId: `sess-kd-${++seq}`, topic: 't', threadId, createdAt: 1, lastActive: 1, tmuxName: name, listening: false, engine: 'claude', adapter: engines.claude, sessionType: 'thread_owner', anchorChannelId: 'ch-parent', anchorMessageId: 'anchor', ...extra } as SessionInfo
  info.sessionTokenHash = sessionTokenHash(`tok-${info.sessionId}`)
  registry.set(info.sessionId, info)
  registry.setThread(threadId, info.sessionId)
  threadRegistry.threads.set(threadId, { threadId, topic: 't', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0, sessionHistory: [], hydraMade: true })
  tmux.alive(name)
  seeded.push(info)
  return info
}
const text = (r: { content: Array<{ text: string }> }) => r.content[0].text
const flush = () => new Promise(r => setTimeout(r, 5))

test('only asks still waiting hold a kill; it withdraws them and standing acts, not one closed, past its expiry, or in another thread', () => {
  writeLog([ask('a000000001', 'th-1'), ask('a000000002', 'th-1'), act('a000000003', 'th-1'), ask('a000000004', 'th-1', { expiresAt: '2026-12-13T00:10:00Z' }), ask('a000000005', 'th-2'),
    { event: 'closed', id: 'a000000002', how: 'tap', choice: 'a', by: '100', evidence: { clickerId: '100', text: 'x', at }, at }])
  const kid = { sessionId: 's-1', threadId: 'th-1', tmuxName: 'kid', sessionType: 'thread_owner' } as SessionInfo
  expect(killDecisions(kid, true, STATE_DIR, NOW)).toEqual({ refusal: 'cannot kill kid — its thread has a decision waiting on the operator: decision a000000001 "Q a000000001?". Nothing was killed. Wait for the answer, or kill anyway with drop_decisions: true (hydra kill: --drop-decisions): each of its decisions and acts is withdrawn, its card says so, and you are told which, as is the thread (its parent channel, if you destroy it)' })
  expect(withdrawableDecisions(readLog(STATE_DIR), 'th-1', NOW).map(d => d.id)).toEqual(['a000000001', 'a000000003'])
  expect('refusal' in killDecisions(kid, false, STATE_DIR, NOW)).toBe(false)
  expect('refusal' in killDecisions({ ...kid, threadId: 'th-3' }, true, STATE_DIR, NOW)).toBe(false)
  // A guest speaks for no thread: its kill withdraws nothing, so nothing holds it.
  expect('refusal' in killDecisions({ ...kid, sessionType: 'thread_guest' } as SessionInfo, true, STATE_DIR, NOW)).toBe(false)
})

test('the killer is told what the kill withdrew, as the log records it: an ask posted while the kill ran is named too', () => {
  writeLog([ask('a000000001', 'th-1')])
  const kid = { sessionId: 's-1', threadId: 'th-1', tmuxName: 'kid', sessionType: 'thread_owner' } as SessionInfo
  const d = killDecisions(kid, false)
  if ('refusal' in d) throw new Error(d.refusal)
  expect(d.withdrew()).toBeUndefined()
  writeLog([ask('a000000001', 'th-1'), ask('a000000002', 'th-1')])
  withdrawThread('th-1')
  expect(d.withdrew()).toBe('Withdrawn with the kill: decision a000000001 "Q a000000001?"; decision a000000002 "Q a000000002?".')
  // Read by log position, not the clock: a withdrawal written before the kill began is not this kill's, whatever its time says.
  writeLog([ask('a000000003', 'th-1'), { event: 'closed', id: 'a000000003', how: 'withdrawn', by: 'hydra', evidence: { text: 'k', at: '2099-01-01T00:00:00Z' }, at: '2099-01-01T00:00:00Z' }])
  const later = killDecisions(kid, false)
  if ('refusal' in later) throw new Error(later.refusal)
  expect(later.withdrew()).toBeUndefined()
})

test('a session\'s kill, and main\'s, is refused before anything is killed while the thread has a decision waiting', async () => {
  const pm = seed('pm', 'th-pm')
  const kid = seed('kid', 'th-kid', { parentId: pm.sessionId })
  writeLog([ask('a000000001', 'th-kid'), ask('a000000002', 'th-kid')])
  for (const caller of [pm.sessionId, 'main']) {
    for (const destroy of [false, true]) {
      const r = await executeTool('kill_session', { session_id: kid.sessionId, destroy }, caller)
      expect(r.isError).toBe(true)
      expect(text(r)).toContain('its thread has 2 decisions waiting on the operator: decision a000000001 "Q a000000001?"; decision a000000002 "Q a000000002?". Nothing was killed')
      expect(registry.get(kid.sessionId)).toBeDefined()
    }
  }
})

test('a session with no authority over the target hears that, not the target\'s decisions', async () => {
  const other = seed('other', 'th-other')
  const kid = seed('kid', 'th-kid')
  writeLog([ask('a000000001', 'th-kid')])
  const r = await executeTool('kill_session', { session_id: kid.sessionId }, other.sessionId)
  expect(r.isError).toBe(true)
  expect(text(r)).not.toContain('a000000001')
})

test('an act does not hold a kill; the kill withdraws it and names it in the reply and the thread', async () => {
  const pm = seed('pm', 'th-pm')
  const kid = seed('kid', 'th-kid', { parentId: pm.sessionId })
  writeLog([act('a000000002', 'th-kid')])
  const r = await executeTool('kill_session', { session_id: kid.sessionId }, pm.sessionId)
  expect(r.isError).toBeFalsy()
  expect(text(r)).toBe(`killed session ${kid.sessionId}. Withdrawn with the kill: act a000000002 "did a000000002".`)
  await flush()
  expect(posts).toContain('th-kid: Withdrawn with the kill: act a000000002 "did a000000002".')
})

test('with drop_decisions the kill goes ahead: each decision and standing act is withdrawn, and the thread is told which', async () => {
  const pm = seed('pm', 'th-pm')
  const kid = seed('kid', 'th-kid', { parentId: pm.sessionId })
  writeLog([ask('a000000001', 'th-kid'), act('a000000002', 'th-kid')])
  const r = await executeTool('kill_session', { session_id: kid.sessionId, drop_decisions: true }, pm.sessionId)
  expect(r.isError).toBeFalsy()
  expect(registry.get(kid.sessionId)).toBeUndefined()
  const log = readLog(STATE_DIR)
  expect(['a000000001', 'a000000002'].map(id => closedLine(log, id)?.how)).toEqual(['withdrawn', 'withdrawn'])
  await flush()
  expect(posts).toContain('th-kid: Withdrawn with the kill: decision a000000001 "Q a000000001?"; act a000000002 "did a000000002".')
})

test('a destroy deletes the thread and its notice, so the reply names what was withdrawn', async () => {
  const pm = seed('pm', 'th-pm')
  const kid = seed('kid', 'th-kid', { parentId: pm.sessionId })
  writeLog([ask('a000000001', 'th-kid')])
  const r = await executeTool('kill_session', { session_id: kid.sessionId, destroy: true, drop_decisions: true }, pm.sessionId)
  expect(deleted).toEqual(['th-kid'])
  expect(text(r)).toBe(`killed session ${kid.sessionId} and deleted its thread th-kid. Withdrawn with the kill: decision a000000001 "Q a000000001?".`)
  // The thread's own notice went with it, so the parent channel is told.
  await flush()
  expect(posts).toContain('ch-parent: Withdrawn from thread th-kid, now deleted: decision a000000001 "Q a000000001?".')
})

test('hydra kill from a session waits on the decisions unless --drop-decisions; from the operator\'s shell it never waits', async () => {
  const req = (params: Record<string, unknown>, caller?: unknown) => ({ type: 'cli' as const, command: 'kill', id: `kd-${++seq}`, params, ...(caller !== undefined && { caller }) })
  const pm = seed('pm', 'th-pm')
  for (const destroy of [false, true]) {
    const kid = seed('kid', 'th-kid', { parentId: pm.sessionId })
    writeLog([ask('a000000001', 'th-kid')])
    const held = await handleCLIRequest(req({ name: 'kid', ...(destroy && { destroy }) }, { token: `tok-${pm.sessionId}` }))
    expect(held).toMatchObject({ ok: false, error: expect.stringContaining('cannot kill kid — its thread has a decision waiting on the operator') })
    expect(registry.get(kid.sessionId)).toBeDefined()
    const dropped = await handleCLIRequest(req({ name: 'kid', dropDecisions: true, ...(destroy && { destroy }) }, { token: `tok-${pm.sessionId}` }))
    expect(dropped).toMatchObject({ ok: true, data: { killed: 'kid', withdrew: 'Withdrawn with the kill: decision a000000001 "Q a000000001?".' } })
  }
  const kid = seed('kid', 'th-kid', { parentId: pm.sessionId })
  writeLog([ask('a000000002', 'th-kid')])
  expect(await handleCLIRequest(req({ name: 'kid' }))).toMatchObject({ ok: true, data: { withdrew: 'Withdrawn with the kill: decision a000000002 "Q a000000002?".' } })
  expect(registry.get(kid.sessionId)).toBeUndefined()
})

test('hydra kill from a session answers to its authority before the thread\'s decisions; an unverified caller is refused', async () => {
  const req = (params: Record<string, unknown>, caller?: unknown) => ({ type: 'cli' as const, command: 'kill', id: `kd-${++seq}`, params, ...(caller !== undefined && { caller }) })
  const other = seed('other', 'th-other')
  const kid = seed('kid', 'th-kid')
  writeLog([ask('a000000001', 'th-kid')])
  const refused = await handleCLIRequest(req({ name: 'kid' }, { token: `tok-${other.sessionId}` }))
  expect(refused.ok).toBe(false)
  expect(JSON.stringify(refused)).not.toContain('a000000001')
  expect(registry.get(kid.sessionId)).toBeDefined()
  // A session's environment with no token cannot show which session it is: refused, never read as the operator, and shown no questions.
  const unverified = await handleCLIRequest(req({ name: 'kid' }, { inSession: true }))
  expect(unverified).toMatchObject({ ok: false, error: expect.stringContaining('cannot kill kid — it runs in a hydra session') })
  expect(JSON.stringify(unverified)).not.toContain('a000000001')
  expect(registry.get(kid.sessionId)).toBeDefined()
})

test('the operator\'s kill +d in chat names what it withdrew in the parent channel, since the thread and its notice are deleted', async () => {
  const { handleThreadKillIntercept } = await import('../../app/commands/thread.js')
  const kid = seed('kid', 'th-kid')
  writeLog([ask('a000000001', 'th-kid')])
  await handleThreadKillIntercept({ channelId: 'th-kid', effectiveThreadId: 'th-kid', isThread: true, id: 'msg-1', userId: '100', authorUsername: 'op' } as any, { destroy: true })
  await flush()
  expect(deleted).toEqual(['th-kid'])
  expect(registry.get(kid.sessionId)).toBeUndefined()
  expect(posts).toContain('ch-parent: Withdrawn from thread th-kid, now deleted: decision a000000001 "Q a000000001?".')
})

// A session's `hydra spawn` is its child, as by spawn_session, so it may `hydra kill` (or kill_session) what it spawned.
test('a session may hydra kill what it hydra spawned', async () => {
  const req = (command: string, params: Record<string, unknown>, caller?: unknown) => ({ type: 'cli' as const, command, id: `kd-${++seq}`, params, ...(caller !== undefined && { caller }) })
  const pm = seed('pm', 'th-pm')
  const spawned: Record<string, unknown>[] = []
  const spy = spyOn(lifecycle, 'doSpawnSession').mockImplementation((async (_p: string, _c: unknown, _m: unknown, opts: Record<string, unknown>) => {
    spawned.push(opts)
    const kid = seed('kid', 'th-kid', { parentId: opts.parentId as string })
    return { name: kid.tmuxName, sessionId: kid.sessionId, threadId: kid.threadId, url: '' }
  }) as any)
  try {
    expect(await handleCLIRequest(req('spawn', { prompt: 'go', initiator: 'pm', idempotencyKey: `kd-spawn-${seq}` }, { token: `tok-${pm.sessionId}` }))).toMatchObject({ ok: true })
  } finally { spy.mockRestore() }
  expect(spawned[0]).toMatchObject({ parentId: pm.sessionId, askedBy: pm.sessionId })
  expect(await handleCLIRequest(req('kill', { name: 'kid' }, { token: `tok-${pm.sessionId}` }))).toMatchObject({ ok: true, data: { killed: 'kid' } })
})

test('a kill that keeps the thread\'s session (a handoff, a respawn) leaves its decisions open', async () => {
  const kid = seed('kid', 'th-kid')
  writeLog([ask('a000000001', 'th-kid')])
  await killSession(kid, 'handed off', { keepWatches: true })
  expect(closedLine(readLog(STATE_DIR), 'a000000001')).toBeUndefined()
})
