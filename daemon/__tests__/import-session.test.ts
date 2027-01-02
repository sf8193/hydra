import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { handleImport, importDeps } from '../../app/import-session.js'
import { bindCliIdempotency, handleCLIRequest } from '../../app/cli-handler.js'
import * as lifecycle from '../../app/session-lifecycle.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { engines } from '../../sessions/engine-instances.js'
import { CLAUDE_CONFIG } from '../../infra/config.js'
import { getIdempotencyEntry } from '../../infra/idempotency.js'
import { _setHydraConfigForTesting, currentHydraConfig } from '../../infra/hydra-config.js'
import { removeSpecialist, setSpecialist } from '../../sessions/specialists.js'
import { on } from '../../infra/event-bus.js'
import { MAX_OPEN_ITEMS, type ThreadItem } from '../../shared/items.js'
import { MAX_WAITS_PER_THREAD } from '../../shared/waits.js'
import { EX_ALREADY_THERE, type CLIImportParams, type CLIRequestFor } from '../../shared/cli-protocol.js'
import type { SpawnOpts } from '../../sessions/registry.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'
import './arm-gate.js'
bindCliIdempotency()

const UUID = '11111111-2222-3333-4444-555555555555'
const openItems = (n: number): ThreadItem[] => Array.from({ length: n }, (_, i) => ({ key: `k${i}`, normKey: `k${i}`, on: { kind: 'me' }, text: '', rev: 1, createdAt: 1, updatedAt: 1, life: { state: 'open' } }))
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
      registry.set(sessionId, { sessionId, threadId, tmuxName, topic, createdAt: 1, lastActive: 1, listening: false, claudeSessionId: opts!.resumeFrom, adapter: engines.claude, ...(opts!.reuseWorktree && { worktree: opts!.reuseWorktree }) } as SessionInfo)
      threadRegistry.threads.set(threadId, { threadId, topic, respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0, sessionHistory: [] })
      restore.push(() => { registry.delete(sessionId); threadRegistry.threads.delete(threadId) })
      tmux.alive(tmuxName)
      return { sessionId, threadId, name: tmuxName, url: 'u' }
    },
    waitForBridge: async () => connects,
    killSession: async (info, _reason, opts) => { calls.kill.push(opts); registry.delete(info.sessionId); return { withdrawnItems: [] } },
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
      ['invalid holds', request({ holds: [{ id: 'h-1', dont: '', until: 'u', by: 'you', setAt: 1, setBy: 's' }] })],
      ['invalid waits', request({ waits: [{ id: 'w-1' } as never] })],
      ['too many waits', request({ waits: Array.from({ length: MAX_WAITS_PER_THREAD + 1 }, (_, i) => ({ id: `w-${i}`, at: 1, why: 'x', setAt: 1, setBy: 's' })) })],
      ['too many open items', request({ items: openItems(MAX_OPEN_ITEMS + 1) })],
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
    // A fork in its own worktree: launched outside it.
    const worktree = { repo: cwd, path: join(cwd, 'wt'), branch: 'wt/x' }
    mkdirSync(worktree.path)
    const made = { ...worktree, birthtimeMs: 1000 }
    const hold = { id: 'h-1', dont: 'merge yet', until: 'operator says yes', by: 'you' as const, setAt: 100, setBy: 'ember' }
    const res = await handleImport(request({ name: 'ember', description: 'D', topic: 'T', group: 'ops', fromPlatform: 'discord', formerThreadIds: [' 900 ', '800', '900'], holds: [hold], worktree, adoptedWorktrees: [made] }), deps)
    const data = res.data as { sessionId: string; threadId: string; name: string }
    expect(data).toMatchObject({ name: 'ember' })
    expect(calls.spawn[0]).toMatchObject({ resumeFrom: UUID, launchCwd: cwd, engine: 'claude', reuseName: 'ember', reuseWorktree: worktree, carryOver: { description: 'D', adoptedWorktrees: [made] } })
    expect(registry.get(data.sessionId)!.worktree).toEqual(worktree)
    expect(threadRegistry.get(data.threadId)).toMatchObject({ description: 'D', topic: 'T', formerThreadIds: ['900', '800'], holds: [hold] })
    expect(calls.groups).toEqual([[data.threadId, 'ops']])
    expect(calls.guesses).toEqual([])
    expect(sends).toHaveLength(1)
    expect(sends[0].meta.chat_id).toBe(data.threadId)
    expect(sends[0].content).toContain('moved from discord chat 900')
    expect(sends[0].content).toContain(`chat_id is now ${data.threadId}`)
  })

  test('keeps the waits it is sent, tells the session of them, and forgets that the old thread was told of one', async () => {
    const { deps } = fakeDeps()
    const wait = { id: 'w-1', at: Date.now() + 3_600_000, why: 'the build', note: 'read the log', setAt: 100, setBy: 'ember' }
    const { threadId } = (await handleImport(request({ waits: [{ ...wait, toldAt: 200 }] }), deps)).data as { threadId: string }
    expect(threadRegistry.get(threadId)!.waits).toEqual([wait])
    expect(sends[0].content).toContain('Waits already set on this thread')
    expect(sends[0].content).toContain('w-1')
  })

  // Guards: a moved session's asks left behind, two asks with one id, or an item that follows a thread of the other daemon.
  test('keeps the items it is sent, each ask under an id of its own here, and tells the session of them', async () => {
    const { deps } = fakeDeps(), asked: unknown[] = [], off = on('items:merge-asked', e => { asked.push(...e.asks) }, 'test')
    const item = { rev: 2, createdAt: 1, updatedAt: 1, life: { state: 'open' } } as const, pr = 'https://github.com/o/r/pull/7'
    const items: ThreadItem[] = [
      { ...item, key: 'PR', normKey: 'pr', text: 'Merge it', on: { kind: 'operator', ask: 'merge', askId: 'a-1', askedAt: 1, prUrl: pr, askedSha: 'x' } },
      { ...item, key: 'API', normKey: 'api', text: 'build', on: { kind: 'session', threadId: 'not here', name: 'kid' } },
    ]
    try {
      const { threadId } = (await handleImport(request({ items }), deps)).data as { threadId: string }
      const [merge, api] = threadRegistry.get(threadId)!.items!
      expect(merge).toEqual({ ...items[0]!, on: { ...items[0]!.on, askId: expect.stringMatching(/^a-[0-9a-f]{6}$/) } } as never)
      expect(api!.on).toEqual({ kind: 'outside', name: 'kid' })
      expect(asked).toEqual([{ askId: (merge!.on as { askId: string }).askId, rev: 2, prUrl: pr }])
      expect(sends[0].content).toContain('Open items on this thread')
    } finally { off() }
    expect(await handleImport(request({ items: [{ key: 'x' }] as never }), deps)).toMatchObject({ ok: false, error: expect.stringContaining('invalid items') })
  })

  test('an import that is rolled back never held the waits', async () => {
    const { deps } = fakeDeps()
    let held: unknown = 'not asked'
    deps.setChatGroup = () => { throw new Error('disk full') }
    deps.killSession = async info => { held = threadRegistry.get(info.threadId)!.waits; registry.delete(info.sessionId); return { withdrawnItems: [] } }
    expect((await handleImport(request({ group: 'ops', waits: [{ id: 'w-1', at: 1, why: 'x', setAt: 1, setBy: 's' }] }), deps)).ok).toBe(false)
    expect(held).toBeUndefined()
  })

  test('no group asked for is guessed; no former chat id is never stored as an empty one', async () => {
    const { deps, calls } = fakeDeps()
    const res = await handleImport(request({ formerThreadIds: ['  '] }), deps)
    const { threadId } = res.data as { threadId: string }
    expect(calls.guesses).toEqual([threadId])
    expect(calls.groups).toEqual([])
    expect(threadRegistry.get(threadId)!.formerThreadIds).toBeUndefined()
  })

  test('a group gone from hydra.toml while the session started rolls the import back', async () => {
    const { deps, calls } = fakeDeps()
    deps.setChatGroup = () => ({ status: 400, error: 'no group ops' })
    const res = await handleImport(request({ group: 'ops' }), deps)
    expect(res.ok).toBe(false)
    expect(res.error).toContain('no group ops; rolled back')
    expect(calls.kill).toHaveLength(1)
    // A session that is rolled back was never told to act in the new chat.
    expect(sends).toEqual([])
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
    expect(calls.kill).toEqual([{ ended: 'killed by hydra', skipWorktreeDestroy: true }])
    expect(getIdempotencyEntry(req.params.idempotencyKey!)!.status).toBe('failed')
    expect((await handleImport(req, fakeDeps().deps)).ok).toBe(true)
  })

  test('a failure after the spawn is rolled back the same way', async () => {
    const { deps, calls } = fakeDeps()
    deps.setChatGroup = () => { throw new Error('disk full') }
    const req = request({ group: 'ops' })
    expect((await handleImport(req, deps)).error).toBe('disk full; rolled back and left source untouched')
    expect(calls.kill).toHaveLength(1)
    expect(getIdempotencyEntry(req.params.idempotencyKey!)!.status).toBe('failed')
  })

  test('a repeat of an import that worked answers with that session and spawns no second one', async () => {
    const { deps, calls } = fakeDeps()
    const req = request({})
    const first = (await handleImport(req, deps)).data as object
    expect((await handleImport(req, deps)).data).toMatchObject({ ...first, url: undefined, alreadyImported: true })
    expect(calls.spawn).toHaveLength(1)
    // Another key for a conversation that runs here (a restart failed the first key): no second copy.
    const again = await handleImport(request({}), deps)
    expect(again.error).toContain('already runs here')
    expect(again.exitCode).toBe(EX_ALREADY_THERE)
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
    expect((await cli('health', {})).data).toMatchObject({ claudeConfigDir: CLAUDE_CONFIG, keepWorktree: true, movesWaits: true, movesItems: true, groups: ['ops'] })
  })

  test('kill with keepWorktree keeps every worktree, and is refused with destroy', async () => {
    const info = { sessionId: 'sess-keep', threadId: 'th-keep', tmuxName: 'keeper', topic: 't', createdAt: 1, lastActive: 1, listening: false, adapter: engines.claude } as SessionInfo
    registry.set(info.sessionId, info)
    const kill = spyOn(lifecycle, 'killSession').mockImplementation(async () => ({ withdrawnItems: [] }))
    restore.push(() => { kill.mockRestore(); registry.delete(info.sessionId) })
    expect((await cli('kill', { name: 'keeper', destroy: true, keepWorktree: true })).ok).toBe(false)
    expect(kill).not.toHaveBeenCalled()
    expect((await cli('kill', { name: 'keeper', keepWorktree: true })).data).toMatchObject({ killed: 'keeper', keptWorktree: true })
    expect(kill.mock.calls[0]![2]).toEqual({ ended: 'killed', skipWorktreeDestroy: true })
  })
})
