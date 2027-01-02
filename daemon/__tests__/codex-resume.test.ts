// `resume` for Codex (B8 / R16): tier 1 must resume the ORIGINAL Codex thread in
// its ORIGINAL CODEX_HOME via `connectAndResume` — never start a fresh thread and
// then announce "full context restored". Two layers:
//   1. the adapter's launch, with a fake engine + fake process helpers;
//   2. handleResumeIntercept end to end, with fake engine adapters, pinning the
//      Codex and Claude cascades.

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, spyOn } from 'bun:test'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import * as worktreeManager from '../../infra/worktree-manager.js'
import { CodexEngineAdapter } from '../../engines/codex-engine-adapter.js'
import { codexHomeDir } from '../../engines/codex-engine-adapter.js'
import { codexStateDir, codexStateFile } from '../../engines/codex-session.js'
import { withFakeTmux } from './fake-tmux.js'
import { engines } from '../../sessions/engine-instances.js'
import { handleResumeIntercept, handleRespawnIntercept } from '../../app/commands/thread.js'
import { reviveThread } from '../../app/recovery.js'
import * as sessionReachability from '../../sessions/session-reachability.js'
import { hosts } from '../../infra/host/pool.js'
import { registry, threadRegistry } from '../../sessions/registry.js'
import type { SessionInfo, ThreadMetadata } from '../../sessions/registry.js'
import { gateway } from '../../infra/config.js'
import { transport } from '../../sessions/bridge-transport.js'
import type { LaunchInput } from '../../engines/engine-adapter.js'
import type { InboundMessage } from '../../gateways/gateway.js'
import { codexAdapter } from './codex-adapter.js'
import { LOCAL_HOST } from '../../shared/host-protocol.js'


// ---------------------------------------------------------------------------
// 1. Adapter launch
// ---------------------------------------------------------------------------

function fakeInstaller() {
  const calls: string[] = []
  return {
    calls,
    install: (homeDir: string, sid: string) => { calls.push(`install ${homeDir} ${sid}`) },
  }
}

const baseInput = { sessionId: 'new-sid', tmuxName: 'newname', host: LOCAL_HOST, cwd: '/tmp', originalCwd: '/tmp', model: 'gpt', prompt: 'P0' }

describe('CodexEngineAdapter.launch', () => {
  test('resumeSession: reads threadId and homeName from prior hook state, places resume <id> before flags, exports HYDRA_CODEX_HOME_NAME, and refuses live or other owners', async () => {
    const fake = withFakeTmux()
    const installer = fakeInstaller()
    const priorSid = 'prior-cx-s1'
    mkdirSync(codexStateDir(), { recursive: true, mode: 0o700 })
    writeFileSync(codexStateFile(priorSid), JSON.stringify({
      threadId: 'T-hook-orig',
      homeName: 'oldhome',
      transcriptPath: '/symlinked/root/rollout-1-T-hook-orig.jsonl',
      live: 'idle',
    }))
    try {
      // Simulate codex writing its first hook event right after start (launch clears any stale file before starting).
      let toolServerOnItems: boolean | undefined
      const hookWriter = {
        install: (homeDir: string, sid: string, _name: string, _plan: boolean, itemsApi?: boolean) => {
          toolServerOnItems = itemsApi
          installer.install(homeDir, sid)
          setTimeout(() => writeFileSync(codexStateFile(sid), JSON.stringify({ threadId: 'T-hook-orig', homeName: 'oldhome', transcriptPath: '/tmp/r.jsonl', live: 'idle' })), 5)
        },
      }
      const adapter = codexAdapter(undefined, hookWriter)
      fake.alive(baseInput.tmuxName)
      const r = await adapter.launch({ ...baseInput, continuation: { kind: 'resume-session', fromSessionId: priorSid }, itemsApi: true })
      const cmd = fake.calls().findLast(c => c.startsWith('new-session'))!
      expect(installer.calls).toEqual([`install ${codexHomeDir('oldhome')} new-sid`])
      expect(cmd).toContain(`export CODEX_HOME='${codexHomeDir('oldhome')}'`)
      expect(cmd).toContain(`export HYDRA_CODEX_HOME_NAME='oldhome'`)
      expect([toolServerOnItems, cmd.includes('export HYDRA_V5_API=1')]).toEqual([true, true])
      expect(cmd).toContain(`codex resume 'T-hook-orig' -m 'gpt'`)
      expect(cmd).toContain('--dangerously-bypass-approvals-and-sandbox')
      expect(cmd).toContain('--dangerously-bypass-hook-trust')
      expect(cmd).toContain('--no-daemon')
      expect(r.identity.codexThreadId).toBeUndefined()
      expect(r.identity.codexHomeName).toBe('oldhome')

      // Another owner refuses.
      const ownerRec = { sessionId: 'other-owner', engine: 'codex', tmuxName: 'oldhome' } as SessionInfo
      const busyAdapter = new CodexEngineAdapter({} as any, {} as any, { values: () => [ownerRec].values(), get: () => undefined }, installer)
      await expect(busyAdapter.launch({ ...baseInput, continuation: { kind: 'resume-session', fromSessionId: priorSid } }))
        .rejects.toThrow('codex home oldhome is owned by oldhome')

      // Resuming a still-live self (no deadAt) into another thread also refuses (S13).
      const liveSelf = { sessionId: priorSid, engine: 'codex', tmuxName: 'oldhome' } as SessionInfo
      const selfBusy = new CodexEngineAdapter({} as any, {} as any, { values: () => [liveSelf].values(), get: () => undefined }, installer)
      await expect(selfBusy.launch({ ...baseInput, continuation: { kind: 'resume-session', fromSessionId: priorSid } }))
        .rejects.toThrow('codex home oldhome is owned by oldhome')
    } finally {
      rmSync(codexStateFile(priorSid), { force: true })
      rmSync(codexStateFile(baseInput.sessionId), { force: true })
      fake.restore()
    }
  })

  test('resumeSession throws when the pane exits before reporting its first hook event or opens a different thread', async () => {
    const fake = withFakeTmux()
    const installer = fakeInstaller()
    const priorSid = 'prior-cx-die'
    mkdirSync(codexStateDir(), { recursive: true, mode: 0o700 })
    writeFileSync(codexStateFile(priorSid), JSON.stringify({ threadId: 'T-dead', homeName: 'oldhome', transcriptPath: '/tmp/r.jsonl', live: 'idle' }))
    try {
      fake.dead(baseInput.tmuxName)
      const adapter = new CodexEngineAdapter({ liveness: () => 'dead' } as any, {} as any, { values: () => [].values(), get: () => undefined }, installer, { pollMs: 1 })
      await expect(adapter.launch({ ...baseInput, continuation: { kind: 'resume-session', fromSessionId: priorSid } }))
        .rejects.toThrow('exited before reporting a session')

      fake.alive(baseInput.tmuxName)
      const wrongThread = new CodexEngineAdapter({ liveness: () => 'alive' } as any, {} as any, { values: () => [].values(), get: () => undefined }, {
        install: (_h, sid) => {
          setTimeout(() => writeFileSync(codexStateFile(sid), JSON.stringify({ threadId: 'T-other', homeName: 'oldhome', transcriptPath: '/tmp/r.jsonl', live: 'idle' })), 5)
        },
      }, { pollMs: 1 })
      await expect(wrongThread.launch({ ...baseInput, continuation: { kind: 'resume-session', fromSessionId: priorSid } }))
        .rejects.toThrow('opened thread T-other instead of T-dead')
    } finally {
      rmSync(codexStateFile(priorSid), { force: true })
      rmSync(codexStateFile(baseInput.sessionId), { force: true })
      fake.restore()
    }
  })

  test('plain spawn launches in its own home with no resume subcommand', async () => {
    const fake = withFakeTmux()
    const installer = fakeInstaller()
    try {
      const adapter = codexAdapter(undefined, installer)
      const r = await adapter.launch(baseInput)
      const cmd = fake.calls().findLast(c => c.startsWith('new-session'))!
      expect(installer.calls).toEqual([`install ${codexHomeDir('newname')} new-sid`])
      expect(cmd).toContain(`export CODEX_HOME='${codexHomeDir('newname')}'`)
      expect(cmd).not.toContain('codex resume')
      expect('codexHomeName' in r.identity).toBe(false)
    } finally { fake.restore() }
  })
})

// ---------------------------------------------------------------------------
// 2. handleResumeIntercept
// ---------------------------------------------------------------------------

const THREAD = 'thread-r16'
const PARENT = 'parent-r16'
let seq = 0
const seeded = new Set<string>()
let sent: string[] = []
let launches: Array<{ provider: string; input: LaunchInput }> = []
let stops: Array<{ tmuxName: string; home?: string }> = []
let pickedDuringLaunch: string | undefined
let failCodexResume = false
let failClaudeResume = false
let claudeLearnsNoId = false
const connected = new Set<string>()

const orig: Record<string, any> = {}

function fakeAdapter(provider: 'claude' | 'codex' | 'omp') {
  return {
    provider,
    launch: async (input: LaunchInput) => {
      launches.push({ provider, input })
      // Inside the kill→launch→persist window: the dead record is gone, the new one not yet set.
      pickedDuringLaunch = registry.pickSessionName()
      const cont = input.continuation
      if (provider === 'codex' && cont?.kind === 'resume-session' && failCodexResume) throw new Error('no rollout found for thread id (code -32600)')
      if (provider === 'claude' && cont?.kind === 'resume-claude' && failClaudeResume) throw new Error('resume failed')
      connected.add(input.sessionId)
      if (provider === 'codex') {
        return {
          provider, model: 'gpt',
          identity: {
            codexThreadId: cont?.kind === 'resume-codex' ? cont.threadId : (cont?.kind === 'fork-codex' ? 'forked-thread' : 'fresh-thread'),
            ...(cont?.kind === 'resume-codex' ? { codexHomeName: cont.homeName } : {}),
          },
        }
      }
      if (provider === 'omp') return { provider, model: 'omp-x', identity: {} }
      return { provider, model: 'claude-x', identity: claudeLearnsNoId ? {} : { claudeSessionId: cont?.kind === 'resume-claude' ? cont.claudeSessionId : 'new-claude' } }
    },
    stop: async (info: SessionInfo) => {
      stops.push({ tmuxName: info.tmuxName, home: info.codexHomeName })
      return { status: 'stopped' }
    },
    liveness: () => 'dead',
    surface: () => null,
    recoveryPlan: (s: any, o: any) => orig[provider].recoveryPlan(s, o),
    resumeHome: (r: any) => orig[provider].resumeHome?.(r),
    preflight: (p: any) => orig[provider].preflight?.(p),
  }
}

beforeAll(() => {
  orig.codex = engines.codex
  orig.claude = engines.claude
  orig.omp = engines.omp
  orig.send = gateway.send
  orig.react = gateway.react
  orig.edit = gateway.edit
  orig.fetchChannel = gateway.fetchChannel
  orig.getThreadUrl = gateway.getThreadUrl
  orig.has = transport.has
  orig.sendOrQueue = transport.sendOrQueue
  orig.persist = registry.persist
  orig.tpersist = threadRegistry.persist
  orig.spawnCwd = process.env.SPAWN_CWD
  engines.codex = fakeAdapter('codex') as any
  engines.claude = fakeAdapter('claude') as any
  engines.omp = fakeAdapter('omp') as any
  ;(gateway as any).send = async (c: string, text: string) => { sent.push(text); return { id: `m${sent.length}`, channelId: c } }
  ;(gateway as any).react = async () => {}
  ;(gateway as any).edit = async () => {}
  ;(gateway as any).fetchChannel = async () => ({ isThread: true, isDM: false, parentId: PARENT })
  ;(gateway as any).getThreadUrl = async () => 'https://x/thread'
  ;(transport as any).has = (id: string) => connected.has(id)
  ;(transport as any).sendOrQueue = () => {}
  ;(registry as any).persist = () => {}
  ;(threadRegistry as any).persist = () => {}
  process.env.SPAWN_CWD = process.cwd()
})

afterAll(() => {
  engines.codex = orig.codex
  engines.claude = orig.claude
  engines.omp = orig.omp
  ;(gateway as any).send = orig.send
  ;(gateway as any).react = orig.react
  ;(gateway as any).edit = orig.edit
  ;(gateway as any).fetchChannel = orig.fetchChannel
  ;(gateway as any).getThreadUrl = orig.getThreadUrl
  ;(transport as any).has = orig.has
  ;(transport as any).sendOrQueue = orig.sendOrQueue
  ;(registry as any).persist = orig.persist
  ;(threadRegistry as any).persist = orig.tpersist
  if (orig.spawnCwd === undefined) delete process.env.SPAWN_CWD
  else process.env.SPAWN_CWD = orig.spawnCwd
})

let origStderr: typeof process.stderr.write
beforeEach(() => {
  origStderr = process.stderr.write
  process.stderr.write = (() => true) as any
  sent = []; launches = []; stops = []; pickedDuringLaunch = undefined
  failCodexResume = false; failClaudeResume = false; claudeLearnsNoId = false
})

afterEach(() => {
  for (const s of [...registry.values()]) if (s.threadId === THREAD || seeded.has(s.sessionId)) registry.delete(s.sessionId)
  seeded.clear()
  registry.deleteThread(THREAD)
  threadRegistry.threads.delete(THREAD)
  process.stderr.write = origStderr
})

function msg(): InboundMessage {
  return {
    id: `msg-r16-${seq}`, channelId: THREAD, authorId: 'u1', authorUsername: 'op',
    content: 'resume', isDM: false, isThread: true, isBot: false, byHand: true,
    parentChannelId: PARENT, hasExistingThread: false, existingThreadId: null,
    referenceMessageId: null, effectiveThreadId: THREAD, attachments: [], createdAt: new Date(),
  }
}

/** A dead record owning THREAD, plus its history entry. Names never exist in tmux. */
function seedDead(engine: 'claude' | 'codex' | 'omp', extra: Partial<SessionInfo> = {}): SessionInfo {
  const n = ++seq
  const info: SessionInfo = {
    sessionId: `sess-r16-${n}`, topic: 'topic', threadId: THREAD, createdAt: Date.now() - 1e6, lastActive: Date.now(),
    tmuxName: `r16dead${n}`, listening: false, engine, sessionType: 'thread_owner', anchorChannelId: PARENT,
    deadAt: Date.now(), adapter: engines[engine],
    ...(engine === 'codex' ? { codexThreadId: `T-${n}` } : engine === 'claude' ? { claudeSessionId: `C-${n}` } : {}),
    ...extra,
  } as SessionInfo
  registry.set(info.sessionId, info)
  registry.setThread(THREAD, info.sessionId)
  seeded.add(info.sessionId)
  if (engine === 'codex') {
    mkdirSync(codexStateDir(), { recursive: true, mode: 0o700 })
    writeFileSync(codexStateFile(info.sessionId), JSON.stringify({
      threadId: `T-${n}`,
      homeName: info.codexHomeName ?? info.tmuxName,
      transcriptPath: '/tmp/r.jsonl',
      live: 'idle',
    }))
  }
  threadRegistry.recordSpawn(THREAD, { topic: 'topic', respawnCount: 0, sessionId: info.sessionId, tmuxName: info.tmuxName, originType: 'spawn', model: 'm', claudeSessionId: info.claudeSessionId } as any)
  return info
}

/** The pane an earlier resume left running, kept on THREAD's record. */
function withPane(rec: SessionInfo, pane: NonNullable<ThreadMetadata['unstoppedPane']>): SessionInfo {
  threadRegistry.get(THREAD)!.unstoppedPane = pane
  return rec
}

const announced = () => sent.find(s => s.includes('resumed') || s.includes('respawned')) ?? ''

describe('handleResumeIntercept — Codex', () => {
  afterEach(() => { for (const id of seeded) rmSync(codexStateFile(id), { force: true }) })

  test('tier 1 resumes by sessionId via hook state and says so', async () => {
    const dead = seedDead('codex', { codexHomeName: 'r16home' })
    await handleResumeIntercept(msg())

    expect(launches).toHaveLength(1)
    expect(launches[0].input.continuation).toEqual({ kind: 'resume-session', fromSessionId: dead.sessionId })
    expect(announced()).toContain('resumed — full context restored')
    expect(registry.reservedNames.has('r16home')).toBe(false) // reservation released
  })

  test('two concurrent resumes of the same thread launch once; the thread lock refuses the second', async () => {
    seedDead('codex', { codexHomeName: 'r16race' })
    await Promise.all([handleResumeIntercept(msg()), handleResumeIntercept(msg())])
    expect(launches).toHaveLength(1)
    expect(sent.some(s => s.includes('A recovery of this thread is already in progress'))).toBe(true)
    expect(registry.reservedNames.has('r16race')).toBe(false)
  })

  test('home defaults to the dead tmuxName when no codexHomeName was recorded', async () => {
    const dead = seedDead('codex')
    await handleResumeIntercept(msg())
    expect(launches[0].input.continuation).toEqual({ kind: 'resume-session', fromSessionId: dead.sessionId })
  })

  test('tier 1 failure falls to respawn (fork is null) and never claims full context', async () => {
    failCodexResume = true
    seedDead('codex', { codexHomeName: 'r16home' })
    await handleResumeIntercept(msg())

    expect(launches.map(l => l.input.continuation?.kind === 'resume-session' ? 'resume' : 'fresh')).toEqual(['resume', 'fresh'])
    expect(announced()).not.toContain('full context restored')
    expect(registry.reservedNames.has('r16home')).toBe(false)
  })

  test('refuses to resume into a home another session owns', async () => {
    const other = { sessionId: 'sess-r16-other', topic: 't', threadId: 'other-thread', createdAt: Date.now(), lastActive: Date.now(),
      tmuxName: 'r16owner', listening: false, engine: 'codex', adapter: engines.codex, sessionType: 'thread_owner', codexThreadId: 'T-other' } as SessionInfo
    registry.set(other.sessionId, other)
    seeded.add(other.sessionId)
    seedDead('codex', { codexHomeName: 'r16owner' })

    await handleResumeIntercept(msg())

    // The owner-guard throws before launch, so tier 1 never reaches the adapter.
    expect(launches.some(l => l.input.continuation?.kind === 'resume-session')).toBe(false)
    expect(stops.map(s => s.home ?? s.tmuxName)).toContain('r16owner')
    expect(announced()).not.toContain('full context restored')
  })

  test('the home stays reserved across the kill→persist window', async () => {
    const next = registry.pickSessionName() // the name a concurrent spawn would take
    const dead = seedDead('codex', { codexHomeName: next })
    await handleResumeIntercept(msg())
    expect(launches[0].input.continuation).toEqual({ kind: 'resume-session', fromSessionId: dead.sessionId })
    expect(pickedDuringLaunch).toBeDefined()
    expect(pickedDuringLaunch).not.toBe(next)
  })

  test('a resumed session reserves its adopted home against new spawns', () => {
    const next = registry.pickSessionName()
    seedDead('codex', { codexHomeName: next, deadAt: undefined })
    expect(registry.pickSessionName()).not.toBe(next)
  })

  test('resume shows PolicyRefusal reason when codex lacks --no-daemon instead of generic all recovery methods failed', async () => {
    const fake = withFakeTmux()
    const dead = seedDead('codex', { codexHomeName: 'r16cli' })
    const dir = join(tmpdir(), `codex-old-${++seq}`)
    mkdirSync(dir, { recursive: true })
    const bin = join(dir, 'codex')
    writeFileSync(bin, '#!/bin/sh\necho "usage: codex"\n', { mode: 0o755 })
    const prevBin = process.env.HYDRA_CODEX_BIN
    process.env.HYDRA_CODEX_BIN = bin
    try {
      const err = await handleResumeIntercept(msg())
      expect(launches).toHaveLength(0)
      expect(err).toContain('does not support --no-daemon')
      expect(sent.join('\n')).toContain('does not support --no-daemon')
    } finally {
      if (prevBin === undefined) delete process.env.HYDRA_CODEX_BIN
      else process.env.HYDRA_CODEX_BIN = prevBin
      rmSync(dir, { recursive: true, force: true })
      rmSync(codexStateFile(dead.sessionId), { force: true })
      fake.restore()
    }
  })

  test('revive leaves a live orphan intact when local codex preflight fails (deterministic and transient)', async () => {
    const fake = withFakeTmux()
    const orphan = seedDead('codex', { codexHomeName: 'r16orph', deadAt: undefined })
    const dir = join(tmpdir(), `codex-orph-${++seq}`)
    mkdirSync(dir, { recursive: true })
    const bin = join(dir, 'codex')
    const prevBin = process.env.HYDRA_CODEX_BIN
    process.env.HYDRA_CODEX_BIN = bin
    let beforeTearDownCalled = false
    try {
      // Deterministic missing --no-daemon: refused, orphan kept, beforeTearDown not called.
      writeFileSync(bin, '#!/bin/sh\necho "usage: codex"\n', { mode: 0o755 })
      const out1 = await reviveThread({
        thread: threadRegistry.get(THREAD)!,
        orphan: { info: orphan, reason: 'stale' },
        backoffKey: `bk-det-${seq}`,
        beforeTearDown: async () => { beforeTearDownCalled = true; return undefined },
      })
      expect(out1.ok).toBe(false)
      if (!out1.ok) {
        expect(out1.failure.kind).toBe('preflight')
        if (out1.failure.kind === 'preflight') {
          expect(out1.failure.transient).toBe(false)
          expect(out1.failure.backoff).toBeUndefined()
        }
        expect(out1.failure.reason).toContain('does not support --no-daemon')
      }
      expect(beforeTearDownCalled).toBe(false)
      expect(registry.get(orphan.sessionId)?.deadAt).toBeUndefined()
      expect(launches).toHaveLength(0)

      // Transient --help crash: not marked refused, orphan still kept, backoff recorded when backoffKey is set.
      writeFileSync(bin, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      const { utimesSync } = await import('fs')
      const later = new Date(Date.now() + 2_000)
      utimesSync(bin, later, later)
      const out2 = await reviveThread({
        thread: threadRegistry.get(THREAD)!,
        orphan: { info: orphan, reason: 'stale' },
        backoffKey: `bk-orph-${seq}`,
        beforeTearDown: async () => { beforeTearDownCalled = true; return undefined },
      })
      expect(out2.ok).toBe(false)
      if (!out2.ok) {
        expect(out2.failure.kind).toBe('preflight')
        if (out2.failure.kind === 'preflight') {
          expect(out2.failure.transient).toBe(true)
          expect(out2.failure.backoff).toBeDefined()
        }
        expect(out2.failure.reason).toContain('exited 1')
      }
      expect(beforeTearDownCalled).toBe(false)
      expect(registry.get(orphan.sessionId)?.deadAt).toBeUndefined()
    } finally {
      if (prevBin === undefined) delete process.env.HYDRA_CODEX_BIN
      else process.env.HYDRA_CODEX_BIN = prevBin
      rmSync(dir, { recursive: true, force: true })
      rmSync(codexStateFile(orphan.sessionId), { force: true })
      fake.restore()
    }
  })

  test('resume and respawn surface transient preflight reason when live orphan stays intact', async () => {
    const fake = withFakeTmux()
    const orphan = seedDead('codex', { codexHomeName: 'r16tr', deadAt: undefined })
    const dir = join(tmpdir(), `codex-tr-${++seq}`)
    mkdirSync(dir, { recursive: true })
    const bin = join(dir, 'codex')
    writeFileSync(bin, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const prevBin = process.env.HYDRA_CODEX_BIN
    process.env.HYDRA_CODEX_BIN = bin
    const occSpy = spyOn(sessionReachability, 'occupancy').mockReturnValue('orphaned')
    try {
      sent = []
      const resumeErr = await handleResumeIntercept(msg())
      expect(resumeErr).toContain('exited 1')
      expect(sent.join('\n')).toContain('exited 1')
      expect(registry.get(orphan.sessionId)?.deadAt).toBeUndefined()

      sent = []
      await handleRespawnIntercept(msg())
      expect(sent.join('\n')).toContain('exited 1')
      expect(registry.get(orphan.sessionId)?.deadAt).toBeUndefined()
    } finally {
      occSpy.mockRestore()
      if (prevBin === undefined) delete process.env.HYDRA_CODEX_BIN
      else process.env.HYDRA_CODEX_BIN = prevBin
      rmSync(dir, { recursive: true, force: true })
      rmSync(codexStateFile(orphan.sessionId), { force: true })
      fake.restore()
    }
  })

  test('reviveThread preserves late-discovered claudeSessionId from orphan teardown', async () => {
    const fake = withFakeTmux()
    const orphan = seedDead('claude', { claudeSessionId: undefined, deadAt: undefined })
    const origStop = engines.claude.stop
    engines.claude.stop = async (info: SessionInfo) => {
      info.claudeSessionId = 'C-late-discovered'
      return { status: 'stopped' }
    }
    const { _setRecoveryDeps } = await import('../../app/recovery.js')
    let resumedId: string | undefined
    _setRecoveryDeps({
      tryResume: async (opts: any) => {
        resumedId = opts.claudeSessionId
        return { sessionId: 'new-c', name: orphan.tmuxName, threadId: THREAD, threadUrl: 'https://x/t' } as any
      },
    })
    try {
      const out = await reviveThread({ thread: threadRegistry.get(THREAD)!, orphan: { info: orphan, reason: 'stale' } })
      expect(out.ok).toBe(true)
      expect(resumedId).toBe('C-late-discovered')
    } finally {
      _setRecoveryDeps({})
      engines.claude.stop = origStop
      fake.restore()
    }
  })

  test('reviveThread checks remote host eligibility via hostEngineRefusal before tearing down a remote orphan', async () => {
    const fake = withFakeTmux()
    const orphan = seedDead('codex', { codexHomeName: 'r16rem', deadAt: undefined, host: 'mini' as any })
    const nameSpy = spyOn(hosts, 'nameOf').mockReturnValue('mini' as any)
    let beforeTearDownCalled = false
    try {
      const out = await reviveThread({
        thread: threadRegistry.get(THREAD)!,
        orphan: { info: orphan, reason: 'stale' },
        engine: 'codex',
        beforeTearDown: async () => { beforeTearDownCalled = true; return undefined },
      })
      expect(out.ok).toBe(false)
      if (!out.ok) {
        expect(out.failure.kind).toBe('preflight')
        if (out.failure.kind === 'preflight') expect(out.failure.transient).toBe(false)
        expect(out.failure.reason).toContain('runs only on local')
      }
      expect(beforeTearDownCalled).toBe(false)
      expect(registry.get(orphan.sessionId)?.deadAt).toBeUndefined()
    } finally {
      nameSpy.mockRestore()
      rmSync(codexStateFile(orphan.sessionId), { force: true })
      fake.restore()
    }
  })

  test('UnconfirmedStopError halts cascade, reports unstopped-pane, and surfaces warning in resumeThread', async () => {
    const fake = withFakeTmux()
    const dead = seedDead('codex', { codexHomeName: 'r16stop' })
    const { UnconfirmedStopError } = await import('../../engines/engine-adapter.js')
    const savedLaunch = engines.codex.launch
    const attempted: Array<LaunchInput['continuation']> = []
    engines.codex.launch = async (input: LaunchInput) => {
      attempted.push(input.continuation)
      throw new UnconfirmedStopError('codex resume timed out (stop unconfirmed: tmux session is still running)', { tmuxName: input.tmuxName })
    }
    try {
      const out = await reviveThread({ thread: threadRegistry.get(THREAD)!, dead })
      expect(out.ok).toBe(false)
      expect(attempted).toStrictEqual([{ kind: 'resume-session', fromSessionId: dead.sessionId }])
      if (!out.ok) {
        expect(out.failure.kind).toBe('unstopped-pane')
        if (out.failure.kind === 'unstopped-pane') {
          expect(out.failure.fresh).toBe(true)
          expect(out.failure.tornDown).toBe(false)
        }
        expect(out.failure.reason).toContain('stop unconfirmed')
        expect(out.failure.reason).toContain("tmux kill-session -t '=")
      }
      sent = []
      const err = await handleResumeIntercept(msg())
      expect(err).toContain('stop unconfirmed')
      expect(sent.join('\n')).toContain('stop unconfirmed')
    } finally {
      engines.codex.launch = savedLaunch
      rmSync(codexStateFile(dead.sessionId), { force: true })
      fake.restore()
    }
  })

  /**
   * The real adapter, whose resumes never report a session (the pane runs, its hook never writes) unless `reports` says so; every pane it
   * starts is alive in the fake tmux until the test marks it dead. `started` lists the panes in the order they were started.
   */
  function unconfirmedResumes(fake: ReturnType<typeof withFakeTmux>) {
    const real = new CodexEngineAdapter(
      { liveness: () => 'alive' } as any, {} as any, registry, { install: () => {} }, { pollMs: 1, resumeStartMs: 5 },
    )
    const started: string[] = []
    const state = { reports: false }
    const saved = { launch: engines.codex.launch, plan: engines.codex.recoveryPlan }
    engines.codex.recoveryPlan = (src: any) => real.recoveryPlan(src)
    engines.codex.launch = async (input: LaunchInput) => {
      started.push(input.tmuxName)
      fake.alive(input.tmuxName)
      if (state.reports) {
        const prior = JSON.parse(readFileSync(codexStateFile((input.continuation as any).fromSessionId), 'utf8'))
        setTimeout(() => writeFileSync(codexStateFile(input.sessionId), JSON.stringify(prior)), 1)
      }
      const r = await real.launch(input)
      connected.add(input.sessionId)
      return r
    }
    return { started, state, restore: () => { engines.codex.launch = saved.launch; engines.codex.recoveryPlan = saved.plan } }
  }

  test('three resumes whose stop answers "still running" end with one Codex, not three, and each says how to clear it', async () => {
    const fake = withFakeTmux()
    fake.fail('kill-session')   // every stop: the kill fails and tmux still lists the pane
    const dead = seedDead('codex', { codexHomeName: 'r16dup' })
    const codex = unconfirmedResumes(fake)
    try {
      const replies: string[] = []
      for (let i = 0; i < 3; i++) { sent = []; await handleResumeIntercept(msg()); replies.push(sent.join('\n')) }
      expect(codex.started).toStrictEqual([dead.tmuxName])
      expect(threadRegistry.get(THREAD)?.unstoppedPane).toStrictEqual({ tmuxName: dead.tmuxName, host: LOCAL_HOST })
      for (const reply of replies) expect(reply).toContain(`Run \`tmux kill-session -t '=${dead.tmuxName}:'\`, then \`resume\` in its thread.`)
      expect(replies[1]).toContain(`the session ${dead.tmuxName}, which an earlier resume started, could not be stopped: it is still running. Nothing new was started beside it.`)

      // tmux does not answer: the old pane cannot be stopped or seen, and still nothing starts beside it.
      fake.hang()
      const out = await reviveThread({ thread: threadRegistry.get(THREAD)!, dead: registry.get(dead.sessionId)! })
      fake.unhang()
      expect(out.ok).toBe(false)
      if (!out.ok) { expect(out.failure.kind).toBe('unstopped-pane'); expect(out.failure.reason).toContain(`tmux kill-session -t '=${dead.tmuxName}:'`) }
      expect(codex.started).toStrictEqual([dead.tmuxName])
    } finally {
      codex.restore()
      for (const s of registry.values()) if (s.threadId === THREAD) rmSync(codexStateFile(s.sessionId), { force: true })
      fake.restore()
    }
  })

  test('once the pane an earlier resume left running is gone, resume works again and the record forgets it', async () => {
    const fake = withFakeTmux()
    fake.fail('kill-session')
    const dead = seedDead('codex', { codexHomeName: 'r16gone' })
    const codex = unconfirmedResumes(fake)
    try {
      await handleResumeIntercept(msg())
      expect(threadRegistry.get(THREAD)?.unstoppedPane?.tmuxName).toBe(dead.tmuxName)

      fake.dead(dead.tmuxName)   // the operator ran `tmux kill-session`
      codex.state.reports = true
      sent = []
      await handleResumeIntercept(msg())
      expect(announced()).toContain('resumed — full context restored')
      expect(codex.started).toStrictEqual([dead.tmuxName, dead.tmuxName])
      expect(registry.get(dead.sessionId)).toBeUndefined()
      const live = registry.get(registry.getByThread(THREAD)!)!
      expect(live.threadId).toBe(THREAD)
      expect(threadRegistry.get(THREAD)?.unstoppedPane).toBeUndefined()
    } finally {
      codex.restore()
      for (const s of registry.values()) if (s.threadId === THREAD) rmSync(codexStateFile(s.sessionId), { force: true })
      fake.restore()
    }
  })

  test('a pane stopped at the next revive is forgotten even when that revive fails for another reason', async () => {
    const fake = withFakeTmux()
    failCodexResume = true
    const dead = withPane(seedDead('codex', { codexHomeName: 'r16left' }), { tmuxName: 'r16leftpane' })
    const { _setRecoveryDeps } = await import('../../app/recovery.js')
    _setRecoveryDeps({ tryRespawn: async () => { throw new Error('respawn failed') } })
    try {
      const out = await reviveThread({ thread: threadRegistry.get(THREAD)!, dead })
      expect(out.ok).toBe(false)
      expect(fake.calls().filter(c => c.startsWith('kill-session'))).toStrictEqual(['kill-session -t =r16leftpane:'])
      expect(threadRegistry.get(THREAD)?.unstoppedPane).toBeUndefined()
    } finally {
      _setRecoveryDeps({})
      fake.restore()
    }
  })

  test('a pane whose name another session now holds is not stopped: tmux gave the name to that session', async () => {
    const fake = withFakeTmux()
    const dead = withPane(seedDead('codex', { codexHomeName: 'r16held' }), { tmuxName: 'r16newer' })
    const other = { sessionId: 'sess-r16-newer', topic: 't', threadId: 'other-thread', createdAt: Date.now(), lastActive: Date.now(),
      tmuxName: 'r16newer', listening: false, engine: 'codex', adapter: engines.codex, sessionType: 'thread_owner' } as SessionInfo
    registry.set(other.sessionId, other)
    seeded.add(other.sessionId)
    try {
      const out = await reviveThread({ thread: threadRegistry.get(THREAD)!, dead })
      expect(out.ok).toBe(true)
      expect(fake.calls().filter(c => c.startsWith('kill-session'))).toStrictEqual([])
      expect(launches).toHaveLength(1)
    } finally {
      fake.restore()
    }
  })

  test('the name guard does not count a record given up on, nor one on another host: the pane is still stopped', async () => {
    for (const other of [{ deadAt: Date.now() }, { host: 'mini' as any }]) {
      const fake = withFakeTmux()
      const dead = withPane(seedDead('codex', { codexHomeName: 'r16guard' }), { tmuxName: 'r16guardpane' })
      const rec = { sessionId: `sess-r16-guard-${++seq}`, topic: 't', threadId: 'other-thread', createdAt: Date.now(), lastActive: Date.now(),
        tmuxName: 'r16guardpane', listening: false, engine: 'codex', adapter: engines.codex, sessionType: 'thread_owner', ...other } as SessionInfo
      registry.set(rec.sessionId, rec)
      seeded.add(rec.sessionId)
      try {
        await reviveThread({ thread: threadRegistry.get(THREAD)!, dead })
        expect(fake.calls().filter(c => c.startsWith('kill-session'))).toStrictEqual(['kill-session -t =r16guardpane:'])
      } finally {
        for (const s of [...registry.values()]) if (s.threadId === THREAD) registry.delete(s.sessionId)
        fake.restore()
      }
    }
  })

  test('the refusal comes before the back-off, and the failure the back-off keeps names the next step too', async () => {
    const fake = withFakeTmux()
    fake.fail('kill-session')
    const dead = seedDead('codex', { codexHomeName: 'r16back' })
    const codex = unconfirmedResumes(fake)
    const key = `bk-unstopped-${seq}`
    const persisted: Array<ThreadMetadata['unstoppedPane']> = []
    const savedPersist = threadRegistry.persist
    ;(threadRegistry as any).persist = () => { persisted.push(threadRegistry.get(THREAD)?.unstoppedPane) }
    try {
      const first = await reviveThread({ thread: threadRegistry.get(THREAD)!, dead, backoffKey: key })
      expect(first.ok).toBe(false)
      expect(persisted.at(-1)).toStrictEqual({ tmuxName: dead.tmuxName, host: LOCAL_HOST })   // stored, then written to disk
      const { backoffRefusal } = await import('../../app/recovery.js')
      expect(backoffRefusal(key)?.reason).toContain(`tmux kill-session -t '=${dead.tmuxName}:'`)
      const second = await reviveThread({ thread: threadRegistry.get(THREAD)!, dead: registry.get(dead.sessionId)!, backoffKey: key })
      expect(second.ok).toBe(false)
      if (!second.ok) expect(second.failure.reason).toContain('which an earlier resume started, could not be stopped: it is still running.')
      expect(codex.started).toStrictEqual([dead.tmuxName])
    } finally {
      ;(threadRegistry as any).persist = savedPersist
      const { clearBackoff } = await import('../../infra/recovery-backoff.js')
      clearBackoff(key)
      codex.restore()
      for (const s of registry.values()) if (s.threadId === THREAD) rmSync(codexStateFile(s.sessionId), { force: true })
      fake.restore()
    }
  })

  test('a kill of the record stops the pane an earlier resume left running, or tells its thread how to', async () => {
    const { killSession } = await import('../../app/lifecycle/kill.js')
    const fake = withFakeTmux()
    try {
      const a = withPane(seedDead('codex', { codexHomeName: 'r16killa' }), { tmuxName: 'r16killpane' })
      sent = []
      await killSession(a, 'killed', { ended: 'killed' })
      expect(fake.calls().filter(c => c.startsWith('kill-session -t =r16killpane'))).toStrictEqual(['kill-session -t =r16killpane:'])
      expect(sent.join('\n')).not.toContain('r16killpane')

      fake.fail('kill-session')
      fake.alive('r16killpane')
      const b = withPane(seedDead('codex', { codexHomeName: 'r16killb' }), { tmuxName: 'r16killpane' })
      sent = []
      await killSession(b, 'killed', { ended: 'killed' })
      await Bun.sleep(0)
      expect(registry.get(b.sessionId)).toBeUndefined()   // the kill went through
      expect(sent.join('\n')).toContain("⚠️ The session r16killpane, which an earlier resume started, could not be stopped: it is still running. It may still be running the same conversation. Run `tmux kill-session -t '=r16killpane:'`, then `resume` in its thread.")
    } finally {
      fake.restore()
    }
  })

  test('a kill of the session whose own name the pane has stops it once, and warns when that stop fails', async () => {
    const { killSession } = await import('../../app/lifecycle/kill.js')
    const fake = withFakeTmux()
    const real = codexAdapter()
    const dead = seedDead('codex', { codexHomeName: 'r16once', adapter: real, deadAt: undefined })
    withPane(dead, { tmuxName: dead.tmuxName, host: LOCAL_HOST })
    try {
      await killSession(dead, 'killed', { ended: 'killed' })
      expect(fake.calls().filter(c => c.startsWith(`kill-session -t =${dead.tmuxName}:`))).toHaveLength(1)
      expect(threadRegistry.get(THREAD)?.unstoppedPane).toBeUndefined()

      // The stop fails: the same answer warns the thread, and the pane stays on it.
      fake.fail('kill-session')
      const again = seedDead('codex', { codexHomeName: 'r16once2', adapter: real, deadAt: undefined })
      fake.alive(again.tmuxName)
      withPane(again, { tmuxName: again.tmuxName, host: LOCAL_HOST })
      sent = []
      await killSession(again, 'killed', { ended: 'killed' })
      await Bun.sleep(0)
      expect(fake.calls().filter(c => c.startsWith(`kill-session -t =${again.tmuxName}:`))).toHaveLength(1)
      expect(sent.join('\n')).toContain(`⚠️ The session ${again.tmuxName}, which an earlier resume started, could not be stopped`)
      expect(threadRegistry.get(THREAD)?.unstoppedPane?.tmuxName).toBe(again.tmuxName)
    } finally {
      fake.restore()
    }
  })

  test('a thread hydra has no record of gets one, so the pane an unconfirmed resume left is not forgotten', async () => {
    const fake = withFakeTmux()
    fake.fail('kill-session')
    const dead = seedDead('codex', { codexHomeName: 'r16stub' })
    threadRegistry.threads.delete(THREAD)
    const codex = unconfirmedResumes(fake)
    try {
      const { threadStub } = await import('../../app/recovery.js')
      const out = await reviveThread({ thread: threadStub(THREAD, 'topic'), dead })
      expect(out.ok).toBe(false)
      expect(codex.started).toStrictEqual([dead.tmuxName])
      expect(threadRegistry.get(THREAD)?.unstoppedPane?.tmuxName).toBe(dead.tmuxName)
    } finally {
      codex.restore()
      for (const s of registry.values()) if (s.threadId === THREAD) rmSync(codexStateFile(s.sessionId), { force: true })
      fake.restore()
    }
  })

  test('after a kill deleted the record, an unconfirmed resume and another resume still start one Codex', async () => {
    const { killSession } = await import('../../app/lifecycle/kill.js')
    const fake = withFakeTmux()
    const dead = seedDead('codex', { codexHomeName: 'r16afterkill' })
    threadRegistry.get(THREAD)!.sessionHistory.at(-1)!.engine = 'codex'   // what a real entry records, so the history alone says Codex
    await killSession(dead, 'killed', { ended: 'killed' })
    expect(registry.get(dead.sessionId)).toBeUndefined()
    fake.fail('kill-session')
    const codex = unconfirmedResumes(fake)
    try {
      await handleResumeIntercept(msg())
      sent = []
      await handleResumeIntercept(msg())
      expect(codex.started).toHaveLength(1)
      expect(threadRegistry.get(THREAD)?.unstoppedPane?.tmuxName).toBe(codex.started[0])
      expect(sent.join('\n')).toContain('Nothing new was started beside it.')
    } finally {
      codex.restore()
      for (const s of registry.values()) if (s.threadId === THREAD) rmSync(codexStateFile(s.sessionId), { force: true })
      rmSync(codexStateFile(dead.sessionId), { force: true })
      fake.restore()
    }
  })

  test('a kill that cannot stop the pane leaves it on the thread, and the next resume is refused', async () => {
    const { killSession } = await import('../../app/lifecycle/kill.js')
    const fake = withFakeTmux()
    fake.fail('kill-session')
    fake.alive('r16strand')
    const dead = withPane(seedDead('codex', { codexHomeName: 'r16strandhome' }), { tmuxName: 'r16strand' })
    const codex = unconfirmedResumes(fake)
    try {
      await killSession(dead, 'killed', { ended: 'killed' })
      sent = []
      await handleResumeIntercept(msg())
      expect(codex.started).toStrictEqual([])
      expect(sent.join('\n')).toContain("the session r16strand, which an earlier resume started, could not be stopped: it is still running.")
    } finally {
      codex.restore()
      fake.restore()
    }
  })

  test('a dead-on-resume Codex session falls back to respawn once and never loops claiming full context restored', async () => {
    const fake = withFakeTmux()
    const dead = seedDead('codex', { codexHomeName: 'r16loop' })
    const realAdapter = new CodexEngineAdapter(
      { liveness: () => 'dead', stop: async () => ({ status: 'stopped' }), peek: async () => '', surface: () => null, sendKeys: async () => ({ queued: false }), interrupt: async () => {} } as any,
      {} as any,
      registry,
      { install: () => {} },
      { pollMs: 1 },
    )
    const savedLaunch = engines.codex.launch
    const savedPlan = engines.codex.recoveryPlan
    const attempted: Array<LaunchInput['continuation']> = []
    engines.codex.recoveryPlan = (src: any) => realAdapter.recoveryPlan(src)
    engines.codex.launch = async (input: LaunchInput) => {
      attempted.push(input.continuation)
      if (input.continuation) return realAdapter.launch(input)
      return { provider: 'codex', model: 'codex-default', identity: {} }
    }
    try {
      await handleResumeIntercept(msg())
      expect(attempted).toEqual([{ kind: 'resume-session', fromSessionId: dead.sessionId }, undefined])
      expect(announced()).toContain('respawned (resume unavailable')
      expect(announced()).not.toContain('full context restored')
    } finally {
      engines.codex.launch = savedLaunch
      engines.codex.recoveryPlan = savedPlan
      rmSync(codexStateFile(dead.sessionId), { force: true })
      fake.restore()
    }
  })

  test('resuming a Codex session whose worktree branch base matches its codexHomeName does not self-deadlock', async () => {
    const home = 'r16wt'
    seedDead('codex', { tmuxName: home, codexHomeName: home, worktree: { repo: tmpdir(), path: tmpdir(), branch: `wt/${home}` } })
    await handleResumeIntercept(msg())
    expect(launches).toHaveLength(1)
    expect(announced()).toContain('resumed — full context restored')
    expect(registry.reservedNames.has(home)).toBe(false)
  })

  test('resuming a Codex specialist whose name equals its codexHomeName and worktree branch base does not reject itself via reservedNames', async () => {
    const home = 'r16spec'
    const dead = seedDead('codex', { tmuxName: home, codexHomeName: home, worktree: { repo: tmpdir(), path: tmpdir(), branch: `wt/${home}` } })
    await reviveThread({
      thread: threadRegistry.get(THREAD)!,
      dead,
      name: home,
    })
    expect(launches).toHaveLength(1)
    expect(launches[0].input.continuation).toEqual({ kind: 'resume-session', fromSessionId: dead.sessionId })
    expect(registry.reservedNames.has(home)).toBe(false)
  })

  test('revive does not release a pre-existing external reservation matching the worktree base and codexHomeName', async () => {
    const home = 'r16ext'
    seedDead('codex', { tmuxName: home, codexHomeName: home, worktree: { repo: tmpdir(), path: tmpdir(), branch: `wt/${home}` } })
    registry.reservedNames.add(home)
    try {
      await handleResumeIntercept(msg())
      expect(launches).toHaveLength(1)
      expect(registry.reservedNames.has(home)).toBe(true)
    } finally {
      registry.reservedNames.delete(home)
    }
  })
})

describe('handleResumeIntercept — omp', () => {
  test('tier 1 continues the dead session\'s file: the launch names it, and the resumed session keeps its launch dir and initiator', async () => {
    const dead = seedDead('omp', { launchCwd: tmpdir(), initiator: 'u-init' })
    await handleResumeIntercept(msg())

    expect(launches).toHaveLength(1)
    expect(launches[0].provider).toBe('omp')
    expect(launches[0].input.continuation).toEqual({ kind: 'resume-session', fromSessionId: dead.sessionId })
    expect(launches[0].input.cwd).toBe(tmpdir())
    const live = registry.get(registry.getByThread(THREAD)!)!
    expect(live.engine).toBe('omp')
    expect(live.initiator).toBe('u-init')
    expect(announced()).toContain('resumed — full context restored')
    expect(registry.reservedNames.has(dead.sessionId)).toBe(false)
  })

  test('a worktree session resumes in its own worktree, which the resume does not destroy', async () => {
    const dead = seedDead('omp', { worktree: { repo: 'some-repo', path: tmpdir(), branch: 'wt/b' } })
    await handleResumeIntercept(msg())
    expect(launches[0].input.cwd).toBe(tmpdir())
    const live = registry.get(registry.getByThread(THREAD)!)!
    expect(live.worktree).toEqual({ repo: 'some-repo', path: tmpdir(), branch: 'wt/b' })
    expect(registry.reservedNames.has(dead.sessionId)).toBe(false)
  })

  test('two concurrent resumes of the same session launch once; the thread lock refuses the second', async () => {
    seedDead('omp')
    await Promise.all([handleResumeIntercept(msg()), handleResumeIntercept(msg())])
    expect(launches).toHaveLength(1)
    expect(sent.some(s => s.includes('A recovery of this thread is already in progress'))).toBe(true)
  })
})

describe('handleResumeIntercept — Claude (pinned, unchanged)', () => {
  // The dead record is killed as "replaced by new spawn" before the resumed/forked
  // session exists; the conversation continues, so its scratchpads must survive.
  for (const tier of ['resume', 'fork'] as const) {
    test(`${tier} never cleans the continued conversation's scratchpads`, async () => {
      failClaudeResume = tier === 'fork'
      const asked: string[] = []
      const spy = spyOn(worktreeManager, 'sessionScratchpads').mockImplementation((id: string) => { asked.push(id); return [] })
      try {
        seedDead('claude')
        await handleResumeIntercept(msg())
        expect(launches.at(-1)!.input.continuation?.kind).toBe(tier === 'resume' ? 'resume-claude' : 'fork-claude')
        expect(asked).toEqual([])
      } finally { spy.mockRestore() }
    })
  }

  test('tier 1 resumes with --resume <claudeSessionId>', async () => {
    const dead = seedDead('claude')
    await handleResumeIntercept(msg())

    expect(launches).toHaveLength(1)
    expect(launches[0].provider).toBe('claude')
    expect(launches[0].input.continuation).toEqual({ kind: 'resume-claude', claudeSessionId: dead.claudeSessionId! })
    expect(announced()).toContain('resumed — full context restored')
  })

  // The spawn record spreads identity and recordSpawn takes identity.claudeSessionId:
  // an assigned id lands on both; an unlearned one is absent from both (as persisted).
  for (const learns of [true, false]) {
    test(`spawn record and history entry ${learns ? 'carry' : 'omit'} claudeSessionId`, async () => {
      claudeLearnsNoId = !learns
      const dead = seedDead('claude')
      await handleResumeIntercept(msg())
      const liveId = registry.getByThread(THREAD)!
      expect(liveId).not.toBe(dead.sessionId)
      const live = registry.get(liveId)!
      const entry = JSON.parse(JSON.stringify(threadRegistry.get(THREAD)!.sessionHistory.find(e => e.sessionId === liveId)))
      if (learns) {
        expect(live.claudeSessionId).toBe(dead.claudeSessionId!)
        expect(entry.claudeSessionId).toBe(dead.claudeSessionId!)
      } else {
        expect('claudeSessionId' in live).toBe(false)
        expect('claudeSessionId' in entry).toBe(false)
      }
    })
  }

  test('tier 1 failure falls to fork-from-dead', async () => {
    failClaudeResume = true
    const dead = seedDead('claude')
    await handleResumeIntercept(msg())

    expect(launches.map(l => l.input.continuation?.kind === 'resume-claude' ? 'resume' : l.input.continuation?.kind === 'fork-claude' ? 'fork' : 'fresh')).toEqual(['resume', 'fork'])
    expect(launches[1].input.continuation).toEqual({ kind: 'fork-claude', claudeSessionId: dead.claudeSessionId! })
    expect(announced()).toContain('forked from dead session')
  })
})


