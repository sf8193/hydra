// `resume` for Codex (B8 / R16): tier 1 must resume the ORIGINAL Codex thread in
// its ORIGINAL CODEX_HOME via `connectAndResume` — never start a fresh thread and
// then announce "full context restored". Two layers:
//   1. the adapter's launch, with a fake engine + fake process helpers;
//   2. handleResumeIntercept end to end, with fake engine adapters, pinning the
//      Codex and Claude cascades.

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, spyOn } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import * as worktreeManager from '../../infra/worktree-manager.js'
import { CodexEngineAdapter } from '../../engines/codex-engine-adapter.js'
import { codexHomeDir } from '../../engines/codex-engine-adapter.js'
import { codexStateDir, codexStateFile } from '../../engines/codex-session.js'
import { withFakeTmux } from './fake-tmux.js'
import { engines } from '../../sessions/engine-instances.js'
import { handleResumeIntercept } from '../../app/commands/thread.js'
import { reviveThread } from '../../app/recovery.js'
import { registry, threadRegistry } from '../../sessions/registry.js'
import type { SessionInfo } from '../../sessions/registry.js'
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
      const adapter = codexAdapter(undefined, installer)
      const r = await adapter.launch({ ...baseInput, continuation: { kind: 'resume-session', fromSessionId: priorSid } })
      const cmd = fake.calls().findLast(c => c.startsWith('new-session'))!
      expect(installer.calls).toEqual([`install ${codexHomeDir('oldhome')} new-sid`])
      expect(cmd).toContain(`export CODEX_HOME='${codexHomeDir('oldhome')}'`)
      expect(cmd).toContain(`export HYDRA_CODEX_HOME_NAME='oldhome'`)
      expect(cmd).toContain(`codex resume 'T-hook-orig' -m 'gpt'`)
      expect(cmd).toContain('--dangerously-bypass-approvals-and-sandbox')
      expect(cmd).toContain('--dangerously-bypass-hook-trust')
      expect(cmd).toContain('--no-daemon')
      expect(r.identity.codexThreadId).toBe('T-hook-orig')
      expect(r.identity.codexHomeName).toBe('oldhome')

      // Another owner refuses.
      const ownerRec = { sessionId: 'other-owner', engine: 'codex', tmuxName: 'oldhome' } as SessionInfo
      const busyAdapter = new CodexEngineAdapter({} as any, {} as any, { values: () => [ownerRec].values(), get: () => undefined }, installer, { historyOf: () => undefined })
      await expect(busyAdapter.launch({ ...baseInput, continuation: { kind: 'resume-session', fromSessionId: priorSid } }))
        .rejects.toThrow('codex home oldhome is owned by oldhome')

      // Resuming a still-live self (no deadAt) into another thread also refuses (S13).
      const liveSelf = { sessionId: priorSid, engine: 'codex', tmuxName: 'oldhome' } as SessionInfo
      const selfBusy = new CodexEngineAdapter({} as any, {} as any, { values: () => [liveSelf].values(), get: () => undefined }, installer, { historyOf: () => undefined })
      await expect(selfBusy.launch({ ...baseInput, continuation: { kind: 'resume-session', fromSessionId: priorSid } }))
        .rejects.toThrow('codex home oldhome is owned by oldhome')
    } finally {
      rmSync(codexStateFile(priorSid), { force: true })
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

  test('resumeSession and resumeHome share history fallback when prior session died before its first hook event', async () => {
    const fake = withFakeTmux()
    const installer = fakeInstaller()
    const deadSid = 'dead-no-hook'
    const adapter = new CodexEngineAdapter(
      {} as any,
      {} as any,
      { values: () => [].values(), get: () => undefined },
      installer,
      {
        historyOf: sid => sid === deadSid ? { codexThreadId: 'T-carried', codexHomeName: 'carriedhome', tmuxName: 'oldtmux' } : undefined,
      },
    )
    try {
      expect(adapter.recoveryPlan({ tmuxName: 'oldtmux', sessionId: deadSid, codexThreadId: 'T-carried', codexHomeName: 'carriedhome' }).resume)
        .toEqual({ kind: 'at-launch', resumeSession: { fromSessionId: deadSid } })
      expect(adapter.resumeHome({ kind: 'resume-session', fromSessionId: deadSid })?.key).toBe('carriedhome')
      const r = await adapter.launch({ ...baseInput, threadId: 'rehomed-thread', continuation: { kind: 'resume-session', fromSessionId: deadSid } })
      const cmd = fake.calls().findLast(c => c.startsWith('new-session'))!
      expect(cmd).toContain(`codex resume 'T-carried' -m 'gpt'`)
      expect(cmd).toContain(`export HYDRA_CODEX_HOME_NAME='carriedhome'`)
      expect(r.identity).toEqual({ codexThreadId: 'T-carried', codexHomeName: 'carriedhome' })

      // Owner conflict on the history-fallback home is still rejected.
      const ownerRec = { sessionId: 'other-owner', engine: 'codex', tmuxName: 'carriedhome' } as SessionInfo
      const busyAdapter = new CodexEngineAdapter(
        {} as any,
        {} as any,
        { values: () => [ownerRec].values(), get: () => undefined },
        installer,
        {
          historyOf: sid => sid === deadSid ? { codexThreadId: 'T-carried', codexHomeName: 'carriedhome', tmuxName: 'oldtmux' } : undefined,
        },
      )
      await expect(busyAdapter.launch({ ...baseInput, threadId: 'rehomed-thread', continuation: { kind: 'resume-session', fromSessionId: deadSid } }))
        .rejects.toThrow('codex home carriedhome is owned by carriedhome')
    } finally { fake.restore() }
  })

  test('resolvePrior prefers hook state over registry and falls back to prev.tmuxName when codexHomeName is unset', async () => {
    const fake = withFakeTmux()
    const installer = fakeInstaller()
    const sid = 'prior-precedence'
    mkdirSync(codexStateDir(), { recursive: true, mode: 0o700 })
    writeFileSync(codexStateFile(sid), JSON.stringify({ threadId: 'T-hook', homeName: 'hookhome', transcriptPath: '/tmp/x.jsonl', live: 'idle' }))
    const prevRec = { sessionId: sid, engine: 'codex', tmuxName: 'rectmux', codexThreadId: 'T-rec', codexHomeName: 'rechome', deadAt: 1 } as SessionInfo
    const adapter = new CodexEngineAdapter({} as any, {} as any, { values: () => [prevRec].values(), get: id => id === sid ? prevRec : undefined }, installer, { historyOf: () => undefined })
    try {
      const r = await adapter.launch({ ...baseInput, continuation: { kind: 'resume-session', fromSessionId: sid } })
      expect(r.identity).toEqual({ codexThreadId: 'T-hook', codexHomeName: 'hookhome' })

      rmSync(codexStateFile(sid), { force: true })
      const noHomeRec = { sessionId: sid, engine: 'codex', tmuxName: 'rectmux', codexThreadId: 'T-rec', deadAt: 1 } as SessionInfo
      const fallback = new CodexEngineAdapter({} as any, {} as any, { values: () => [noHomeRec].values(), get: id => id === sid ? noHomeRec : undefined }, installer, { historyOf: () => undefined })
      expect(fallback.resumeHome({ kind: 'resume-session', fromSessionId: sid })?.key).toBe('rectmux')
      const r2 = await fallback.launch({ ...baseInput, continuation: { kind: 'resume-session', fromSessionId: sid } })
      expect(r2.identity).toEqual({ codexThreadId: 'T-rec', codexHomeName: 'rectmux' })
    } finally {
      rmSync(codexStateFile(sid), { force: true })
      fake.restore()
    }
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
    content: 'resume', isDM: false, isThread: true, isBot: false,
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

  test('threadRegistry.historyEntry returns the latest matching entry across threads', () => {
    const tid = `th-hist-${++seq}`
    const sid = `sid-hist-${seq}`
    threadRegistry.threads.set(tid, {
      threadId: tid,
      topic: 'topic',
      sessionHistory: [
        { sessionId: sid, tmuxName: 'old', engine: 'codex', startedAt: 1, codexThreadId: 'T-old' } as any,
        { sessionId: sid, tmuxName: 'new', engine: 'codex', startedAt: 2, codexThreadId: 'T-new' } as any,
      ],
    } as any)
    try {
      expect(threadRegistry.historyEntry(sid)?.codexThreadId).toBe('T-new')
      expect(threadRegistry.historyEntry('missing-sid')).toBeUndefined()
    } finally {
      threadRegistry.threads.delete(tid)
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


