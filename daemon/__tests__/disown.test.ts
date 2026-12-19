// Disown (app/disown.ts): a session stops answering to the session that spawned it and answers to the operator alone.
//
// What must hold:
//  - who may: the spawner, main and the operator. Never the session itself, a sibling, a stranger, a protocol participant, a caller that
//    cannot show which session it is, nor a session that already has no spawner. By tool and by CLI, the same decision.
//  - what the spawner loses at once: kill, peek, destroy, the death notice, the report the child owed, and the thread's lineage (spawn
//    into it, destroy it after it ends). main and the operator keep every reach. Nothing is killed.
//  - it lasts: the successor of a disowned session (handoff, a revive after a kill, a revive of a crashed record, a respawn) stays disowned,
//    and so does the entry a revive reopens, which still named the old spawner. Each is run through the route hydra takes, not a stand-in.
//  - the record written is one the build before this reads as it does now: `parentId: null` (a specialist's record already has it) and a
//    history entry without `spawnerThreadId` (which that build reads as "no lineage", the refusal it gave before it was kept).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { gateway } from '../../infra/config.js'
import { doSpawnSession } from '../../app/session-lifecycle.js'
import { handOff, handoffIO } from '../../app/lifecycle/handoff.js'
import { killSession } from '../../app/lifecycle/kill.js'
import { reviveThread, _setRecoveryDeps, _resetRecoveryDeps } from '../../app/recovery.js'
import { registry, threadRegistry, authorityId, isParentOf, parentSessionOf, type SessionInfo } from '../../sessions/registry.js'
import { ownsLineage, spawnIntoRefusal } from '../../sessions/lineage.js'
import { transport } from '../../sessions/bridge-transport.js'
import { engines } from '../../sessions/engine-instances.js'
import { executeTool } from '../../app/bridge-dispatch.js'
import { handleCLIRequest } from '../../app/cli-handler.js'
import { callerRefusal, endedDestroyRefusal } from '../../app/destroy.js'
import { decideDisown } from '../../app/disown.js'
import { homeScope } from '../../app/home-scope.js'
import { noteReportOwed, reportSent } from '../../app/reply-guard.js'
import { sessionTokenHash } from '../../sessions/cli-caller.js'
import { registerProtocol, _resetForTesting as resetProtocols } from '../../sessions/protocol-registry.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'
import { fakeAdapter } from './test-harness.js'

const PARENT = '1563248896690626651'
const PM_T = '1573000000000000201', SIB_T = '1573000000000000202', STR_T = '1573000000000000203'
const KID_T = '1573000000000000299'

// The real claude adapter for what recovery plans from (recoveryPlan), with nothing launched.
const fakeClaude = () => Object.assign(Object.create(engines.claude), {
  launch: async () => ({ provider: 'claude', model: 'claude-x', identity: { claudeSessionId: 'c1' } }),
  stop: async () => ({ status: 'stopped' }), liveness: () => 'dead', surface: () => null,
})
const orig: Record<string, any> = {}
let fake: FakeTmux
let sent: Array<{ chat: string; text: string }> = []
let dir = ''

beforeAll(() => {
  orig.stderr = process.stderr.write
  process.stderr.write = (() => true) as any
  fake = withFakeTmux()
  for (const k of ['send', 'fetchChannel', 'getThreadUrl', 'createThread', 'deleteThread', 'delete', 'react'] as const) orig[k] = (gateway as any)[k]
  orig.claude = engines.claude; orig.has = transport.has; orig.sendOrQueue = transport.sendOrQueue
  orig.persist = registry.persist; orig.tpersist = threadRegistry.persist; orig.cwd = process.env.SPAWN_CWD
  engines.claude = fakeClaude() as any
  ;(gateway as any).send = async (c: string, text: string) => { sent.push({ chat: c, text }); return { id: 'm1', channelId: c } }
  ;(gateway as any).createThread = async () => ({ id: KID_T })
  ;(gateway as any).deleteThread = async () => {}
  ;(gateway as any).delete = async () => {}
  ;(gateway as any).react = async () => {}
  ;(gateway as any).fetchChannel = async (id: string) => id === PARENT ? { isThread: false, isDM: false, parentId: null, id } : { isThread: true, isDM: false, parentId: PARENT, id }
  ;(gateway as any).getThreadUrl = async () => 'https://x/thread'
  ;(transport as any).has = () => false
  ;(transport as any).sendOrQueue = () => {}
  ;(registry as any).persist = () => {}
  ;(threadRegistry as any).persist = () => {}
  process.env.SPAWN_CWD = process.cwd()
  dir = mkdtempSync(join(tmpdir(), 'disown-'))
})
afterAll(() => {
  engines.claude = orig.claude
  for (const k of ['send', 'fetchChannel', 'getThreadUrl', 'createThread', 'deleteThread', 'delete', 'react'] as const) (gateway as any)[k] = orig[k]
  ;(transport as any).has = orig.has; (transport as any).sendOrQueue = orig.sendOrQueue
  ;(registry as any).persist = orig.persist; (threadRegistry as any).persist = orig.tpersist
  if (orig.cwd === undefined) delete process.env.SPAWN_CWD; else process.env.SPAWN_CWD = orig.cwd
  fake.restore()
  process.stderr.write = orig.stderr
  rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => { sent = [] })
afterEach(() => {
  for (const s of [...registry.values()]) { registry.delete(s.sessionId); registry.deleteThread(s.threadId) }
  for (const t of [PM_T, SIB_T, STR_T, KID_T]) threadRegistry.threads.delete(t)
  resetProtocols(); _resetRecoveryDeps()
})

let seq = 0
function live(name: string, threadId: string, over: Partial<SessionInfo> = {}): SessionInfo {
  const info = {
    sessionId: `sid-${name}-${++seq}`, tmuxName: name, topic: 't', threadId, createdAt: Date.now(), lastActive: Date.now(), listening: false,
    engine: 'claude', sessionType: 'thread_owner', adapter: fakeAdapter({ liveness: () => 'alive' }), ...over,
  } as SessionInfo
  info.sessionTokenHash = sessionTokenHash(`tok-${info.sessionId}`)
  registry.set(info.sessionId, info)
  registry.setThread(threadId, info.sessionId)
  fake.alive(name)
  return info
}

/** The child as spawn_session makes it: through doSpawnSession, owing `pm` a report, in a thread hydra made for it. */
async function spawnedBy(pm: SessionInfo): Promise<SessionInfo> {
  const r = await doSpawnSession('the work', PARENT, undefined, { parentId: pm.sessionId, owesReport: true, askedBy: pm.sessionId, name: 'kid' })
  fake.alive(r.name)
  const kid = registry.get(r.sessionId)!
  kid.sessionTokenHash = sessionTokenHash(`tok-${kid.sessionId}`)   // the token its CLI presents
  ;(kid as any).adapter = fakeAdapter({ liveness: () => 'alive', stop: async () => undefined, usage: () => undefined } as any)      // running, as a token's session must be
  return kid
}
const lastEntry = (t: string) => threadRegistry.get(t)!.sessionHistory.at(-1)!
const text = (r: { content: Array<{ text: string }> }) => r.content[0].text
const as = (s: SessionInfo) => ({ token: `tok-${s.sessionId}` })
const cli = (name: string, caller?: unknown) => handleCLIRequest({ type: 'cli', command: 'disown', id: 'c1', params: { name }, ...(caller ? { caller } : {}) } as any)

describe('who may disown', () => {
  test('the spawner may, by tool; the child is told nothing and nothing is killed', async () => {
    const pm = live('pm', PM_T)
    const kid = await spawnedBy(pm)
    expect(kid.parentId).toBe(pm.sessionId)
    expect(kid.reportOwedSince).toBeDefined()
    const r = await executeTool('disown_session', { name: 'kid' }, pm.sessionId)
    expect(r.isError).toBeFalsy()
    expect(text(r)).toContain('disowned kid from pm')
    expect(registry.get(kid.sessionId)).toBe(kid)
    expect(kid.parentId).toBeNull()
    expect(kid.deadAt).toBeUndefined()
  })
  test('main may, by tool: it acts for the operator', async () => {
    const pm = live('pm', PM_T)
    const kid = await spawnedBy(pm)
    expect((await executeTool('disown_session', { name: 'kid' }, 'main')).isError).toBeFalsy()
    expect(kid.parentId).toBeNull()
  })
  test('the operator\'s shell may, by CLI; the answer names the old spawner', async () => {
    const pm = live('pm', PM_T)
    const kid = await spawnedBy(pm)
    const res = await cli('kid')
    expect(res.ok).toBe(true)
    expect(res.data).toEqual({ disowned: 'kid', from: 'pm' })
    expect(kid.parentId).toBeNull()
  })
  test('the spawner may, by CLI from its own shell (its token)', async () => {
    const pm = live('pm', PM_T)
    const kid = await spawnedBy(pm)
    expect((await cli('kid', as(pm))).ok).toBe(true)
    expect(kid.parentId).toBeNull()
  })
  test('the session itself may not: its report is not its to waive; by tool and by CLI, nothing changes', async () => {
    const pm = live('pm', PM_T)
    const kid = await spawnedBy(pm)
    const r = await executeTool('disown_session', { name: 'kid' }, kid.sessionId)
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('a session cannot disown itself')
    const c = await cli('kid', as(kid))
    expect(c.ok).toBe(false)
    expect(JSON.stringify(c)).toContain('cannot disown itself')
    expect(kid.parentId).toBe(pm.sessionId)
  })
  test('a sibling, a stranger, an unregistered caller and an unverified shell are refused; nothing changes', async () => {
    const pm = live('pm', PM_T)
    const sib = live('sib', SIB_T)
    live('str', STR_T)
    const kid = await spawnedBy(pm)
    for (const who of [sib.sessionId, [...registry.values()].find(s => s.tmuxName === 'str')!.sessionId, 'no-such-session']) {
      const r = await executeTool('disown_session', { name: 'kid' }, who)
      expect(r.isError).toBe(true)
      expect(text(r)).toContain('you can only disown sessions you spawned')
    }
    const named = await cli('kid', { inSession: true })   // in a session's environment, no token
    expect(named.ok).toBe(false)
    expect(JSON.stringify(named)).toContain('Nothing was changed')
    expect(kid.parentId).toBe(pm.sessionId)
  })
  test('a protocol participant is refused, even to the operator', async () => {
    const pm = live('pm', PM_T)
    const kid = await spawnedBy(pm)
    registerProtocol('disown-test', { getByThread: () => false, isParticipant: id => id === kid.sessionId, onReply: () => {}, onDisconnect: () => {}, onReconnect: () => {} })
    expect(text(await executeTool('disown_session', { name: 'kid' }, pm.sessionId))).toContain('protocol participant')
    expect((await cli('kid')).ok).toBe(false)
    expect(kid.parentId).toBe(pm.sessionId)
  })
  test('a guest in another session\'s thread is refused: its record names its host\'s thread, whose lineage is not its', async () => {
    const pm = live('pm', PM_T)
    const kid = await spawnedBy(pm)
    kid.sessionType = 'thread_guest'
    expect(text(await executeTool('disown_session', { name: 'kid' }, pm.sessionId))).toContain('guest')
    expect(kid.parentId).toBe(pm.sessionId)
  })
  test('a session with no spawner says so, to everyone', async () => {
    const pm = live('pm', PM_T)
    await spawnedBy(pm)
    expect((await cli('kid')).ok).toBe(true)
    const again = await cli('kid')
    expect(again.ok).toBe(false)
    expect(JSON.stringify(again)).toContain('has no spawner')
    const orphan = live('orphan', STR_T, { parentId: null })
    expect(decideDisown('operator', orphan)).toContain('already answers to the operator alone')
    expect((await cli('no-such-session')).ok).toBe(false)
  })
})

describe('what the spawner loses', () => {
  test('kill, peek and destroy are refused to it, allowed to main and the operator; the report it was owed is gone', async () => {
    const pm = live('pm', PM_T)
    const kid = await spawnedBy(pm)
    expect(callerRefusal(pm, kid, 'kill')).toBeUndefined()
    await executeTool('disown_session', { name: 'kid' }, pm.sessionId)
    expect(kid.reportOwedSince).toBeUndefined()
    expect(callerRefusal(pm, kid, 'kill')).toContain('you can only kill sessions you spawned')
    expect(callerRefusal(pm, kid, 'destroy')).toContain('you can only destroy sessions you spawned')
    expect(text(await executeTool('kill_session', { session_id: kid.sessionId }, pm.sessionId))).toContain('you can only kill')
    expect(text(await executeTool('peek_session', { name: 'kid' }, pm.sessionId))).toContain('is not a child of your session')
    expect(isParentOf(pm, kid)).toBe(false)
    expect(parentSessionOf(kid)).toBeUndefined()
    expect(authorityId(kid)).toBeNull()
    // The report guard no longer arms it: the spawner's message to the child owes no report back.
    expect(noteReportOwed(kid)).toBe(true)   // the guard may still be armed by hydra for some other asker...
    expect(kid.reportOwedSince).toBeDefined()
    expect(isParentOf(pm, kid)).toBe(false)   // ...but nothing it sends the spawner is a report: its `parent` is gone
    const toParent = await executeTool('send_to_thread', { target: 'parent', type: 'result', text: 'done' }, kid.sessionId)
    expect(toParent.isError).toBe(true)
    expect(text(toParent)).toContain('has no parent session')
    // main keeps its reach.
    expect(text(await executeTool('kill_session', { session_id: kid.sessionId }, 'main'))).toContain('killed session')
  })
  test('the death notice goes to nobody: the old spawner\'s thread hears of the disown, not of the end', async () => {
    const pm = live('pm', PM_T)
    const kid = await spawnedBy(pm)
    await executeTool('disown_session', { name: 'kid' }, pm.sessionId)
    expect(sent.some(m => m.chat === PM_T && m.text.includes('was disowned by pm'))).toBe(true)
    expect(sent.some(m => m.chat === kid.threadId && m.text.includes('disowned by pm') && m.text.includes('only to the operator'))).toBe(true)
    sent = []
    await killSession(kid, 'ended by the operator', { ended: 'killed' })
    expect(sent.filter(m => m.chat === PM_T)).toEqual([])
  })
  test('the thread\'s lineage is the operator\'s: the spawner may not spawn into or destroy the ended thread; the entry keeps it as history', async () => {
    const pm = live('pm', PM_T)
    const kid = await spawnedBy(pm)
    const t = kid.threadId
    expect(lastEntry(t).spawnerThreadId).toBe(PM_T)
    expect(ownsLineage(pm.sessionId, t)).toBe(true)
    await executeTool('disown_session', { name: 'kid' }, pm.sessionId)
    expect(lastEntry(t).spawnerThreadId).toBeUndefined()
    expect(lastEntry(t).formerSpawnerThreadId).toBe(PM_T)
    expect(ownsLineage(pm.sessionId, t)).toBe(false)
    await killSession(kid, 'ended', { ended: 'killed' })
    const ended = lastEntry(t)
    expect(ended.parentId).toBeNull()
    expect(spawnIntoRefusal(pm.sessionId, t, false)).toContain('cannot spawn into thread')
    // main and the operator ask with no `askedBy`: they may start a session there, the spawner may not.
    await expect(doSpawnSession('t', t, undefined, { askedBy: pm.sessionId })).rejects.toThrow('cannot spawn into thread')
    expect((await doSpawnSession('t', t, undefined, {})).threadId).toBe(t)
    expect(endedDestroyRefusal(pm.sessionId, t, 'kid')).toContain('cannot destroy kid')
    expect(endedDestroyRefusal('main', t, 'kid')).toBeUndefined()
  })
  test('Home: the child is no longer under its old spawner', async () => {
    const pm = live('pm', PM_T)
    const kid = await spawnedBy(pm)
    expect(homeScope(PM_T)!.has(kid.sessionId)).toBe(true)
    await executeTool('disown_session', { name: 'kid' }, pm.sessionId)
    expect(homeScope(PM_T)!.has(kid.sessionId)).toBe(false)
  })
})

describe('it lasts', () => {
  test('a handoff successor of a disowned session stays disowned, and inherits no lineage', async () => {
    const pm = live('pm', PM_T)
    const kid = await spawnedBy(pm)
    await executeTool('disown_session', { name: 'kid' }, pm.sessionId)
    const letter = join(dir, 'HANDOFF.md'); writeFileSync(letter, '# Next action\nx\n')
    const next = await handOff(kid, letter)
    const succ = registry.get(next.sessionId)!
    expect(succ.parentId).toBeNull()
    expect(authorityId(succ)).toBeNull()
    expect(succ.reportOwedSince).toBeUndefined()
    expect(isParentOf(pm, succ)).toBe(false)
    expect(lastEntry(succ.threadId).spawnerThreadId).toBeUndefined()
    expect(ownsLineage(pm.sessionId, succ.threadId)).toBe(false)
    expect(callerRefusal(pm, succ, 'kill')).toContain('you can only kill')
  })
  test('a disown made while its handoff is in flight waits for it, then lands on the successor (the carried parent was read before the wait)', async () => {
    const pm = live('pm', PM_T)
    const kid = await spawnedBy(pm)
    const letter = join(dir, 'HANDOFF3.md'); writeFileSync(letter, '# Next action\nx\n')
    // The disown arrives while the handoff's kill is in progress: after it read the parent it carries, before the successor starts.
    let disowning: Promise<{ isError?: boolean }> | undefined
    const realKill = handoffIO.killSession
    handoffIO.killSession = (async (...a: Parameters<typeof realKill>) => {
      disowning = executeTool('disown_session', { name: 'kid' }, pm.sessionId)
      await Promise.resolve()
      return realKill(...a)
    }) as any
    let succ: SessionInfo
    try { succ = registry.get((await handOff(kid, letter)).sessionId)! } finally { handoffIO.killSession = realKill }
    expect((await disowning)!.isError).toBeFalsy()     // it waited for the handoff, then found the successor under the name
    expect(succ.parentId).toBeNull()
    expect(isParentOf(pm, succ)).toBe(false)
    expect(lastEntry(succ.threadId).spawnerThreadId).toBeUndefined()
    expect(ownsLineage(pm.sessionId, succ.threadId)).toBe(false)
  })
  test('the contrast: an attached session\'s handoff successor stays attached, with its lineage (so the disown is what changed it)', async () => {
    const pm = live('pm', PM_T)
    const kid = await spawnedBy(pm)
    const letter = join(dir, 'HANDOFF2.md'); writeFileSync(letter, '# Next action\nx\n')
    const succ = registry.get((await handOff(kid, letter)).sessionId)!
    expect(succ.parentId).toBe(pm.sessionId)
    expect(lastEntry(succ.threadId).spawnerThreadId).toBe(PM_T)
  })
  test('a revive after a kill (no record left) brings back a disowned session, not an attached one', async () => {
    const pm = live('pm', PM_T)
    const kid = await spawnedBy(pm)
    const t = kid.threadId
    await executeTool('disown_session', { name: 'kid' }, pm.sessionId)
    await killSession(kid, 'ended', { ended: 'killed' })
    expect(registry.get(kid.sessionId)).toBeUndefined()
    expect(lastEntry(t).parentId).toBeNull()
    const revived = await reviveAs(t)
    expect(revived.parentId).toBeNull()
    expect(isParentOf(pm, revived)).toBe(false)
    expect(lastEntry(t).spawnerThreadId).toBeUndefined()
  })
  test('a revive of a crashed record (still in the registry) brings back a disowned session', async () => {
    const pm = live('pm', PM_T)
    const kid = await spawnedBy(pm)
    const t = kid.threadId
    await executeTool('disown_session', { name: 'kid' }, pm.sessionId)
    kid.deadAt = Date.now()
    ;(kid as any).adapter = fakeAdapter({ liveness: () => 'dead', stop: async () => undefined })
    lastEntry(t).endedAt = Date.now()
    const revived = await reviveAs(t)
    expect(revived.parentId).toBeNull()
    expect(isParentOf(pm, revived)).toBe(false)
  })
  test('the open entry says none at once, so the build before reads none when the session ends (it closes with whatever the entry holds)', async () => {
    const pm = live('pm', PM_T)
    const kid = await spawnedBy(pm)
    threadRegistry.closeHistoryEntry(kid.threadId, kid)
    threadRegistry.reopenHistoryEntry(kid.threadId, kid.sessionId)
    expect(lastEntry(kid.threadId).parentId).toBe(pm.sessionId)
    await executeTool('disown_session', { name: 'kid' }, pm.sessionId)
    expect(lastEntry(kid.threadId).parentId).toBeNull()
  })
  test('a report that was in flight when it was disowned is not put back if the send fails', async () => {
    const pm = live('pm', PM_T)
    const kid = await spawnedBy(pm)
    const sending = reportSent(kid, pm, 'result', async () => { await executeTool('disown_session', { name: 'kid' }, 'main'); throw new Error('send failed') })
    await expect(sending).rejects.toThrow('send failed')
    expect(kid.parentId).toBeNull()
    expect(kid.reportOwedSince).toBeUndefined()
  })
  test('a revived entry that still names the old spawner closes with none once the session is disowned (disownSession clears the open entry)', async () => {
    const pm = live('pm', PM_T)
    const kid = await spawnedBy(pm)
    const t = kid.threadId
    // As after a first end: the entry carries the parent, then a revive reopens it.
    threadRegistry.closeHistoryEntry(t, kid)
    expect(lastEntry(t).parentId).toBe(pm.sessionId)
    threadRegistry.reopenHistoryEntry(t, kid.sessionId)
    await executeTool('disown_session', { name: 'kid' }, pm.sessionId)
    threadRegistry.closeHistoryEntry(t, kid)
    expect(lastEntry(t).parentId).toBeNull()
  })
  test('a respawn that carries nothing from the dead session is not a way back either', async () => {
    const pm = live('pm', PM_T)
    const kid = await spawnedBy(pm)
    const t = kid.threadId
    await executeTool('disown_session', { name: 'kid' }, pm.sessionId)
    await killSession(kid, 'ended', { ended: 'killed' })
    const r = await reviveThread({ thread: threadRegistry.get(t)!, respawnOnly: true })
    expect(r.ok).toBe(true)
    const back = registry.get((r as any).result.sessionId)!
    expect(back.parentId).toBeNull()
    expect(isParentOf(pm, back)).toBe(false)
  })
})

/** reviveThread as the daemon runs it, its resume tier starting the session through the real doSpawnSession with what tryResume would pass. */
async function reviveAs(threadId: string): Promise<SessionInfo> {
  _setRecoveryDeps({
    tryResume: (async (d: any) => doSpawnSession(d.topic, undefined, undefined, { existingThreadId: d.threadId, resumeFrom: d.claudeSessionId, model: d.model, label: d.label, carryOver: d.carryOver })) as any,
  })
  const claude = lastEntryClaudeId(threadId)
  expect(claude).toBeDefined()
  const r = await reviveThread({ thread: threadRegistry.get(threadId)! })
  expect(r.ok).toBe(true)
  return registry.get((r as any).result.sessionId)!
}
function lastEntryClaudeId(threadId: string): string | undefined {
  const e = threadRegistry.get(threadId)!.sessionHistory.at(-1)!
  e.claudeSessionId ??= registry.get(e.sessionId)?.claudeSessionId ?? 'c1'
  return e.claudeSessionId
}

describe('a record this build writes loads in the build before', () => {
  test('the fields it writes are ones that build already knows: parentId null on a record, and an entry with no spawnerThreadId', async () => {
    const pm = live('pm', PM_T)
    const kid = await spawnedBy(pm)
    await executeTool('disown_session', { name: 'kid' }, pm.sessionId)
    const rec = JSON.parse(JSON.stringify(kid))
    expect(rec.parentId).toBeNull()                              // specialists are born so: the old isParentOf / parentSessionOf / authorityId read null as "no owner"
    const entry = JSON.parse(JSON.stringify(lastEntry(kid.threadId)))
    expect('spawnerThreadId' in entry).toBe(false)               // the old ownsLineage reads that as no lineage: its refusal before the field was kept
    expect(entry.formerSpawnerThreadId).toBe(PM_T)               // unknown to it, and read by nothing
  })
})
