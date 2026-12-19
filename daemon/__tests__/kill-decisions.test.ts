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
import { actAndReport, askDecision, bindDecisionWithdrawals, killDecisions, withdrawThread, withdrawableDecisions } from '../../app/decisions.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { sessionTokenHash } from '../../sessions/cli-caller.js'
import { STATE_DIR, gateway } from '../../infra/config.js'
import { DECISIONS_LOG, closedLine, openDecisions, readLog } from '../../infra/decision-log.js'
import { _clearDestroyEchoesForTesting, destroyThread, onThreadDeleted } from '../../app/destroy.js'
import { emit, on } from '../../infra/event-bus.js'
import * as worktrees from '../../infra/worktree-manager.js'
import { _setWatchForTesting, listWatches } from '../../connectors/github/pr-watch.js'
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
  _clearDestroyEchoesForTesting()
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

test('a session\'s destroy, and main\'s, is refused before anything is killed while the thread has a decision waiting; its plain kill is not held, and withdraws', async () => {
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
  expect(text(plain)).toContain('Withdrawn with the kill: decision a000000001 "Q a000000001?"; decision a000000002 "Q a000000002?"')
  expect(registry.get(kid.sessionId)).toBeUndefined()
  expect(['a000000001', 'a000000002'].map(id => closedLine(readLog(STATE_DIR), id)?.how)).toEqual(['withdrawn', 'withdrawn'])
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

test('hydra kill --destroy from a session waits on the decisions unless --drop-decisions; from the operator\'s shell it never waits', async () => {
  const req = (params: Record<string, unknown>, caller?: unknown) => ({ type: 'cli' as const, command: 'kill', id: `kd-${++seq}`, params, ...(caller !== undefined && { caller }) })
  const pm = seed('pm', 'th-pm')
  const kid = seed('kid', 'th-kid', { parentId: pm.sessionId })
  writeLog([ask('a000000001', 'th-kid')])
  const held = await handleCLIRequest(req({ name: 'kid', destroy: true }, { token: `tok-${pm.sessionId}` }))
  expect(held).toMatchObject({ ok: false, error: expect.stringContaining('cannot kill kid — its thread has a decision waiting on the operator') })
  expect(registry.get(kid.sessionId)).toBeDefined()
  const dropped = await handleCLIRequest(req({ name: 'kid', destroy: true, dropDecisions: true }, { token: `tok-${pm.sessionId}` }))
  expect(dropped).toMatchObject({ ok: true, data: { killed: 'kid', withdrew: 'Withdrawn with the kill: decision a000000001 "Q a000000001?".' } })
  // The operator's own shell (no token) destroys with an ask waiting: never held, and the ask is withdrawn.
  const kid2 = seed('kid', 'th-kid', { parentId: pm.sessionId })
  writeLog([ask('a000000002', 'th-kid')])
  expect(await handleCLIRequest(req({ name: 'kid', destroy: true }))).toMatchObject({ ok: true, data: { destroyed: 'th-kid', withdrew: 'Withdrawn with the kill: decision a000000002 "Q a000000002?".' } })
  expect(registry.get(kid2.sessionId)).toBeUndefined()
  // Without --destroy a session's kill is never held: it withdraws.
  const kid3 = seed('kid', 'th-kid', { parentId: pm.sessionId })
  writeLog([ask('a000000003', 'th-kid')])
  expect(await handleCLIRequest(req({ name: 'kid' }))).toMatchObject({ ok: true, data: { withdrew: 'Withdrawn with the kill: decision a000000003 "Q a000000003?".' } })
  expect(registry.get(kid3.sessionId)).toBeUndefined()
})

test('a destroy the gateway declines still killed the session and withdrew its decisions: the reply says so, by the tool and by the CLI', async () => {
  const req = (params: Record<string, unknown>, caller?: unknown) => ({ type: 'cli' as const, command: 'kill', id: `kd-${++seq}`, params, ...(caller !== undefined && { caller }) })
  ;(gateway as any).deleteThread = async () => { throw new Error('missing permission') }
  const pm = seed('pm', 'th-pm')
  const kid = seed('kid', 'th-kid', { parentId: pm.sessionId })
  writeLog([ask('a000000001', 'th-kid')])
  const viaTool = await executeTool('kill_session', { session_id: kid.sessionId, destroy: true, drop_decisions: true }, pm.sessionId)
  expect(text(viaTool)).toBe(`killed kid, but its thread was NOT deleted: Thread deletion failed: missing permission The session is dead and no longer listed; the thread is still there, and the operator can delete it with \`destroy\` in that thread. Withdrawn with the kill: decision a000000001 "Q a000000001?".`)
  const kid2 = seed('kid', 'th-kid', { parentId: pm.sessionId })
  writeLog([ask('a000000002', 'th-kid')])
  const viaCli = await handleCLIRequest(req({ name: 'kid', destroy: true, dropDecisions: true }, { token: `tok-${pm.sessionId}` }))
  expect(viaCli.ok).toBe(false)
  const cliText = String((viaCli as { error: unknown }).error)
  expect(cliText).toBe('killed kid, but its thread was NOT deleted: Thread deletion failed: missing permission The session is dead and no longer listed; the thread is still there, and the operator can delete it with `destroy` in that thread. Withdrawn with the kill: decision a000000002 "Q a000000002?".')
  expect(registry.get(kid2.sessionId)).toBeUndefined()
})

// The race: a kill that lands while a card is being posted runs before the card is in the log, so it withdraws nothing.
test('a decision or act posted while its session is being killed is withdrawn at once, buttons off, not left open in a dead thread', async () => {
  const kid = seed('kid', 'th-kid')
  const edits: string[] = []
  ;(gateway as any).edit = async (_c: string, id: string, _t: string, opts: { clearButtons?: boolean }) => { edits.push(`${id}:${opts?.clearButtons}`); return id }
  const killDuringPost = async (c: string) => { await killSession(kid, 'killed', { ended: 'killed' }); return { id: 'card-1', channelId: c } }
  ;(gateway as any).send = async (c: string, t: string) => t.includes('Withdrawn') ? { id: 'n', channelId: c } : killDuringPost(c)
  await askDecision(kid.sessionId, { question: 'Ship it?', options: ['Yes', 'No'], pick: 'a' }, STATE_DIR, NOW).catch(() => {})
  const first = readLog(STATE_DIR).find(e => e.event === 'asked')!
  expect(closedLine(readLog(STATE_DIR), first.id)?.how).toBe('withdrawn')
  expect(edits).toContain('card-1:true')
  // The same for an act reported as the kill runs.
  const kid2 = seed('kid', 'th-kid2')
  ;(gateway as any).send = async (c: string, t: string) => t.includes('Withdrawn') ? { id: 'n', channelId: c } : (async () => { await killSession(kid2, 'killed', { ended: 'killed' }); return { id: 'card-2', channelId: c } })()
  await actAndReport(kid2.sessionId, { did: 'Refunded $20' }, STATE_DIR, NOW).catch(() => {})
  const act = readLog(STATE_DIR).find(e => e.event === 'acted')!
  expect(closedLine(readLog(STATE_DIR), act.id)?.how).toBe('withdrawn')
  expect(edits).toContain('card-2:true')
})

test('hydra kill --destroy from a session answers to its authority before the thread\'s decisions; an unverified caller is refused', async () => {
  const req = (params: Record<string, unknown>, caller?: unknown) => ({ type: 'cli' as const, command: 'kill', id: `kd-${++seq}`, params, ...(caller !== undefined && { caller }) })
  const other = seed('other', 'th-other')
  const kid = seed('kid', 'th-kid')
  writeLog([ask('a000000001', 'th-kid')])
  const refused = await handleCLIRequest(req({ name: 'kid', destroy: true }, { token: `tok-${other.sessionId}` }))
  expect(refused.ok).toBe(false)
  expect(JSON.stringify(refused)).not.toContain('a000000001')
  expect(registry.get(kid.sessionId)).toBeDefined()
  // A session's environment with no token cannot show which session it is: refused, never read as the operator, and shown no questions.
  const unverified = await handleCLIRequest(req({ name: 'kid', destroy: true }, { inSession: true }))
  expect(unverified).toMatchObject({ ok: false, error: expect.stringContaining('cannot destroy kid — it runs in a hydra session') })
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
  onThreadDeleted('th-live')
  await flush()
  off()
  expect(events).toEqual([])   // the kill path ends it; no destroyed event is raised for a thread that had a session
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
