// The kill rule: a destroy is authority over a session and its thread, not over the operator's questions in it. A session's destroy
// (`kill_session` with `destroy`, any caller, main's too, or `hydra kill --destroy` from a session's shell with its token) is refused while
// the thread has decisions waiting on the operator, listing them, unless it drops them; the operator's own kill is not held, nor a
// session's plain kill. A destroy that goes ahead withdraws them and names every one, to the killer and in the parent channel (it deletes the
// thread, and the notice with it); a kill leaves them open for the session that takes the thread next.

import { afterEach, beforeAll, afterAll, beforeEach, expect, spyOn, test } from 'bun:test'
import * as lifecycle from '../../app/session-lifecycle.js'
import * as destroyMod from '../../app/destroy.js'
import { killSessionTool } from '../../app/kill-session-tool.js'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { engines } from '../../sessions/engine-instances.js'
import { executeTool } from '../../app/bridge-dispatch.js'
import { handleCLIRequest } from '../../app/cli-handler.js'
import { killSession } from '../../app/session-lifecycle.js'
import { DECISION_NOTICES, deliverHeld } from '../../app/decision-notices.js'
import * as targets from '../../app/targets.js'
import type { ButtonClick } from '../../gateways/gateway.js'
import { _clearDestroyedForTesting, actAndReport, expireDue, askDecision, bindDecisionWithdrawals, startDecisionExpiry, decisionClick, killDecisions, withdrawThread, withdrawableDecisions } from '../../app/decisions.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { sessionTokenHash } from '../../sessions/cli-caller.js'
import { STATE_DIR, gateway } from '../../infra/config.js'
import { DECISIONS_LOG, closedLine, openDecisions, readLog } from '../../infra/decision-log.js'
import { _clearDestroyEchoesForTesting, destroyDeclinedText, destroyThread, killThenDestroy, onThreadDeleted } from '../../app/destroy.js'
import { emit, on } from '../../infra/event-bus.js'
import * as worktrees from '../../infra/worktree-manager.js'
import { _setWatchForTesting, listWatches } from '../../connectors/github/pr-watch.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'
import { _setHydraConfigForTesting, currentHydraConfig } from '../../infra/hydra-config.js'
import { operatorConfig } from './decision-fixtures.js'

const NOW = Date.parse('2026-12-13T00:30:00Z')
const at = '2026-12-13T00:00:00Z'
const ask = (id: string, thread: string, extra = {}) => ({ event: 'asked', kind: 'ask', id, session: 'kid', thread, messageId: `m-${id}`, question: `Q ${id}?`, options: ['x', 'y'], pick: 'a', at, ...extra })
const act = (id: string, thread: string) => ({ event: 'acted', id, session: 'kid', thread, messageId: `m-${id}`, did: `did ${id}`, rule: 'r', at })
const writeLog = (lines: object[]) => writeFileSync(join(STATE_DIR, DECISIONS_LOG), lines.map(l => '\n' + JSON.stringify(l)).join(''))

let tmux: FakeTmux, orig: Record<string, unknown> = {}, posts: string[] = [], deleted: string[] = [], seq = 0, offWithdrawals = () => {}
const seeded: SessionInfo[] = []
beforeAll(() => {
  orig = { send: gateway.send, edit: gateway.edit, react: gateway.react, delete: gateway.delete, deleteThread: gateway.deleteThread, fetchChannel: gateway.fetchChannel, getThreadStarterInfo: gateway.getThreadStarterInfo, isConnected: gateway.isConnected, rp: registry.persist, tp: threadRegistry.persist }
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
  operatorConfig()   // decisions are on: [decisions] enabled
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
  _setHydraConfigForTesting(undefined)
  offWithdrawals()
  _clearDestroyEchoesForTesting()
  _clearDestroyedForTesting()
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

test('only asks still waiting hold a destroy; a destroy withdraws them and standing acts, not one closed, past its expiry, or in another thread', () => {
  writeLog([ask('a000000001', 'th-1'), ask('a000000002', 'th-1'), act('a000000003', 'th-1'), ask('a000000004', 'th-1', { expiresAt: '2026-12-13T00:10:00Z' }), ask('a000000005', 'th-2'),
    { event: 'closed', id: 'a000000002', how: 'tap', choice: 'a', by: '100', evidence: { clickerId: '100', text: 'x', at }, at }])
  const kid = { sessionId: 's-1', threadId: 'th-1', tmuxName: 'kid', sessionType: 'thread_owner' } as SessionInfo
  expect(killDecisions(kid, true, STATE_DIR, NOW)).toEqual({ refusal: 'cannot destroy kid — its thread has a decision waiting on the operator: decision a000000001 "Q a000000001?". Nothing was killed or deleted. Wait for the answer, or destroy anyway with drop_decisions: true (hydra kill --destroy --drop-decisions): each of its decisions and acts is withdrawn, and you are told which, as is the thread\'s parent channel. A kill without destroy is not held, and a destroy of the ended thread after it waits the same way' })
  expect(withdrawableDecisions(readLog(STATE_DIR), 'th-1', NOW).map(d => d.id)).toEqual(['a000000001', 'a000000003'])
  expect('refusal' in killDecisions(kid, false, STATE_DIR, NOW)).toBe(false)
  expect('refusal' in killDecisions({ ...kid, threadId: 'th-3' }, true, STATE_DIR, NOW)).toBe(false)
  // A guest speaks for no thread: its kill withdraws nothing, so nothing holds it.
  expect('refusal' in killDecisions({ ...kid, sessionType: 'thread_guest' } as SessionInfo, true, STATE_DIR, NOW)).toBe(false)
})

test('the killer is told what the destroy withdrew, as the log records it: an ask posted while it ran is named too', () => {
  writeLog([ask('a000000001', 'th-1')])
  const kid = { sessionId: 's-1', threadId: 'th-1', tmuxName: 'kid', sessionType: 'thread_owner' } as SessionInfo
  const d = killDecisions(kid, false)
  if ('refusal' in d) throw new Error(d.refusal)
  expect(d.withdrew()).toBeUndefined()
  writeLog([ask('a000000001', 'th-1'), ask('a000000002', 'th-1')])
  withdrawThread('th-1', STATE_DIR, Date.now(), 'destroyed')
  expect(d.withdrew()).toBe('Withdrawn with the destroy: decision a000000001 "Q a000000001?"; decision a000000002 "Q a000000002?".')
  // Read by log position, not the clock: a withdrawal written before the destroy began is not this one's, whatever its time says.
  writeLog([ask('a000000003', 'th-1'), { event: 'closed', id: 'a000000003', how: 'withdrawn', by: 'hydra', evidence: { text: 'k', at: '2099-01-01T00:00:00Z' }, at: '2099-01-01T00:00:00Z' }])
  const later = killDecisions(kid, false)
  if ('refusal' in later) throw new Error(later.refusal)
  expect(later.withdrew()).toBeUndefined()
})

test('a session\'s destroy, and main\'s, is refused before anything is killed while the thread has a decision waiting; its plain kill is not held, and withdraws nothing', async () => {
  const pm = seed('pm', 'th-pm')
  const kid = seed('kid', 'th-kid', { parentId: pm.sessionId })
  writeLog([ask('a000000001', 'th-kid'), ask('a000000002', 'th-kid')])
  for (const caller of [pm.sessionId, 'main']) {
    const r = await executeTool('kill_session', { session_id: kid.sessionId, destroy: true }, caller)
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('its thread has 2 decisions waiting on the operator: decision a000000001 "Q a000000001?"; decision a000000002 "Q a000000002?". Nothing was killed')
    expect(registry.get(kid.sessionId)).toBeDefined()
  }
  const plain = await executeTool('kill_session', { session_id: kid.sessionId }, pm.sessionId)
  expect(plain.isError).toBeFalsy()
  expect(text(plain)).toBe(`killed session ${kid.sessionId}`)
  expect(registry.get(kid.sessionId)).toBeUndefined()
  // The cards stay open for the session that next takes the thread; an answer is held until one does.
  expect(['a000000001', 'a000000002'].map(id => closedLine(readLog(STATE_DIR), id))).toEqual([undefined, undefined])
  expect(openDecisions(readLog(STATE_DIR), NOW).map(d => d.id)).toEqual(['a000000001', 'a000000002'])
})

// Guards: main is a session, so its destroy of a live session waits on the thread's asks, by the tool and by its shell, and goes through with drop_decisions.
test("main's destroy of a live session waits on the thread's open asks, by the tool and by the CLI; with drop_decisions it destroys", async () => {
  _setHydraConfigForTesting({ ...currentHydraConfig(), allowThreadDestroy: true } as never)
  const req = (params: Record<string, unknown>, caller?: unknown) => ({ type: 'cli' as const, command: 'kill', id: `km-${++seq}`, params, ...(caller !== undefined && { caller }) })
  const open = () => openDecisions(readLog(STATE_DIR), NOW).map(d => d.id)
  try {
    const kid = seed('kid', 'th-kid')
    writeLog([ask('a000000001', 'th-kid')])
    const viaTool = await executeTool('kill_session', { thread_id: 'th-kid', destroy: true }, 'main')
    expect(viaTool.isError).toBe(true)
    expect(text(viaTool)).toContain('its thread has a decision waiting on the operator')
    const viaCli = await handleCLIRequest(req({ name: 'kid', destroy: true }, { main: true }))
    expect(viaCli.ok).toBe(false)
    expect(String((viaCli as { error: unknown }).error)).toContain('its thread has a decision waiting on the operator')
    expect(open()).toEqual(['a000000001'])
    expect(registry.has(kid.sessionId)).toBe(true)   // refused before the kill
    const dropped = await handleCLIRequest(req({ name: 'kid', destroy: true, dropDecisions: true }, { main: true }))
    expect(dropped.ok).toBe(true)
    expect(open()).toEqual([])
  } finally { operatorConfig() }
})

// Guards: a plain kill (never held) then a destroy of the ended thread by id skipped the wait, and withdrew the operator's asks naming nothing.
test('a plain kill then a destroy of the ended thread by id waits the same way, by the tool and by the CLI; with drop_decisions it destroys and names what it withdrew; the operator\'s destroy never waits', async () => {
  _setHydraConfigForTesting({ ...currentHydraConfig(), allowThreadDestroy: true } as never)
  const req = (params: Record<string, unknown>, caller?: unknown) => ({ type: 'cli' as const, command: 'kill', id: `kd-${++seq}`, params, ...(caller !== undefined && { caller }) })
  const pm = seed('pm', 'th-pm')
  const ended = async () => { const kid = seed('kid', 'th-kid', { parentId: pm.sessionId }); await killSession(kid, 'killed', { ended: 'killed' }); threadRegistry.threads.get('th-kid')!.sessionHistory.push({ sessionId: kid.sessionId, tmuxName: 'kid', spawnerThreadId: 'th-pm' } as never) }
  const open = () => openDecisions(readLog(STATE_DIR), NOW).map(d => d.id)
  try {
    await ended()
    writeLog([ask('a000000001', 'th-kid')])
    const viaTool = await executeTool('kill_session', { thread_id: 'th-kid', destroy: true }, 'main')
    expect(viaTool.isError).toBe(true)
    expect(text(viaTool)).toContain('its thread has a decision waiting on the operator: decision a000000001 "Q a000000001?"')
    const viaCli = await handleCLIRequest(req({ name: 'kid', destroy: true }, { token: `tok-${pm.sessionId}` }))
    expect(viaCli.ok).toBe(false)
    expect(String((viaCli as { error: unknown }).error)).toContain('its thread has a decision waiting on the operator')
    expect(open()).toEqual(['a000000001'])
    expect(deleted).toEqual([])
    const dropped = await executeTool('kill_session', { thread_id: 'th-kid', destroy: true, drop_decisions: true }, 'main')
    expect(dropped.isError).toBeFalsy()
    expect(text(dropped)).toBe('deleted thread th-kid. Withdrawn with the destroy: decision a000000001 "Q a000000001?".')
    expect(open()).toEqual([])
    // Main's shell (HYDRA_ROLE=main) is a session's: it waits too, and drops with --drop-decisions. Only a shell with no session identity never waits.
    await ended()
    writeLog([ask('a000000003', 'th-kid')])
    const byMain = await handleCLIRequest(req({ name: 'kid', destroy: true }, { main: true }))
    expect(byMain.ok).toBe(false)
    expect(String((byMain as { error: unknown }).error)).toContain('its thread has a decision waiting on the operator')
    expect(open()).toEqual(['a000000003'])
    const droppedByMain = await handleCLIRequest(req({ name: 'kid', destroy: true, dropDecisions: true }, { main: true }))
    expect(droppedByMain.ok).toBe(true)
    expect(open()).toEqual([])
    // The operator's shell never waits.
    await ended()
    writeLog([ask('a000000002', 'th-kid')])
    const byOperator = await handleCLIRequest(req({ name: 'kid', destroy: true }))
    expect(byOperator.ok).toBe(true)
    expect(deleted).toEqual(['th-kid', 'th-kid', 'th-kid'])
  } finally { operatorConfig() }
})

test('a session with no authority over the target hears that, not the target\'s decisions', async () => {
  const other = seed('other', 'th-other')
  const kid = seed('kid', 'th-kid')
  writeLog([ask('a000000001', 'th-kid')])
  const r = await executeTool('kill_session', { session_id: kid.sessionId }, other.sessionId)
  expect(r.isError).toBe(true)
  expect(text(r)).not.toContain('a000000001')
})

test('an act does not hold a kill, and a kill does not withdraw it: it stands, and its Override stays', async () => {
  const pm = seed('pm', 'th-pm')
  const kid = seed('kid', 'th-kid', { parentId: pm.sessionId })
  writeLog([act('a000000002', 'th-kid')])
  const r = await executeTool('kill_session', { session_id: kid.sessionId }, pm.sessionId)
  expect(r.isError).toBeFalsy()
  expect(text(r)).toBe(`killed session ${kid.sessionId}`)
  await flush()
  expect(closedLine(readLog(STATE_DIR), 'a000000002')).toBeUndefined()
  expect(posts.filter(p => p.includes('Withdrawn'))).toEqual([])
})

test('drop_decisions is for a destroy: on a plain kill it changes nothing, and the cards stay open', async () => {
  const pm = seed('pm', 'th-pm')
  const kid = seed('kid', 'th-kid', { parentId: pm.sessionId })
  writeLog([ask('a000000001', 'th-kid'), act('a000000002', 'th-kid')])
  const r = await executeTool('kill_session', { session_id: kid.sessionId, drop_decisions: true }, pm.sessionId)
  expect(r.isError).toBeFalsy()
  expect(registry.get(kid.sessionId)).toBeUndefined()
  expect(['a000000001', 'a000000002'].map(id => closedLine(readLog(STATE_DIR), id))).toEqual([undefined, undefined])
  await flush()
  expect(posts.filter(p => p.includes('Withdrawn'))).toEqual([])
})

test('a destroy deletes the thread and its notice, so the reply names what was withdrawn', async () => {
  const pm = seed('pm', 'th-pm')
  const kid = seed('kid', 'th-kid', { parentId: pm.sessionId })
  writeLog([ask('a000000001', 'th-kid')])
  const r = await executeTool('kill_session', { session_id: kid.sessionId, destroy: true, drop_decisions: true }, pm.sessionId)
  expect(deleted).toEqual(['th-kid'])
  expect(text(r)).toBe(`killed session ${kid.sessionId} and deleted its thread th-kid. Withdrawn with the destroy: decision a000000001 "Q a000000001?".`)
  // The thread's own notice went with it, so the parent channel is told.
  await flush()
  expect(posts).toContain('ch-parent: Withdrawn from thread th-kid, now deleted: decision a000000001 "Q a000000001?".')
})

test('hydra kill --destroy from a session waits on the decisions unless --drop-decisions; its plain kill never waits; from the operator\'s shell nothing waits', async () => {
  const req = (params: Record<string, unknown>, caller?: unknown) => ({ type: 'cli' as const, command: 'kill', id: `kd-${++seq}`, params, ...(caller !== undefined && { caller }) })
  const pm = seed('pm', 'th-pm')
  const kid = seed('kid', 'th-kid', { parentId: pm.sessionId })
  writeLog([ask('a000000001', 'th-kid')])
  const held = await handleCLIRequest(req({ name: 'kid', destroy: true }, { token: `tok-${pm.sessionId}` }))
  expect(held).toMatchObject({ ok: false, error: expect.stringContaining('cannot destroy kid — its thread has a decision waiting on the operator') })
  expect(registry.get(kid.sessionId)).toBeDefined()
  const dropped = await handleCLIRequest(req({ name: 'kid', destroy: true, dropDecisions: true }, { token: `tok-${pm.sessionId}` }))
  expect(dropped).toMatchObject({ ok: true, data: { killed: 'kid', withdrew: 'Withdrawn with the destroy: decision a000000001 "Q a000000001?".' } })
  // A session's plain kill is not held: it goes ahead, and withdraws nothing.
  seed('kid', 'th-kid', { parentId: pm.sessionId })
  writeLog([ask('a000000004', 'th-kid')])
  const plainKill = await handleCLIRequest(req({ name: 'kid' }, { token: `tok-${pm.sessionId}` }))
  expect(plainKill).toMatchObject({ ok: true, data: { killed: 'kid' } })
  expect((plainKill as { data: Record<string, unknown> }).data.withdrew).toBeUndefined()
  expect(closedLine(readLog(STATE_DIR), 'a000000004')).toBeUndefined()
  // The operator's own shell (no token) destroys with an ask waiting: never held, and the ask is withdrawn.
  const kid2 = seed('kid', 'th-kid', { parentId: pm.sessionId })
  writeLog([ask('a000000002', 'th-kid')])
  expect(await handleCLIRequest(req({ name: 'kid', destroy: true }))).toMatchObject({ ok: true, data: { destroyed: 'th-kid', withdrew: 'Withdrawn with the destroy: decision a000000002 "Q a000000002?".' } })
  expect(registry.get(kid2.sessionId)).toBeUndefined()
  // Without --destroy a session's kill is never held, and withdraws nothing.
  const kid3 = seed('kid', 'th-kid', { parentId: pm.sessionId })
  writeLog([ask('a000000003', 'th-kid')])
  const plain = await handleCLIRequest(req({ name: 'kid' }))
  expect(plain).toMatchObject({ ok: true })
  expect((plain as { data: Record<string, unknown> }).data.withdrew).toBeUndefined()
  expect(registry.get(kid3.sessionId)).toBeUndefined()
  expect(closedLine(readLog(STATE_DIR), 'a000000003')).toBeUndefined()
})

test('a destroy the gateway declines still killed the session but withdrew nothing, as the thread is still there: the cards stay open, by the tool and by the CLI', async () => {
  const req = (params: Record<string, unknown>, caller?: unknown) => ({ type: 'cli' as const, command: 'kill', id: `kd-${++seq}`, params, ...(caller !== undefined && { caller }) })
  ;(gateway as any).deleteThread = async () => { throw new Error('missing permission') }
  const pm = seed('pm', 'th-pm')
  const kid = seed('kid', 'th-kid', { parentId: pm.sessionId })
  writeLog([ask('a000000001', 'th-kid')])
  const viaTool = await executeTool('kill_session', { session_id: kid.sessionId, destroy: true, drop_decisions: true }, pm.sessionId)
  expect(text(viaTool)).toBe(`killed kid, but its thread was NOT deleted: Thread deletion failed: missing permission The session is dead and no longer listed; the thread is still there, and the operator can delete it with \`destroy\` in that thread.`)
  expect(closedLine(readLog(STATE_DIR), 'a000000001')).toBeUndefined()
  const kid2 = seed('kid', 'th-kid', { parentId: pm.sessionId })
  writeLog([ask('a000000002', 'th-kid')])
  const viaCli = await handleCLIRequest(req({ name: 'kid', destroy: true, dropDecisions: true }, { token: `tok-${pm.sessionId}` }))
  expect(viaCli.ok).toBe(false)
  const cliText = String((viaCli as { error: unknown }).error)
  expect(cliText).toBe('killed kid, but its thread was NOT deleted: Thread deletion failed: missing permission The session is dead and no longer listed; the thread is still there, and the operator can delete it with `destroy` in that thread.')
  expect(closedLine(readLog(STATE_DIR), 'a000000002')).toBeUndefined()
  expect(registry.get(kid2.sessionId)).toBeUndefined()
})

// A kill ends the session, not its thread's questions: a card posted as the kill runs stays open for the session that next takes the thread, as across a handoff or a crash.
test('a decision or act posted while its session is being killed stays open for the session that takes the thread', async () => {
  const kid = seed('kid', 'th-kid')
  const edits: string[] = []
  ;(gateway as any).edit = async (_c: string, id: string, _t: string, opts: { clearButtons?: boolean }) => { edits.push(`${id}:${opts?.clearButtons}`); return id }
  ;(gateway as any).send = async (c: string) => { await killSession(kid, 'killed', { ended: 'killed' }); return { id: 'card-1', channelId: c } }
  await askDecision(kid.sessionId, { question: 'Ship it?', options: ['Yes', 'No'], pick: 'a' }, STATE_DIR, NOW).catch(() => {})
  const first = readLog(STATE_DIR).find(e => e.event === 'asked')!
  expect(closedLine(readLog(STATE_DIR), first.id)).toBeUndefined()
  // The same for an act reported as the kill runs.
  const kid2 = seed('kid', 'th-kid2')
  ;(gateway as any).send = async (c: string) => { await killSession(kid2, 'killed', { ended: 'killed' }); return { id: 'card-2', channelId: c } }
  await actAndReport(kid2.sessionId, { did: 'Refunded $20' }, STATE_DIR, NOW).catch(() => {})
  const act = readLog(STATE_DIR).find(e => e.event === 'acted')!
  expect(closedLine(readLog(STATE_DIR), act.id)).toBeUndefined()
  expect(edits).toEqual([])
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

// A handoff kills the old session before the successor registers; a crash ends it with no successor. Neither is a deliberate end
// (`session:death`'s `deliberate`), so a card posted across either stays open for the session that takes the thread.
test('a card posted while a handoff is between its kill and its successor stays open for the successor', async () => {
  const kid = seed('kid', 'th-kid')
  ;(gateway as any).send = async (c: string) => { await killSession(kid, 'handed off', { keepWatches: true }); return { id: 'card-1', channelId: c } }
  await askDecision(kid.sessionId, { question: 'Ship it?', options: ['Yes', 'No'], pick: 'a' }, STATE_DIR, NOW)
  const log = readLog(STATE_DIR)
  const asked = log.find(e => e.event === 'asked')!
  expect(closedLine(log, asked.id)).toBeUndefined()
  // The successor registers: the card is open.
  seed('kid', 'th-kid')
  expect(withdrawableDecisions(readLog(STATE_DIR), 'th-kid', NOW).map(d => d.id)).toEqual([asked.id])
})

test('a card posted while its session crashes, or ends idle, stays open for the session that takes the thread', async () => {
  const kid = seed('kid', 'th-kid')
  const kid2 = seed('kid', 'th-kid2')
  const gone = (info: SessionInfo) => { registry.delete(info.sessionId); registry.deleteThread(info.threadId) }
  ;(gateway as any).send = async (c: string) => { gone(c === 'th-kid' ? kid : kid2); return { id: 'card-1', channelId: c } }
  await askDecision(kid.sessionId, { question: 'Ship it?', options: ['Yes', 'No'], pick: 'a' }, STATE_DIR, NOW)
  await actAndReport(kid2.sessionId, { did: 'Refunded $20' }, STATE_DIR, NOW)
  const log = readLog(STATE_DIR)
  expect(log.filter(e => e.event === 'asked' || e.event === 'acted').map(e => closedLine(log, e.id))).toEqual([undefined, undefined])
  expect(withdrawableDecisions(log, 'th-kid', NOW)).toHaveLength(1)
})

test('a kill of another thread while a card is posted does not withdraw it', async () => {
  const kid = seed('kid', 'th-kid')
  const other = seed('other', 'th-other')
  ;(gateway as any).send = async (c: string) => { await killSession(other, 'killed', { ended: 'killed' }); return { id: 'card-1', channelId: c } }
  await askDecision(kid.sessionId, { question: 'Ship it?', options: ['Yes', 'No'], pick: 'a' }, STATE_DIR, NOW)
  const log = readLog(STATE_DIR)
  expect(closedLine(log, log.find(e => e.event === 'asked')!.id)).toBeUndefined()
})

// Destroying a thread is deliberate: its cards go with it, so what is still open in it is withdrawn, whether or not a kill came first.
test('a thread destroyed by id after its session ended with no kill has its open ask withdrawn, and leaves the open list', async () => {
  const kid = seed('kid', 'th-kid', { parentId: undefined })
  writeLog([ask('a000000001', 'th-kid'), ask('a000000002', 'th-other')])
  registry.delete(kid.sessionId); registry.deleteThread('th-kid')   // the session ended: a crash, not a kill
  expect(closedLine(readLog(STATE_DIR), 'a000000001')).toBeUndefined()
  emit('thread:destroyed', { threadId: 'th-kid', parentChannelId: 'ch-parent' })
  await flush()
  expect(closedLine(readLog(STATE_DIR), 'a000000001')).toMatchObject({ how: 'withdrawn', by: 'hydra', evidence: { text: 'its thread was destroyed' } })
  expect(openDecisions(readLog(STATE_DIR), NOW).map(d => d.id)).toEqual(['a000000002'])
  expect(posts).toContain('ch-parent: Withdrawn from thread th-kid, now deleted: decision a000000001 "Q a000000001?".')
  // The deleted thread is not posted in, and its card is not edited.
  expect(posts.filter(p => p.startsWith('th-kid:'))).toEqual([])
})


// A decision with an expiry is closed with its destroyed thread, so the expiry sweep has nothing of it to tell: no notice is held for a gone thread.
test('a destroyed thread\'s expiring decision is withdrawn with it, and the expiry sweep holds nothing for it', async () => {
  const later = new Date(Date.now() + 3 * 3_600_000).toISOString()
  writeLog([ask('a000000001', 'th-gone', { expiresAt: later }), ask('a000000002', 'th-live', { expiresAt: later })])
  emit('thread:destroyed', { threadId: 'th-gone', parentChannelId: 'ch-parent' })
  await flush()
  expireDue(STATE_DIR, Date.now() + 4 * 3_600_000)
  await flush()
  const held = existsSync(join(STATE_DIR, DECISION_NOTICES)) ? readFileSync(join(STATE_DIR, DECISION_NOTICES), 'utf8') : ''
  expect(closedLine(readLog(STATE_DIR), 'a000000001')).toMatchObject({ how: 'withdrawn', evidence: { text: 'its thread was destroyed' } })
  expect(closedLine(readLog(STATE_DIR), 'a000000002')?.how).toBe('expired')
  expect(held).toContain('th-live')    // the control: a live thread's expiry is held when no session can take it
  expect(held).not.toContain('th-gone')
})

// A thread deleted in the chat app after its session ended is destroyed as `destroy` does it: the router lets go of what hangs on it.
test('a thread deleted in the chat app with no session left in it has its open ask withdrawn; one with a live session is killed, not double-handled', async () => {
  const kid = seed('kid', 'th-kid', { parentId: undefined })
  writeLog([ask('a000000001', 'th-kid'), ask('a000000002', 'th-other')])
  registry.delete(kid.sessionId); registry.deleteThread('th-kid')
  onThreadDeleted('th-kid')
  await flush()
  expect(closedLine(readLog(STATE_DIR), 'a000000001')).toMatchObject({ how: 'withdrawn', by: 'hydra', evidence: { text: 'its thread was destroyed' } })
  expect(closedLine(readLog(STATE_DIR), 'a000000002')).toBeUndefined()
  expect(posts.filter(p => p.startsWith('th-kid:'))).toEqual([])
  const events: string[] = []
  const off = on('thread:destroyed', ({ threadId }) => { events.push(threadId) }, 'test')
  const live = seed('live', 'th-live', { parentId: undefined })
  writeLog([ask('a000000003', 'th-live')])
  const edits: string[] = []
  ;(gateway as any).edit = async (_c: string, id: string) => { edits.push(id); return id }
  onThreadDeleted('th-live')
  await flush()
  off()
  // One cleanup path, live or dead: the thread is destroyed once, what was open in it is withdrawn with nothing edited or posted in it, and the session is ended.
  expect(events).toEqual(['th-live'])
  expect(closedLine(readLog(STATE_DIR), 'a000000003')).toMatchObject({ how: 'withdrawn', by: 'hydra', evidence: { text: 'its thread was destroyed' } })
  expect(edits).toEqual([])
  expect(posts.filter(p => p.startsWith('th-live:'))).toEqual([])
  expect(posts).toContain('ch-parent: Withdrawn from thread th-live, now deleted: decision a000000003 "Q a000000003?".')   // the parent channel is told
  expect(registry.get(live.sessionId)).toBeUndefined()
})

// A session that crashed or went idle keeps its record mapped to the thread: it is dead, so a deleted thread is destroyed, not killed over,
// and what the kill would have cleaned is cleaned, with nothing said in the deleted thread.
test('a thread deleted in the chat app after its session crashed: asks withdrawn, PR watch and worktree and registries cleaned, nothing edited or posted to the thread', async () => {
  const kid = seed('kid', 'th-kid', { parentId: undefined, deadAt: Date.now(), worktree: { repo: '/r/repo', path: '/r/repo-kid', branch: 'sf/kid' } as any })
  tmux.dead('kid')   // the crash: the record stays mapped to the thread
  writeLog([ask('a000000001', 'th-kid')])
  _setWatchForTesting({ prUrl: 'https://github.com/o/r/pull/7', owner: 'o', repo: 'r', prNumber: 7, to: 'th-kid', revive: true, threadId: 'th-kid', lastCheckedAt: '2026-11-08T00:00:00Z',
    lastReviewCommentId: 0, lastIssueCommentId: 0, lastReviewId: 0, lastHeadSha: 'h1', lastCheckStatus: 'success', createdAt: 1 })
  const edits: string[] = []
  ;(gateway as any).edit = async (_c: string, id: string) => { edits.push(id); return id }
  const removed: string[][] = []
  const wt = spyOn(worktrees, 'destroyWorktree').mockImplementation(async (...a: any[]) => { removed.push(a.slice(0, 3)); return null })
  const events: string[] = []
  const off = on('thread:destroyed', ({ threadId }) => { events.push(threadId) }, 'test')
  onThreadDeleted('th-kid')
  await new Promise(r => setTimeout(r, 30))
  off(); wt.mockRestore()
  expect(events).toEqual(['th-kid'])
  expect(closedLine(readLog(STATE_DIR), 'a000000001')).toMatchObject({ how: 'withdrawn', by: 'hydra', evidence: { text: 'its thread was destroyed' } })
  expect(edits).toEqual([])
  expect(posts.filter(p => p.startsWith('th-kid:'))).toEqual([])
  expect(posts).toContain('ch-parent: Withdrawn from thread th-kid, now deleted: decision a000000001 "Q a000000001?".')
  expect(listWatches().filter(w => w.threadId === 'th-kid')).toEqual([])
  expect(removed).toEqual([['/r/repo', '/r/repo-kid', 'sf/kid']])
  expect(registry.get(kid.sessionId)).toBeUndefined()
  expect(registry.getByThread('th-kid')).toBeUndefined()
  expect(threadRegistry.get('th-kid')).toBeUndefined()
})

test('a dead session\'s worktree that holds work at risk is kept, for a reason the log states, and still nothing is posted to the deleted thread', async () => {
  seed('kid', 'th-kid', { parentId: undefined, deadAt: Date.now(), worktree: { repo: '/r/repo', path: '/r/repo-kid', branch: 'sf/kid' } as any })
  tmux.dead('kid')
  const wt = spyOn(worktrees, 'destroyWorktree').mockImplementation(async () => 'it has uncommitted changes')
  const err: string[] = []
  const w = process.stderr.write
  process.stderr.write = ((t: string) => { err.push(String(t)); return true }) as typeof process.stderr.write
  onThreadDeleted('th-kid')
  await new Promise(r => setTimeout(r, 30))
  process.stderr.write = w; wt.mockRestore()
  expect(err.join('')).toContain('kept: it has uncommitted changes')
  expect(posts.filter(p => p.startsWith('th-kid:'))).toEqual([])
})

// The chat app echoes a thread delete back. `destroyThread` owns a thread it deletes: the echo must not clean up a second time, whether it
// arrives before the destroy has dropped its registry entries (the dead record is still mapped) or after.
for (const when of ['before the destroy cleans up', 'after the destroy is done'] as const) {
  test(`the echo of a destroy's own thread delete, ${when}, is ignored: the thread is destroyed once and the dead record is not killed again`, async () => {
    seed('kid', 'th-kid', { parentId: undefined, deadAt: Date.now(), worktree: { repo: '/r/repo', path: '/r/repo-kid', branch: 'sf/kid' } as any })
    tmux.dead('kid')
    writeLog([ask('a000000001', 'th-kid')])
    const removed: string[][] = []
    const wt = spyOn(worktrees, 'destroyWorktree').mockImplementation(async (...a: any[]) => { removed.push(a.slice(0, 3)); return null })
    const events: Array<string | undefined> = []
    const off = on('thread:destroyed', ({ parentChannelId }) => { events.push(parentChannelId) }, 'test')
    try {
      ;(gateway as any).deleteThread = async (id: string) => { deleted.push(id); if (when === 'before the destroy cleans up') onThreadDeleted(id) }
      expect((await destroyThread('th-kid', 'test')).ok).toBe(true)
      if (when === 'after the destroy is done') onThreadDeleted('th-kid')
      await new Promise(r => setTimeout(r, 30))
    } finally { off(); wt.mockRestore() }
    expect(events).toHaveLength(1)
    expect(events[0]).toBe('ch-parent')
    expect(removed).toEqual([])
  })
}

// The kill's own note of a deliberate end goes with the destroyed thread, so a destroy that finishes while a card is still being posted into
// the thread must still reach that card: it lands open in a gone thread, on `decisions` for good, holding its case and topic.
test('a card posted while its thread is destroyed is withdrawn when it lands, with nothing edited or posted in the gone thread; the marker is dropped after a day', async () => {
  const kid = seed('kid', 'th-kid')
  const edits: string[] = []
  ;(gateway as any).edit = async (_c: string, id: string) => { edits.push(id); return id }
  ;(gateway as any).send = async (c: string, t: string) => { posts.push(`${c}: ${t}`); return c === 'th-kid' && t.includes('Ship it') ? (await killThenDestroy(kid, 'killed', 'test'), { id: 'card-1', channelId: c }) : { id: 'n', channelId: c } }
  await askDecision(kid.sessionId, { question: 'Ship it?', options: ['Yes', 'No'], pick: 'a', case: 'c1' }, STATE_DIR, NOW).catch(() => {})
  const log = readLog(STATE_DIR), first = log.find(e => e.event === 'asked')!
  expect(closedLine(log, first.id)).toMatchObject({ how: 'withdrawn', evidence: { text: 'its thread was destroyed' } })
  expect(openDecisions(log, NOW)).toEqual([])
  expect(edits).toEqual([])
  expect(posts.filter(p => p.startsWith('th-kid: ') && p.includes('Withdrawn'))).toEqual([])
  // The parent channel is told of the late card too, by the parent the destroy carried on the marker.
  expect(posts.filter(p => p.startsWith('ch-parent: Withdrawn from thread th-kid, now deleted') && p.includes('Ship it?'))).toHaveLength(1)
  // A thread id is never reused, but the marker is not kept for ever: the sweep drops it after a day, and then a card in a thread of that id is left open.
  const later = spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 86_400_000)
  ;(gateway as any).isConnected = () => true
  try { startDecisionExpiry(STATE_DIR)() } finally { later.mockRestore() }
  const again = seed('kid', 'th-kid')
  ;(gateway as any).send = async (c: string) => ({ id: 'card-2', channelId: c })
  await askDecision(again.sessionId, { question: 'Again?', options: ['Yes', 'No'], pick: 'a', case: 'c2' }, STATE_DIR, NOW)
  expect(openDecisions(readLog(STATE_DIR), NOW).map(d => d.question)).toEqual(['Again?'])
})

test('a thread delete that reaches the chat app but fails here is still cleaned up, and two destroys of one thread end it once', async () => {
  seed('kid', 'th-kid', { deadAt: Date.now() } as any)
  tmux.dead('kid')
  writeLog([ask('a000000001', 'th-kid')])
  const events: string[] = []
  const off = on('thread:destroyed', ({ threadId }) => { events.push(threadId) }, 'test')
  try {
    // The echo arrives, then the call rejects: the echo was left to the destroy, so the destroy cleans up.
    const gone: string[] = []
    ;(gateway as any).delete = async (c: string, m: string) => { gone.push(`${c}:${m}`) }
    ;(gateway as any).deleteThread = async (id: string) => { onThreadDeleted(id); throw new Error('timeout') }
    expect((await destroyThread('th-kid', 'test')).ok).toBe(true)   // the thread is gone, so the destroy is done, not failed
    expect(events).toEqual(['th-kid'])
    expect(gone).toHaveLength(1)   // and it is done as a destroy is: the anchor message in the parent channel goes too
    expect(gone[0]).toStartWith('ch-parent:')
    expect(closedLine(readLog(STATE_DIR), 'a000000001')?.how).toBe('withdrawn')
    // Two at once: the second does nothing while the first runs.
    seed('kid2', 'th-kid2', { deadAt: Date.now() } as any)
    tmux.dead('kid2')
    ;(gateway as any).deleteThread = async (id: string) => { await new Promise(r => setTimeout(r, 10)); deleted.push(id) }
    const [a, b] = await Promise.all([destroyThread('th-kid2', 'test'), destroyThread('th-kid2', 'test')])
    expect([a.ok, b.ok].sort()).toEqual([false, true])
    expect(b.ok ? a : b).toMatchObject({ kind: 'in-progress' })
    expect(destroyDeclinedText('kid2', { killed: true, out: (b.ok ? a : b) })).toBe('killed kid2; its thread is already being destroyed by another request.')
    onThreadDeleted('th-kid2')
    expect(events).toEqual(['th-kid', 'th-kid2'])
  } finally { off() }
})

test('an echo of a destroy that never arrives is forgotten after an hour', async () => {
  for (const [name, t] of [['ka', 'th-ka'], ['kb', 'th-kb']] as const) { seed(name, t, { deadAt: Date.now() } as any); tmux.dead(name) }
  const events: string[] = []
  const off = on('thread:destroyed', ({ threadId }) => { events.push(threadId) }, 'test')
  try {
    expect((await destroyThread('th-ka', 'test')).ok).toBe(true)
    const later = spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 3_600_000)
    try { expect((await destroyThread('th-kb', 'test')).ok).toBe(true) } finally { later.mockRestore() }
    events.length = 0
    onThreadDeleted('th-kb')   // an echo that comes in time is left to the destroy
    expect(events).toEqual([])
    threadRegistry.threads.set('th-ka', { threadId: 'th-ka', sessionHistory: [] } as any)   // keep a tracked entry so the late echo proves destroyEchoes expired
    onThreadDeleted('th-ka')   // one that comes after the hour is cleaned up as any deleted thread is
    expect(events).toEqual(['th-ka'])
  } finally { off() }
})

// Guards: unknown thread deletes emitting thread:destroyed or rewriting threads.json, or duplicate delete/echo double-emitting while killSession is in flight.
test('onThreadDeleted ignores unknown threads and deduplicates concurrent echoes for a known thread', async () => {
  const events: string[] = []
  const off = on('thread:destroyed', ({ threadId }) => { events.push(threadId) }, 'test')
  const persist = spyOn(threadRegistry, 'persist')
  try {
    onThreadDeleted('C0NOPE:999.1')
    expect(events).toEqual([])
    expect(persist).not.toHaveBeenCalled()
    threadRegistry.delete('C0NOPE:999.2')
    expect(persist).not.toHaveBeenCalled()
    seed('spec', 'C0SPEC:1.1', { parentId: undefined })
    onThreadDeleted('C0SPEC:1.1')
    onThreadDeleted('C0SPEC:1.1')
    await flush()
    expect(events).toEqual(['C0SPEC:1.1'])
  } finally { off(); persist.mockRestore() }
})

// Main kills a session to revive it: the cards its thread had stay open, the operator's answer is held while no session is there, and the revived session is told.
test('after a plain kill the cards stay open, a tap on one is held, and the next delivery to the thread tells its session', async () => {
  const kid = seed('kid', 'th-kid')
  writeLog([ask('a000000001', 'th-kid')])
  await killSession(kid, 'killed to revive', { ended: 'killed' })
  expect(openDecisions(readLog(STATE_DIR), NOW).map(d => d.id)).toEqual(['a000000001'])
  const click = { userId: '100', customId: 'decision:a000000001:a', messageContent: 'card', edited: async () => false, respond: async () => {}, clearButtons: async () => {} } as unknown as ButtonClick
  await decisionClick(click, STATE_DIR, NOW)
  expect(closedLine(readLog(STATE_DIR), 'a000000001')).toMatchObject({ how: 'tap', choice: 'a' })
  expect(Object.keys(JSON.parse(readFileSync(join(STATE_DIR, DECISION_NOTICES), 'utf8')))).toEqual(['th-kid'])   // held: no session is in the thread
  const told: string[] = []
  const spy = spyOn(targets, 'toThread').mockImplementation(async (_t: string, text: string) => { told.push(text); return { ok: true } as any })
  try { await deliverHeld('th-kid', STATE_DIR) } finally { spy.mockRestore() }
  expect(told).toEqual([expect.stringContaining('The operator chose (a) on decision a000000001')])
})

// What a session's `hydra kill` no longer does as the operator: a kill answers for who sent it, as the kill_session tool's does.
test('a session\'s hydra kill is refused for a sibling, itself, a specialist and no token, and names its caller when it goes ahead', async () => {
  const req = (params: Record<string, unknown>, caller?: unknown) => ({ type: 'cli' as const, command: 'kill', id: `kd-${++seq}`, params, ...(caller !== undefined && { caller }) })
  const pm = seed('pm', 'th-pm')
  const sibling = seed('sibling', 'th-sibling', { parentId: pm.sessionId })
  const kid = seed('kid', 'th-kid', { parentId: pm.sessionId })
  const specialist = seed('spec', 'th-spec', { parentId: null })
  const as = (s: SessionInfo) => ({ token: `tok-${s.sessionId}` })
  for (const [who, target] of [[sibling, kid], [kid, kid], [pm, specialist]] as const) {
    expect(await handleCLIRequest(req({ name: target.tmuxName }, as(who)))).toMatchObject({ ok: false, error: expect.stringContaining(`cannot kill ${target.tmuxName} — you can only kill sessions you spawned`) })
    expect(registry.get(target.sessionId)).toBeDefined()
  }
  expect(await handleCLIRequest(req({ name: 'kid' }, { inSession: true }))).toMatchObject({ ok: false })
  const reasons: unknown[] = []
  const spy = spyOn(lifecycle, 'killSession').mockImplementation((async (_i: unknown, reason: unknown) => { reasons.push(reason); return { withdrawnItems: [] } }) as any)
  try {
    await handleCLIRequest(req({ name: 'kid' }, as(pm)))
    await handleCLIRequest(req({ name: 'kid' }))
  } finally { spy.mockRestore() }
  expect(reasons).toEqual(['session ended by pm', 'killed via CLI'])
})

// The ended-thread destroy logs who did it: a session by its name (never `main`, as before), the operator's shell as the CLI, main as main.
test('an ended thread\'s destroy names its caller: the tool\'s main, a session (even one gone from the registry) and the CLI\'s session and shell', async () => {
  const req = (params: Record<string, unknown>, caller?: unknown) => ({ type: 'cli' as const, command: 'kill', id: `kd-${++seq}`, params, ...(caller !== undefined && { caller }) })
  const pm = seed('pm', 'th-pm')
  const bys: string[] = []
  const guard = spyOn(destroyMod, 'endedDestroyRefusal').mockImplementation((() => undefined) as any)
  const spy = spyOn(destroyMod, 'destroyThreadById').mockImplementation((async (_t: string, by: string) => { bys.push(by); return { ok: true, withdrawnItems: [] } }) as any)
  try {
    await killSessionTool('main', { thread_id: '9001', destroy: true } as any)
    await killSessionTool('ghost-session', { thread_id: '9002', destroy: true } as any)
    await killSessionTool(pm.sessionId, { thread_id: '9003', destroy: true } as any)
    await handleCLIRequest(req({ name: '9004', destroy: true }, { token: `tok-${pm.sessionId}` }))
    await handleCLIRequest(req({ name: '9005', destroy: true }))
  } finally { spy.mockRestore(); guard.mockRestore() }
  expect(bys).toEqual(['main', 'agent', 'pm', 'pm', 'CLI'])
})
