import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { handleImport, importDeps } from '../../app/import-session.js'
import { bindCliIdempotency, handleCLIRequest } from '../../app/cli-handler.js'
import * as lifecycle from '../../app/session-lifecycle.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { engines } from '../../sessions/engine-instances.js'
import { emit } from '../../infra/event-bus.js'
import { CLAUDE_CONFIG } from '../../infra/config.js'
import { getIdempotencyEntry } from '../../infra/idempotency.js'
import { _setHydraConfigForTesting, currentHydraConfig } from '../../infra/hydra-config.js'
import { removeSpecialist, setSpecialist } from '../../sessions/specialists.js'
import type { CLIImportParams, CLIRequestFor } from '../../shared/cli-protocol.js'
import type { SpawnOpts } from '../../sessions/registry.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'
import './arm-gate.js'
bindCliIdempotency()

const UUID = '11111111-2222-3333-4444-555555555555'
let tmux: FakeTmux, cwd: string, seq = 0, sends: any[] = [], restore: Array<() => void> = []

beforeEach(() => {
  tmux = withFakeTmux()
  mkdirSync(join(tmux.claudeDir, 'projects', 'p'), { recursive: true })
  writeFileSync(join(tmux.claudeDir, 'projects', 'p', `${UUID}.jsonl`), '{}\n')
  cwd = mkdtempSync(join(tmpdir(), 'import-'))
  sends = []
  const send = spyOn(transport, 'sendOrQueue').mockImplementation((sessionId, msg) => { sends.push({ sessionId, ...msg }) })
  _setHydraConfigForTesting({ ...currentHydraConfig(), groups: [{ id: 'ops', label: 'Ops' }] } as any)
  restore = [() => send.mockRestore()]
})

afterEach(() => {
  for (const undo of restore.splice(0)) undo()
  _setHydraConfigForTesting(undefined)
  tmux.restore()
  rmSync(cwd, { recursive: true, force: true })
})

const request = (params: CLIImportParams, caller?: unknown): CLIRequestFor<'import'> =>
  ({ type: 'cli', command: 'import', id: 'i', params: { idempotencyKey: `imp-${++seq}`, claudeSessionId: UUID, cwd, ...params }, ...(caller !== undefined && { caller }) })

/** Stands in for the spawn: it leaves the records the real one leaves. */
function fakeDeps(connects = true, name?: string) {
  const calls = { spawn: [] as SpawnOpts[], kill: [] as unknown[], groups: [] as unknown[], guesses: [] as string[] }
  const deps: typeof importDeps = {
    doSpawnSession: async (topic, _c, _m, opts) => {
      calls.spawn.push(opts!)
      const sessionId = `sess-imp-${++seq}`, threadId = `th-imp-${seq}`, tmuxName = name ?? opts!.reuseName ?? 'picked'
      registry.set(sessionId, { sessionId, threadId, tmuxName, topic, createdAt: 1, lastActive: 1, listening: false, claudeSessionId: opts!.resumeFrom, adapter: engines.claude } as SessionInfo)
      threadRegistry.threads.set(threadId, { threadId, topic, respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0, sessionHistory: [] })
      restore.push(() => { registry.delete(sessionId); threadRegistry.threads.delete(threadId) })
      tmux.alive(tmuxName)
      return { sessionId, threadId, name: tmuxName, url: 'u' }
    },
    waitForBridge: async () => connects,
    // As the real kill does: session:death, which marks the session's key completed.
    killSession: async (info, _reason, opts) => { calls.kill.push(opts); emit('session:death', { sessionId: info.sessionId } as any); registry.delete(info.sessionId) },
    setChatGroup: (thread, group) => { calls.groups.push([thread, group]); return undefined },
    guessGroup: async (_s, thread) => { calls.guesses.push(thread) },
  }
  return { deps, calls }
}

describe('import', () => {
  test('refuses before anything is spawned: a session caller, or anything the spawn could not resume', async () => {
    const { deps, calls } = fakeDeps()
    const cases: Array<[string, CLIRequestFor<'import'>]> = [
      ['operator', request({}, { inSession: true })],
      ['no transcript', request({ claudeSessionId: '99999999-0000-0000-0000-000000000000' })],
      ['does not exist', request({ cwd: join(cwd, 'gone') })],
      ['no group nope', request({ group: 'nope' })],
      ['Unknown model', request({ model: 'wat' })],
      ['cannot resume a Claude conversation', request({ model: 'gpt-5' })],
      ['worktree', request({ worktree: { repo: cwd, path: join(cwd, 'gone'), branch: 'b' } })],
    ]
    for (const [error, req] of cases) {
      const res = await handleImport(req, deps)
      expect(res.ok, error).toBe(false)
      expect(res.error, error).toContain(error)
      expect(getIdempotencyEntry(req.params.idempotencyKey!), error).toBeUndefined()
    }
    expect(calls.spawn).toEqual([])
  })

  test('resumes in a new thread with what the source knew, and tells the session its new chat id', async () => {
    const { deps, calls } = fakeDeps()
    const worktree = { repo: cwd, path: cwd, branch: 'wt/x' }
    const res = await handleImport(request({ name: 'ember', description: 'D', topic: 'T', group: 'ops', fromPlatform: 'discord', fromThreadId: ' 900 ', worktree, adoptedWorktrees: [worktree] }), deps)
    const data = res.data as { sessionId: string; threadId: string; name: string }
    expect(data).toMatchObject({ name: 'ember' })
    expect(calls.spawn[0]).toMatchObject({ resumeFrom: UUID, launchCwd: cwd, engine: 'claude', reuseName: 'ember', reuseWorktree: worktree, carryOver: { description: 'D', adoptedWorktrees: [{ ...worktree, birthtimeMs: statSync(cwd).birthtimeMs }] } })
    expect(threadRegistry.get(data.threadId)).toMatchObject({ description: 'D', topic: 'T', formerThreadIds: ['900'] })
    expect(calls.groups).toEqual([[data.threadId, 'ops']])
    expect(calls.guesses).toEqual([])
    expect(sends).toHaveLength(1)
    expect(sends[0].meta.chat_id).toBe(data.threadId)
    expect(sends[0].content).toContain('moved from discord chat 900')
    expect(sends[0].content).toContain(`chat_id is now ${data.threadId}`)
  })

  test('no group asked for is guessed; no former chat id is never stored as an empty one', async () => {
    const { deps, calls } = fakeDeps()
    const res = await handleImport(request({ fromThreadId: '  ' }), deps)
    const { threadId } = res.data as { threadId: string }
    expect(calls.guesses).toEqual([threadId])
    expect(calls.groups).toEqual([])
    expect(threadRegistry.get(threadId)!.formerThreadIds).toBeUndefined()
  })

  test('a specialist\'s name is not reused, and the answer says the session was renamed', async () => {
    setSpecialist('ops', {} as any)
    restore.push(() => { removeSpecialist('ops') })
    const { deps, calls } = fakeDeps()
    const res = await handleImport(request({ name: 'ops' }), deps)
    expect(calls.spawn[0]!.reuseName).toBeUndefined()
    expect(res.data).toMatchObject({ name: 'picked', renamedFrom: 'ops' })
  })

  test('a bridge that never connects is rolled back with its files kept, and the same key may try again', async () => {
    const { deps, calls } = fakeDeps(false)
    const req = request({})
    const res = await handleImport(req, deps)
    expect(res.ok).toBe(false)
    expect(res.error).toContain('rolled back')
    expect(calls.kill).toEqual([{ skipWorktreeDestroy: true, keepScratch: true, keepMade: true, silent: true }])
    expect(getIdempotencyEntry(req.params.idempotencyKey!)!.status).toBe('failed')
    expect((await handleImport(req, fakeDeps().deps)).ok).toBe(true)
  })

  test('a repeat of an import that worked answers with that session and spawns no second one', async () => {
    const { deps, calls } = fakeDeps()
    const req = request({})
    const first = (await handleImport(req, deps)).data as object
    expect((await handleImport(req, deps)).data).toMatchObject({ ...first, url: undefined, alreadyImported: true })
    expect(calls.spawn).toHaveLength(1)
    // The same key for another conversation is not that import: answering ok would make the CLI stop the wrong source.
    writeFileSync(join(tmux.claudeDir, 'projects', 'p', 'other.jsonl'), '{}\n')
    const other = await handleImport({ ...req, params: { ...req.params, claudeSessionId: 'other' } }, deps)
    expect(other).toMatchObject({ ok: false, exitCode: 2 })
  })
})

describe('what `hydra move` asks of the source daemon', () => {
  const cli = (command: string, params: Record<string, unknown>) => handleCLIRequest({ type: 'cli', command, id: 'c', params })

  test('health names the config dir and says kill can keep a worktree', async () => {
    expect((await cli('health', {})).data).toMatchObject({ claudeConfigDir: CLAUDE_CONFIG, keepWorktree: true })
  })

  test('kill with keepWorktree keeps every worktree, and is refused with destroy', async () => {
    const info = { sessionId: 'sess-keep', threadId: 'th-keep', tmuxName: 'keeper', topic: 't', createdAt: 1, lastActive: 1, listening: false, adapter: engines.claude } as SessionInfo
    registry.set(info.sessionId, info)
    const kill = spyOn(lifecycle, 'killSession').mockImplementation(async () => {})
    restore.push(() => { kill.mockRestore(); registry.delete(info.sessionId) })
    expect((await cli('kill', { name: 'keeper', destroy: true, keepWorktree: true })).ok).toBe(false)
    expect(kill).not.toHaveBeenCalled()
    expect((await cli('kill', { name: 'keeper', keepWorktree: true })).data).toMatchObject({ killed: 'keeper', keptWorktree: true })
    expect(kill.mock.calls[0]![2]).toEqual({ ended: 'killed', skipWorktreeDestroy: true, keepScratch: true, keepMade: true })
  })
})
