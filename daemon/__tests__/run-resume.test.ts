import { describe, test, expect, afterEach, beforeEach, spyOn } from 'bun:test'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { engines } from '../../sessions/engine-instances.js'
import { createStartedHarness, TestHarness } from './test-harness.js'
import { computeToolsForSession } from '../../engines/bridge-tools.js'
import { handleCLIRequest } from '../../app/cli-handler.js'
import { restartRefusedBy } from '../../cli/restart-guard.js'
import { createServer } from 'net'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { getRunByThread, onRunAdvance, __test } from '../../app/protocol-runner.js'
import { persistRun } from '../../app/protocol/persist.js'
import * as protocolTools from '../../app/protocol/tools.js'
import { resumeRuns, planResume } from '../../app/protocol/resume.js'
import { runsInProgress } from '../../app/protocol/state.js'
import { describeRunInProgress } from '../../shared/run-in-progress.js'
import { registry, SessionRegistry, type SessionInfo } from '../../sessions/registry.js'
import { RUN_FILE_VERSION, readRunRecords, guestsClaimedByRuns, hasUnreadableRunFiles, type RunRecord } from '../../sessions/run-store.js'
import { transport } from '../../sessions/bridge-transport.js'
import { STATE_DIR } from '../../infra/config.js'
import { _setTmuxForTesting } from '../../infra/tmux.js'
import { exactTarget } from '../../infra/tmux-target.js'
import review from '../../protocols/review.js'
import { TOTAL_PHASE_CAP_FACTOR } from '../../app/protocol/state.js'
import './arm-gate.js'

if (!__test) throw new Error('protocol-runner.__test only available under NODE_ENV=test')
const { runs, threadToRun, sessionToRun } = __test

let h: TestHarness
let aliveSpy: ReturnType<typeof spyOn>
beforeEach(() => { aliveSpy = spyOn(engines.claude, 'liveness').mockReturnValue('alive') })
afterEach(() => {
  aliveSpy.mockRestore()
  _setTmuxForTesting()
  for (const f of existsSync(join(STATE_DIR, 'runs')) ? readdirSync(join(STATE_DIR, 'runs')) : []) rmSync(join(STATE_DIR, 'runs', f), { force: true })
  h?.dispose()
  h = undefined as any
})

const runFile = (id: string) => join(STATE_DIR, 'runs', `${id}.json`)
const readRun = (id: string): RunRecord => JSON.parse(readFileSync(runFile(id), 'utf8'))
/** What the bridge advertises to the session as the turn holder's `advance` (a guest has the tool always; the holder's carries the phase's own usage). */
const holdsTurn = (sid: string) => {
  const info = registry.get(sid)!
  const advance = computeToolsForSession(info.sessionType!, new Set(info.capabilities ?? []), { descriptions: info.toolDescriptions as any, inputSchemas: info.toolInputSchemas as any }).find(t => t.name === 'advance')
  return !!advance && !!info.toolDescriptions?.advance && !!info.capabilities?.includes('protocol_context')
}

/**
 * A daemon restart, from the run's side: the process and its memory are gone (the run, its timers, every bridge socket), and the
 * sessions' own processes are not. The registry keeps the records (sessions.json), as a daemon that finds the guests' tmux alive does.
 * `forgetTools`: the tool surface a session had been handed is as lost as the daemon's memory of it.
 */
function restartDaemon(opts: { forgetTools?: boolean } = {}): { threadId: string } {
  const old = h.run
  clearTimeout(old.timeout); clearTimeout(old._warningTimeout); clearTimeout(old._totalTimeout); clearInterval(old._healthMonitor)
  for (const t of old.disconnectTimers.values()) clearTimeout(t)
  for (const sid of old.participants.values()) {
    transport.delete(sid)
    sessionToRun.delete(sid)
    if (opts.forgetTools) { const info = registry.get(sid)!; delete info.capabilities; delete info.toolDescriptions; delete info.toolInputSchemas }
  }
  runs.clear(); threadToRun.clear()
  return { threadId: old.threadId }
}

/**
 * The registry's half of a boot, as the daemon does it: sessions.json as the registry last wrote it, `gone` (session ids) with their tmux
 * not answering, and the registry loaded from it (loadPersisted) in place of what the old process held. Bridges are not reconnected.
 */
function bootRegistry(opts: { gone?: string[] } = {}): void {
  const tmuxOf = new Set((opts.gone ?? []).map(sid => registry.get(sid)!.tmuxName))
  registry.persist()
  _setTmuxForTesting({ exec: ((cmd: string, args: string[]) => {
    if (args[0] === 'has-session' && [...tmuxOf].some(n => args.includes(exactTarget(n)))) throw Object.assign(new Error('no such session'), { status: 1 })
    return ''
  }) as any })
  const reg = registry as unknown as { sessions: Map<string, SessionInfo>; loadPersisted(): void }
  reg.sessions.clear(); registry.threadToSession.clear()
  reg.loadPersisted()
}

describe('a run is kept on disk', () => {
  test('its file is written at start, follows the run, and is gone once the run completes', async () => {
    h = await createStartedHarness(review, { rounds: 2 })
    const id = h.run.id
    expect(existsSync(runFile(id))).toBe(true)
    expect(readRun(id)).toMatchObject({ v: RUN_FILE_VERSION, protocol: 'review', phase: 'critic_turn', currentRound: 1, rounds: 2, threadId: h.run.threadId })
    expect(readRun(id).participants.map(p => p.role).sort()).toEqual(['critic', 'owner'])

    await h.advance('critic', 'A hole.\nStructural: 1 · Bounded: 0', 'request_changes')
    expect(readRun(id).phase).toBe('owner_turn')
    expect(readRun(id).decisions).toHaveLength(1)

    await h.advance('owner', 'Fixed.')
    await h.advance('critic', 'Clean.\nStructural: 0 · Bounded: 0', 'approve')
    await h.advance('owner', '**Summary**')
    expect(h.isTerminated).toBe(true)
    expect(existsSync(runFile(id))).toBe(false)
  })

  test('a phase the run moves itself (the critic dies, the owner reviews alone) is in the file too', async () => {
    h = await createStartedHarness(review, { rounds: 2 })
    h.setSessionDead('critic')
    h.disconnect('critic')
    await h.tick(3_000 + 60_000)
    expect(h.phase).toBe('subagent_review')
    expect(readRun(h.run.id).phase).toBe('subagent_review')
    expect(readRun(h.run.id).participants.map(p => p.role)).toEqual(['owner'])
  })

  test('a cancelled run has no file either', async () => {
    h = await createStartedHarness(review, { rounds: 2 })
    const id = h.run.id
    await h.cancel('cancelled by user')
    expect(existsSync(runFile(id))).toBe(false)
  })

  test('the critic is named as a claimed guest, so a booting registry leaves it running; an unclaimed guest is still ended', async () => {
    h = await createStartedHarness(review, { rounds: 2 })
    const critic = h.run.participants.get('critic')!
    expect(guestsClaimedByRuns()).toEqual(new Set([critic]))

    const file = join(STATE_DIR, 'sessions.json')
    const saved = existsSync(file) ? readFileSync(file, 'utf8') : null
    const guest = (sid: string): Partial<SessionInfo> => ({ sessionId: sid, tmuxName: sid, topic: 't', threadId: 'host-thread', createdAt: Date.now(), lastActive: Date.now(), listening: false, sessionType: 'thread_guest', engine: 'claude' })
    const killed: string[][] = []
    try {
      writeFileSync(file, JSON.stringify([guest(critic), guest('orphan-guest')]))
      _setTmuxForTesting({ exec: ((cmd: string, args: string[]) => { if (args[0] === 'kill-session') killed.push(args); return '' }) as any })
      const reg = new SessionRegistry()
      expect(reg.has(critic)).toBe(true)
      expect(reg.has('orphan-guest')).toBe(false)
      expect(reg.getByThread('host-thread')).toBeUndefined()   // a guest never takes its host's thread
      expect(killed.flat()).toContain('=orphan-guest:')
      expect(killed.flat()).not.toContain(critic)

      // Its tmux gone, the claimed guest is dropped like any: the run resumes it from the id in its file.
      _setTmuxForTesting({ exec: ((cmd: string, args: string[]) => { if (args[0] === 'has-session') throw Object.assign(new Error('no'), { status: 1 }); return '' }) as any })
      expect(new SessionRegistry().has(critic)).toBe(false)
    } finally {
      _setTmuxForTesting()
      if (saved === null) rmSync(file, { force: true }); else writeFileSync(file, saved)
    }
  })

  test('a file this build cannot read is named and skipped, and does not stop the others', async () => {
    h = await createStartedHarness(review, { rounds: 2 })
    writeFileSync(runFile('00000000-0000-0000-0000-000000000bad'), '{ not json')
    writeFileSync(runFile('00000000-0000-0000-0000-000000000002'), JSON.stringify({ v: 99, id: '00000000-0000-0000-0000-000000000002', participants: [] }))
    expect(readRunRecords().map(r => r.id)).toEqual([h.run.id])
  })
})

describe('a restart in the middle of the critic\'s turn', () => {
  test('the critic still holds the turn, and the owner gets advance back after the critic\'s verdict', async () => {
    h = await createStartedHarness(review, { rounds: 3, topic: 'durable runs' })
    const run = h.run
    const critic = run.participants.get('critic')!, owner = run.ownerSessionId
    registry.get(critic)!.claudeSessionId = 'claude-critic-1'
    await h.advance('critic', 'First look.\nStructural: 1 · Bounded: 0', 'request_changes')
    await h.advance('owner', 'Fixed.')
    expect(h.phase).toBe('critic_turn')
    expect(h.round).toBe(2)
    await Promise.resolve()   // the file already holds round 2
    expect(readRun(run.id).currentRound).toBe(2)

    // The daemon stops. Nothing of the run is in memory, and the tool surfaces it had pushed are lost with it.
    restartDaemon({ forgetTools: true })
    expect(getRunByThread(run.threadId)).toBeUndefined()
    expect(holdsTurn(critic)).toBe(false)
    expect(holdsTurn(owner)).toBe(false)
    const killedBefore = h.killedSessions.length
    const spawnedBefore = h.spawnOptsSeen.length

    // The next daemon boots (the registry loads sessions.json; the guest's process survived), both bridges reconnect, the runs are taken up.
    bootRegistry()
    expect(registry.has(critic), 'the booting registry leaves the critic running').toBe(true)
    h.reconnect('critic'); h.reconnect('owner')
    await resumeRuns()

    const resumed = getRunByThread(run.threadId)!
    expect(resumed, 'the run is back').toBeDefined()
    expect(resumed).not.toBe(run)
    expect(resumed.id).toBe(run.id)
    expect(resumed.phase).toBe('critic_turn')
    expect(resumed.currentRound).toBe(2)
    expect(resumed.decisions.map(d => d.value)).toEqual(['request_changes'])
    expect(resumed.participants.get('critic')).toBe(critic)   // the same session: not killed, not respawned
    expect(h.killedSessions.length).toBe(killedBefore)
    expect(h.spawnOptsSeen.length).toBe(spawnedBefore)

    // The critic owns the turn; the owner does not.
    expect(holdsTurn(critic)).toBe(true)
    expect(holdsTurn(owner)).toBe(false)
    const wireNames = (role: string) => h.actorMessages(role).filter(m => m.type === 'tools_update')
    expect(wireNames('critic').length).toBeGreaterThan(0)
    expect(h.actorNotifications('critic').at(-1)).toContain('still your turn')
    expect(h.actorNotifications('owner').at(-1)).toContain('has the turn')
    expect(h.threadMessages.at(-1)!.text).toContain('hydra restarted')
    expect(await onRunAdvance(owner, 'out of turn')).toMatchObject({ ok: false })

    // The critic's verdict lands on the resumed run, and the owner has advance.
    const verdict = await onRunAdvance(critic, 'Still one thing.\nStructural: 1 · Bounded: 0', 'request_changes')
    expect(verdict).toMatchObject({ ok: true })
    expect(resumed.phase).toBe('owner_turn')
    expect(holdsTurn(owner)).toBe(true)
    expect(holdsTurn(critic)).toBe(false)
    expect(readRun(run.id).phase).toBe('owner_turn')
    expect(await onRunAdvance(owner, 'Fixed that too.')).toMatchObject({ ok: true })
    expect(resumed.phase).toBe('critic_turn')
    expect(resumed.currentRound).toBe(3)
  })

  test('the phase clock keeps running across the restart: the hard cap counts from the phase\'s first start, not from the boot', async () => {
    h = await createStartedHarness(review, { rounds: 2 })
    const id = h.run.id
    const capMs = review.windowMs('critic_turn')! * TOTAL_PHASE_CAP_FACTOR
    // The phase began a minute short of its cap ago.
    writeFileSync(runFile(id), JSON.stringify({ ...readRun(id), phaseStartedAt: Date.now() - capMs + 60_000 }))
    restartDaemon(); bootRegistry(); h.reconnect('critic'); h.reconnect('owner')
    await resumeRuns()
    const resumed = getRunByThread(h.run.threadId)!
    expect(resumed._phaseStartedAt).toBe(readRun(id).phaseStartedAt)
    expect(resumed.phase).toBe('critic_turn')
    await h.tick(61_000)
    expect(resumed.phase).not.toBe('critic_turn')   // the cap fired a minute after boot; a cap restarted at boot would not for hours
  })

  test('hydra health and restart name the run in progress', async () => {
    h = await createStartedHarness(review, { rounds: 3 })
    registry.get(h.run.ownerSessionId)!.threadUrl = 'https://chat.example/t'
    const [r] = runsInProgress()
    expect(describeRunInProgress(r!)).toStartWith("adversarial review: [owner](https://chat.example/t)'s,")
    expect(r).toMatchObject({ what: 'adversarial review', thread: h.run.threadId, owner: 'owner', turn: 'resumed-' + registry.get(h.run.participants.get('critic')!)!.tmuxName.slice(8), where: 'round 1 of 3' })
  })
})

describe('hydra health', () => {
  test('lists the runs in progress, and none when nothing runs', async () => {
    h = await createStartedHarness(review, { rounds: 3 })
    const health = async () => (await handleCLIRequest({ type: 'cli', command: 'health', id: 'h', params: {} } as any)).data as { runs?: unknown[] }
    expect(((await health()).runs ?? []).length).toBe(1)
    await h.cancel('cancelled by user')
    expect((await health()).runs).toEqual([])   // always sent, so a daemon with no run is not taken for one from before runs were reported
  })
})

describe('a run that cannot be taken up is ended in the open', () => {
  test('a critic whose session is gone is resumed from its Claude session id; the session it was resumed into is resumable again, though its file never held the new id', async () => {
    h = await createStartedHarness(review, { rounds: 2 })
    const critic = h.run.participants.get('critic')!
    registry.get(critic)!.claudeSessionId = 'claude-critic-9'   // the record holds it (its bridge connected); the run file was last written before that
    restartDaemon()
    bootRegistry({ gone: [critic] })   // its tmux was gone at boot
    expect(registry.has(critic)).toBe(false)
    h.reconnect('owner')
    const before = h.spawnOptsSeen.length
    await resumeRuns()
    expect(h.spawnOptsSeen.slice(before).at(-1)).toMatchObject({ resumeFrom: 'claude-critic-9', joinThread: h.run.threadId })
    const resumed = getRunByThread(h.run.threadId)!
    const second = resumed.participants.get('critic')!
    expect(second).not.toBe(critic)
    expect(resumed.phase).toBe('critic_turn')

    // A second restart: the new session's bridge connected (the record has its Claude id); no run step saved it to the file.
    registry.get(second)!.claudeSessionId = 'claude-critic-10'
    expect(readRun(resumed.id).participants.find(p => p.sessionId === second)?.claudeSessionId).toBeUndefined()
    restartDaemon()
    bootRegistry({ gone: [second] })
    h.reconnect('owner')
    const beforeSecond = h.spawnOptsSeen.length
    await resumeRuns()
    expect(h.spawnOptsSeen.slice(beforeSecond).at(-1)).toMatchObject({ resumeFrom: 'claude-critic-10' })
    expect(getRunByThread(h.run.threadId)!.phase).toBe('critic_turn')
  })

  test('a critic removed from sessions.json after the run was saved (hydra rolled back in between, or it was killed) ends the run: it is not brought back', async () => {
    h = await createStartedHarness(review, { rounds: 2 })
    const critic = h.run.participants.get('critic')!
    registry.get(critic)!.claudeSessionId = 'claude-critic-9'
    restartDaemon()
    registry.delete(critic)   // the older build's boot ended it and wrote sessions.json without it
    bootRegistry()
    h.reconnect('owner')
    const before = h.spawnOptsSeen.length
    await resumeRuns()
    expect(h.spawnOptsSeen.length).toBe(before)
    expect(getRunByThread(h.run.threadId)).toBeUndefined()
    expect(existsSync(runFile(h.run.id))).toBe(false)
    expect(h.threadMessages.at(-1)!.text).toContain('was ended after the run was last saved')
  })

  test('a critic gone with nothing to resume it from falls back to the owner\'s own review, and says so', async () => {
    h = await createStartedHarness(review, { rounds: 2 })
    const critic = h.run.participants.get('critic')!
    restartDaemon(); bootRegistry({ gone: [critic] }); h.reconnect('owner')
    await resumeRuns()
    const resumed = getRunByThread(h.run.threadId)!
    expect(resumed.phase).toBe('subagent_review')
    expect(h.actorNotifications('owner').join('\n')).toContain('critic')
  })

  test('with +no-fallback the run ends: the thread is told what was lost and how to restart it, and the file is removed', async () => {
    h = await createStartedHarness(review, { rounds: 2, params: { noFallback: true } })
    const id = h.run.id, threadId = h.run.threadId
    const critic = h.run.participants.get('critic')!
    restartDaemon(); bootRegistry({ gone: [critic] }); h.reconnect('owner')
    await resumeRuns()
    expect(getRunByThread(threadId)).toBeUndefined()
    expect(existsSync(runFile(id))).toBe(false)
    const said = h.threadMessages.map(m => m.text).join('\n')
    expect(said).toContain('The adversarial review was lost')
    expect(said).toContain('round 1 of 2')
    expect(said).toContain('say `review` in this thread')
    expect(h.actorNotifications('owner').join('\n')).toContain('was lost')
  })

  test('a run whose owner is gone ends its guests with an end record, tells the thread, and leaves no file', async () => {
    h = await createStartedHarness(review, { rounds: 2 })
    const id = h.run.id, critic = h.run.participants.get('critic')!, owner = h.run.ownerSessionId
    restartDaemon()
    registry.delete(owner)
    await resumeRuns()
    expect(h.killedSessions).toContain(critic)
    expect(getRunByThread(h.run.threadId)).toBeUndefined()
    expect(existsSync(runFile(id))).toBe(false)
    expect(h.threadMessages.at(-1)!.text).toContain('its owner session is gone')
    expect(h.threadMessages.at(-1)!.text).toContain('say `review` in this thread')
  })

  test('planResume refuses a protocol or phase this hydra does not have, and a thread that already holds a run', async () => {
    h = await createStartedHarness(review, { rounds: 2 })
    const rec = readRun(h.run.id)
    expect(planResume({ ...rec, protocol: 'nope' })).toMatchObject({ kind: 'end', why: expect.stringContaining('"nope"') })
    expect(planResume({ ...rec, phase: 'nope' })).toMatchObject({ kind: 'end', why: expect.stringContaining('"nope"') })
    expect(planResume(rec)).toMatchObject({ kind: 'end', why: 'this thread already holds another run' })
    expect(planResume(rec, undefined, rec.savedAt + 4 * 3_600_000)).toMatchObject({ kind: 'end', why: expect.stringContaining('4h ago') })
  })

  test('a run lost to a death mid-run tells the thread what was lost and how to restart it', async () => {
    h = await createStartedHarness(review, { rounds: 2, params: { noFallback: true } })
    h.disconnect('owner')
    await h.tick(2 * 60_000 + 1000)
    const said = h.threadMessages.map(m => m.text).join('\n')
    expect(said).toContain('The adversarial review was lost')
    expect(said).toContain('owner did not reconnect')
    expect(said).toContain('say `review` in this thread')
  })
})

describe('what a resume has to get right beyond the critic\'s turn', () => {
  test('a run saved before it began (the owner\'s prelude never finished) starts its critic as the original start would', async () => {
    h = await createStartedHarness(review, { rounds: 2 })
    const critic = h.run.participants.get('critic')!, owner = h.run.ownerSessionId, id = h.run.id
    const rec = readRun(id)
    writeFileSync(runFile(id), JSON.stringify({ ...rec, begun: false, participants: rec.participants.filter(p => p.sessionId === owner) }))
    restartDaemon(); bootRegistry({ gone: [critic] }); h.reconnect('owner')
    const before = h.spawnOptsSeen.length
    await resumeRuns()
    expect(h.spawnOptsSeen.length).toBeGreaterThan(before)
    expect(getRunByThread(h.run.threadId)!.participants.has('critic')).toBe(true)
  })

  test('a critic lost while the owner is composing waits for the owner\'s next phase, as when it dies mid-run', async () => {
    h = await createStartedHarness(review, { rounds: 2 })
    const critic = h.run.participants.get('critic')!
    await h.advance('critic', 'A hole.\nStructural: 1 · Bounded: 0', 'request_changes')
    expect(h.phase).toBe('owner_turn')
    restartDaemon(); bootRegistry({ gone: [critic] }); h.reconnect('owner')
    await resumeRuns()
    const resumed = getRunByThread(h.run.threadId)!
    expect(resumed.phase).toBe('owner_turn')
    expect(resumed._pendingFallback).toBe('critic')
    expect(readRun(resumed.id).pendingFallback).toBe('critic')
  })

  test('the helpers the turn holder spawned are in the file and come back with the run', async () => {
    h = await createStartedHarness(review, { rounds: 2 })
    h.run.protocolChildren.set('child-1', { phase: 'critic_turn', parentSessionId: h.run.participants.get('critic')! } as any)
    persistRun(h.run)
    expect(readRun(h.run.id).children?.map(([sid]) => sid)).toEqual(['child-1'])
    restartDaemon(); h.reconnect('owner'); h.reconnect('critic')
    await resumeRuns()
    expect(getRunByThread(h.run.threadId)!.protocolChildren.get('child-1')?.phase).toBe('critic_turn')
  })

  test('a resume that throws leaves no half-live run: the thread is told, the guests are ended, nothing holds the thread', async () => {
    h = await createStartedHarness(review, { rounds: 2 })
    const id = h.run.id, threadId = h.run.threadId, critic = h.run.participants.get('critic')!
    restartDaemon(); h.reconnect('owner'); h.reconnect('critic')
    const boom = spyOn(protocolTools, 'setRunTools').mockImplementation(() => { throw new Error('boom') })
    try { await resumeRuns() } finally { boom.mockRestore() }
    expect(getRunByThread(threadId)).toBeUndefined()
    expect(runs.has(id)).toBe(false)
    expect(sessionToRun.has(critic)).toBe(false)
    expect(existsSync(runFile(id))).toBe(false)
    expect(h.killedSessions).toContain(critic)
    expect(h.threadMessages.map(m => m.text).join('\n')).toContain('The adversarial review was lost')
  })

  test('a participant whose bridge never comes back is handled as a disconnect, not left waiting', async () => {
    h = await createStartedHarness(review, { rounds: 2 })
    const critic = h.run.participants.get('critic')!
    restartDaemon(); h.reconnect('owner')   // the critic's bridge stays down
    await resumeRuns()
    const resumed = getRunByThread(h.run.threadId)!
    expect(resumed.disconnectTimers.has(critic)).toBe(false)
    await h.tick(30_000)
    expect(resumed.disconnectTimers.has(critic)).toBe(true)
  })

  test('the owner\'s advance is refused while a guest is being resumed', async () => {
    h = await createStartedHarness(review, { rounds: 2 })
    const critic = h.run.participants.get('critic')!, owner = h.run.ownerSessionId
    restartDaemon(); bootRegistry({ gone: [critic] }); h.reconnect('owner')
    const resuming = resumeRuns()   // runs up to its first await: the run is registered, the critic's spawn is pending
    const refused = await onRunAdvance(owner, 'too early')
    await resuming
    expect(refused).toEqual({ ok: false, reason: 'transition in progress' })
  })

  test('a run file this hydra cannot read ends its critic with an end record, and tells the thread and the owner, instead of ending it in silence', async () => {
    h = await createStartedHarness(review, { rounds: 2 })
    const id = h.run.id, critic = h.run.participants.get('critic')!, threadId = h.run.threadId
    writeFileSync(runFile(id), '{"v": 99, "from": "a later format"')   // damaged
    restartDaemon()
    bootRegistry()
    expect(registry.has(critic), 'the registry cannot tell whose it is, so it keeps it for resume to end in the open').toBe(true)
    h.reconnect('owner')
    await resumeRuns()
    expect(h.killedSessions).toContain(critic)
    expect(h.threadMessages.map(m => m.text).join('\n')).toContain('its saved state could not be read')
    expect(h.actorNotifications('owner').join('\n')).toContain('could not be read')
    expect(getRunByThread(threadId)).toBeUndefined()
    // Moved aside once its guests are handled, so no later boot ends unrelated guests for it.
    expect(existsSync(runFile(id))).toBe(false)
    expect(existsSync(`${runFile(id)}.bad`)).toBe(true)
    expect(hasUnreadableRunFiles()).toBe(false)
  })

  test('a cap that ran out while hydra was down is taken to its expiry with one message, not announced as going on first', async () => {
    h = await createStartedHarness(review, { rounds: 2 })
    const id = h.run.id, capMs = review.windowMs('critic_turn')! * TOTAL_PHASE_CAP_FACTOR
    writeFileSync(runFile(id), JSON.stringify({ ...readRun(id), phaseStartedAt: Date.now() - capMs - 1000 }))
    restartDaemon(); bootRegistry(); h.reconnect('critic'); h.reconnect('owner')
    const before = h.threadMessages.length
    await resumeRuns()
    await h.tick(10)
    const said = h.threadMessages.slice(before).map(m => m.text).join('\n')
    expect(said).not.toContain('hydra restarted')
    expect(getRunByThread(h.run.threadId)!.phase).toBe('subagent_review')
  })

  test('this build\'s own daemon with no run in progress is not mistaken for an older one: its real health reply lets a restart go on past a live guest', async () => {
    h = await createStartedHarness(review, { rounds: 2 })
    await h.cancel('cancelled by user')   // no run in progress; the critic\'s guest record may linger
    const dir = mkdtempSync(join(tmpdir(), 'rg-'))
    const sock = join(dir, 'd.sock')
    const server = createServer(c => c.on('data', async () => c.write(JSON.stringify(await handleCLIRequest({ type: 'cli', command: 'health', id: 'h', params: {} } as any)) + '\n')))
    await new Promise<void>(res => server.listen(sock, res))
    try {
      writeFileSync(join(dir, 'sessions.json'), JSON.stringify([{ sessionType: 'thread_guest', tmuxName: 'join-guest', threadId: 'T1' }]))
      expect(await restartRefusedBy('discord', sock, dir)).toBeUndefined()
    } finally { server.close(); rmSync(dir, { recursive: true, force: true }) }
  })

  test('ending a run at boot ends only sessions that are guests of that run\'s thread', async () => {
    h = await createStartedHarness(review, { rounds: 2 })
    const critic = h.run.participants.get('critic')!, owner = h.run.ownerSessionId
    registry.get(critic)!.threadId = 'another-thread'   // not a guest of this run's thread
    restartDaemon()
    registry.delete(owner)
    await resumeRuns()
    expect(h.killedSessions).not.toContain(critic)
  })
})
