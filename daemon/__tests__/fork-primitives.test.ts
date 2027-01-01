import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join } from 'path'
import { gateway, STATE_DIR, CLAUDE_CONFIG } from '../../infra/config.js'
import { doSpawnSession, handOff, handoffIO, predecessorOf } from '../../app/session-lifecycle.js'
import { isParentOf, registry, SESSION_NAMES, SessionRegistry, threadRegistry } from '../../sessions/registry.js'
import type { SessionInfo, ThreadSessionEntry } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { removeSpecialist, setSpecialist } from '../../sessions/specialists.js'
import { engines } from '../../sessions/engine-instances.js'
import { ClaudeEngine } from '../../engines/claude-engine.js'
import { executeTool } from '../../app/bridge-dispatch.js'
import type { LaunchInput } from '../../engines/engine-adapter.js'
import { handleRecoverIntercept } from '../../app/recovery.js'
import { RECOVERY_REVERIFY_GUARD } from '../../app/session-lifecycle.js'
import { handleResumeIntercept } from '../../app/commands/thread.js'
import { projectDirName } from '../../infra/usage.js'
import { buildForkPrompt, buildHandoffPrompt } from '../../shared/prompts/session.js'
import { hydraPrompt } from '../../shared/prompts/request.js'
import type { InboundMessage } from '../../gateways/gateway.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'
import { ENGINES, ENGINE_PROFILES } from '../../shared/engines/index.js'
import { LOCAL_HOST } from '../../shared/host-protocol.js'
import type { LaunchPolicy } from '../../shared/launch-policy.js'

process.stderr.write = (() => true) as any

const mk = (id: string, name: string, over: Partial<SessionInfo> = {}): SessionInfo => {
  const info = {
    sessionId: id, tmuxName: name, topic: 't', threadId: `${id}-thread`, createdAt: Date.now(), lastActive: Date.now(),
    listening: false, engine: 'claude', adapter: { stop: async () => {}, liveness: (i: any) => i.deadAt ? 'dead' : 'alive', isConnected: () => false, usage: () => null }, sessionType: 'thread_owner', ...over,
  } as any as SessionInfo
  registry.set(id, info)
  return info
}

test('handOff: the successor gets the predecessor (engine, fork ids, cwd, model), snapshotted before the kill', async () => {
  const fake = withFakeTmux()  // transcript lookups read its temp CLAUDE_CONFIG_DIR, not ~/.claude
  const orig = { ...handoffIO }
  const info = mk('fp-1', 'flint', {
    claudeSessionId: 'cl-abc', worktree: { repo: '/repo', path: '/wt/flint', branch: 'wt/x' },
    sessionMetadata: { model: 'claude-opus-5-5', cwd: '/elsewhere' } as any,
  })
  const order: string[] = []
  let spawned: any
  handoffIO.killSession = (async (i: SessionInfo) => {
    order.push('kill')
    // A kill forgets everything a later snapshot could have read.
    delete i.claudeSessionId; delete i.worktree; delete i.sessionMetadata
    registry.delete(i.sessionId)
  }) as any
  handoffIO.doSpawnSession = (async (_t: string, _c?: string, _m?: string, o?: any) => {
    order.push('spawn'); spawned = o
    return { name: 'fresh', sessionId: 'fp-1b', threadId: info.threadId, url: '' }
  }) as any
  try {
    await handOff(info, '/h.md')
    expect(order).toEqual(['kill', 'spawn'])
    expect(spawned.predecessor).toEqual({
      engine: 'claude',
      fork: { claudeSessionId: 'cl-abc', parentName: 'flint' },
      cwd: '/wt/flint',
      host: LOCAL_HOST,
      model: 'claude-opus-5-5',
    })
  } finally {
    Object.assign(handoffIO, orig)
    registry.delete('fp-1')
    fake.restore()
  }
})

test('predecessor survives persist and a reload', () => {
  const file = join(STATE_DIR, 'sessions.json')
  const saved = existsSync(file) ? readFileSync(file, 'utf8') : null
  const predecessor = { engine: 'codex' as const, fork: { codexThreadId: 'th-1', codexHomeName: 'ember', parentName: 'ember' }, cwd: '/wt/ember', model: 'gpt-5.6-sol' }
  mk('fp-2', 'pulse', { predecessor })
  try {
    registry.persist()
    expect(new SessionRegistry().get('fp-2')?.predecessor).toEqual(predecessor)
  } finally {
    registry.delete('fp-2')
    if (saved === null) rmSync(file, { force: true }); else writeFileSync(file, saved)
  }
})

test('predecessorOf: a Codex thread gives its thread id and home; no native id gives undefined', () => {
  const codex = mk('fp-3', 'reed', { engine: 'codex', codexThreadId: 'th-9', codexHomeName: 'reed-home', worktree: { repo: '/repo', path: '/wt/reed', branch: 'wt/x' } })
  const bare = mk('fp-4', 'moss', { engine: 'codex', worktree: { repo: '/repo', path: '/wt/moss', branch: 'wt/x' } })
  try {
    expect(predecessorOf(codex)).toEqual({
      engine: 'codex',
      fork: { codexThreadId: 'th-9', codexHomeName: 'reed-home', parentName: 'reed' },
      cwd: '/wt/reed',
      host: LOCAL_HOST,
    })
    expect(predecessorOf(bare)).toBeUndefined()
  } finally {
    registry.delete('fp-3'); registry.delete('fp-4')
  }
})

test('predecessorOf: cwd falls back from the worktree to the session cwd to SPAWN_CWD', () => {
  const fake = withFakeTmux()
  const savedCwd = process.env.SPAWN_CWD
  const info = mk('fp-5', 'sage', { claudeSessionId: 'cl-5', sessionMetadata: { model: 'm', cwd: '/meta' } as any })
  try {
    expect(predecessorOf(info)?.cwd).toBe('/meta')
    delete info.sessionMetadata
    process.env.SPAWN_CWD = '/spawn'
    expect(predecessorOf(info)?.cwd).toBe('/spawn')
    expect(predecessorOf(info)?.model).toBeUndefined()
  } finally {
    if (savedCwd === undefined) delete process.env.SPAWN_CWD; else process.env.SPAWN_CWD = savedCwd
    registry.delete('fp-5')
    fake.restore()
  }
})

// ---------------------------------------------------------------------------
// Through the real spawn and recovery paths: fake engines, fake tmux, no daemon I/O.
// ---------------------------------------------------------------------------

describe('predecessor through doSpawnSession and the recovery cascades', () => {
  const THREAD = 'fp-thread'
  const PARENT = 'fp-parent'
  const pred = { engine: 'claude' as const, fork: { claudeSessionId: 'cl-old', parentName: 'elder' }, cwd: '/wt/elder', model: 'm' }
  let fake: FakeTmux
  let seq = 0
  let failResume = false
  let failFork = false
  const launches: LaunchInput[] = []
  const orig: Record<string, any> = {}

  const fakeClaude = {
    provider: 'claude', channel: 'bridge', usage: () => null,
    launch: async (input: LaunchInput) => {
      launches.push(input)
      const cont = input.continuation
      if (cont?.kind === 'resume-claude' && failResume) throw new Error('resume failed')
      if (cont?.kind === 'fork-claude' && failFork) throw new Error('fork failed')
      return { provider: 'claude', model: 'claude-x', identity: { claudeSessionId: cont?.kind === 'resume-claude' ? cont.claudeSessionId : `new-${launches.length}` } }
    },
    stop: async () => ({ status: 'stopped' }),
    liveness: () => 'dead',
    surface: () => null,
    recoveryPlan: (s: any, o: any) => orig.claude.recoveryPlan(s, o),
    askFork: async () => 'answer',
  }

  beforeAll(() => {
    orig.claude = engines.claude
    orig.send = gateway.send; orig.react = gateway.react; orig.edit = gateway.edit
    orig.fetchChannel = gateway.fetchChannel; orig.getThreadUrl = gateway.getThreadUrl
    orig.has = transport.has; orig.sendOrQueue = transport.sendOrQueue
    orig.persist = registry.persist; orig.tpersist = threadRegistry.persist
    orig.spawnCwd = process.env.SPAWN_CWD
    engines.claude = fakeClaude as any
    ;(gateway as any).send = async (c: string) => ({ id: 'm', channelId: c })
    ;(gateway as any).react = async () => {}
    ;(gateway as any).edit = async () => {}
    ;(gateway as any).fetchChannel = async () => ({ isThread: true, isDM: false, parentId: PARENT })
    ;(gateway as any).getThreadUrl = async () => 'https://x/thread'
    ;(transport as any).has = () => false
    ;(transport as any).sendOrQueue = () => {}
    ;(registry as any).persist = () => {}
    ;(threadRegistry as any).persist = () => {}
    process.env.SPAWN_CWD = process.cwd()
  })

  afterAll(() => {
    engines.claude = orig.claude
    for (const k of ['send', 'react', 'edit', 'fetchChannel', 'getThreadUrl'] as const) (gateway as any)[k] = orig[k]
    ;(transport as any).has = orig.has; (transport as any).sendOrQueue = orig.sendOrQueue
    ;(registry as any).persist = orig.persist; (threadRegistry as any).persist = orig.tpersist
    if (orig.spawnCwd === undefined) delete process.env.SPAWN_CWD; else process.env.SPAWN_CWD = orig.spawnCwd
  })

  beforeEach(() => { fake = withFakeTmux(); failResume = false; failFork = false; launches.length = 0 })
  afterEach(() => {
    for (const s of [...registry.values()]) if (s.threadId === THREAD) registry.delete(s.sessionId)
    registry.deleteThread(THREAD)
    threadRegistry.threads.delete(THREAD)
    fake.restore()
  })

  /** A dead Claude record owning THREAD, with its history entry. */
  function seedDead(extra: Partial<SessionInfo> = {}): SessionInfo {
    const n = ++seq
    const info = {
      sessionId: `fp-dead-${n}`, topic: 'topic', threadId: THREAD, createdAt: Date.now() - 1e6, lastActive: Date.now(),
      tmuxName: `fpdead${n}`, listening: false, engine: 'claude', sessionType: 'thread_owner', anchorChannelId: PARENT,
      deadAt: Date.now(), adapter: fakeClaude, claudeSessionId: `C-${n}`, ...extra,
    } as any as SessionInfo
    registry.set(info.sessionId, info)
    registry.setThread(THREAD, info.sessionId)
    threadRegistry.recordSpawn(THREAD, { topic: 'topic', respawnCount: 0, sessionId: info.sessionId, tmuxName: info.tmuxName, originType: 'spawn', model: 'm', claudeSessionId: info.claudeSessionId } as any)
    return info
  }
  const live = () => registry.get(registry.getByThread(THREAD)!)!

  test('hydraMade: a thread hydra posts the anchor for and makes is marked, one spawned into is not, and a respawn keeps the mark', async () => {
    const origCreate = gateway.createThread
    const origFetch = gateway.fetchChannel
    ;(gateway as any).createThread = async () => ({ id: THREAD })
    ;(gateway as any).fetchChannel = async () => ({ isThread: false, isDM: false, parentId: null })
    try {
      await doSpawnSession('t', 'some-channel')
      expect(threadRegistry.get(THREAD)?.hydraMade).toBe(true)
      live().deadAt = Date.now()
      await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD })
      expect(threadRegistry.get(THREAD)?.hydraMade).toBe(true)
    } finally {
      ;(gateway as any).createThread = origCreate
      ;(gateway as any).fetchChannel = origFetch
    }
  })

  test('a spawned session starts counted: its prompt is its first message, its owner\'s when it has one', async () => {
    const origCreate = gateway.createThread
    const origFetch = gateway.fetchChannel
    ;(gateway as any).createThread = async () => ({ id: THREAD })
    ;(gateway as any).fetchChannel = async () => ({ isThread: false, isDM: false, parentId: null })
    try {
      // Asked for by its owner session (spawn_session sets owesReport): the prompt is the owner's.
      await doSpawnSession('t', 'some-channel', undefined, { parentId: 'fp-owner', owesReport: true })
      expect(live()).toMatchObject({ messageCount: 1, messageTally: { owned: true, fromOwner: 1, sent: 0, toOwner: 0 } })
      live().deadAt = Date.now()
      registry.deleteThread(THREAD); threadRegistry.threads.delete(THREAD)
      // A person's fork of a session that has an owner: the session is owned, but the prompt is the person's.
      await doSpawnSession('t', 'some-channel', undefined, { parentId: 'fp-owner' })
      expect(live()).toMatchObject({ messageCount: 1, messageTally: { owned: true, fromOwner: 0, sent: 0, toOwner: 0 } })
      live().deadAt = Date.now()
      registry.deleteThread(THREAD); threadRegistry.threads.delete(THREAD)
      await doSpawnSession('t', 'some-channel')
      expect(live()).toMatchObject({ messageCount: 1, messageTally: { owned: false, fromOwner: 0 } })
    } finally {
      ;(gateway as any).createThread = origCreate
      ;(gateway as any).fetchChannel = origFetch
    }
  })

  describe('a new session is given the least recently used name', () => {
    const NAME_THREAD = 'name-lru-thread'
    const NOW = Date.now()
    /** A closed history entry for `name`, ended `endedAgo` ms ago. */
    const ended = (name: string, endedAgo: number) => {
      threadRegistry.recordSpawn(NAME_THREAD, { topic: 'old', respawnCount: 0, sessionId: `lru-${name}`, tmuxName: name, originType: 'spawn', engine: 'claude', model: 'm', label: undefined })
      const e = threadRegistry.get(NAME_THREAD)!.sessionHistory.find(h => h.tmuxName === name)!
      e.startedAt = NOW - endedAgo - 1000; e.endedAt = NOW - endedAgo
    }
    const clearSpawned = () => { registry.deleteThread(THREAD); for (const s of [...registry.values()]) if (s.threadId === THREAD) registry.delete(s.sessionId) }
    const spawnNew = async (opts?: any) => {
      const origCreate = gateway.createThread
      const origFetch = gateway.fetchChannel
      ;(gateway as any).createThread = async () => ({ id: THREAD })
      ;(gateway as any).fetchChannel = async () => ({ isThread: false, isDM: false, parentId: null })
      try { return (await doSpawnSession('t', 'some-channel', undefined, opts)).name } finally {
        ;(gateway as any).createThread = origCreate
        ;(gateway as any).fetchChannel = origFetch
        clearSpawned()
      }
    }
    afterEach(() => { threadRegistry.threads.delete(NAME_THREAD) })

    test('a name used a minute ago goes after one never used, and the name ended longest ago goes first once all are used', async () => {
      ended(SESSION_NAMES[0], 60_000)
      expect(await spawnNew()).toBe(SESSION_NAMES[1])
      SESSION_NAMES.slice(1).forEach((n, i) => ended(n, 3_600_000 * (i + 2)))
      // Every name is used now: the last in the catalog ended longest ago.
      expect(await spawnNew()).toBe(SESSION_NAMES[SESSION_NAMES.length - 1])
    })

    test('a name a specialist declares is never given to a new session', async () => {
      // The one name never used would be picked first; declared as a specialist, it is passed over.
      const id = SESSION_NAMES[SESSION_NAMES.length - 1]
      SESSION_NAMES.slice(0, -1).forEach((n, i) => ended(n, 3_600_000 * (i + 2)))
      setSpecialist(id, { workdir: '/tmp' })
      try { expect(await spawnNew()).toBe(SESSION_NAMES[SESSION_NAMES.length - 2]) } finally { removeSpecialist(id) }
      expect(await spawnNew()).toBe(id)
    })

    test('a handoff keeps its predecessor\'s name, a name just used or not', async () => {
      ended(SESSION_NAMES[0], 1000)
      expect(await spawnNew({ handedOffFrom: SESSION_NAMES[0] })).toBe(SESSION_NAMES[0])
    })
  })

  test('hydraMade: absent when a spawn joins a thread that already existed', async () => {
    seedDead()
    await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD })
    expect(threadRegistry.get(THREAD)?.hydraMade).toBeUndefined()
  })

  test.each([
    ['an owner', 'thread_owner', 'owner-thread'],
    ['a guest in a thread (its record carries its host\'s thread: it names none)', 'thread_guest', undefined],
  ] as const)('spawnerThreadId: a child of %s', async (_label, sessionType, expected) => {
    mk('sp-parent', 'spparent', { sessionType, threadId: 'owner-thread', adapter: fakeClaude } as any)
    try {
      seedDead()
      await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, parentId: 'sp-parent' })
      expect(threadRegistry.get(live().threadId)?.sessionHistory.at(-1)?.spawnerThreadId).toBe(expected)
    } finally { registry.delete('sp-parent') }
  })

  test('opts.predecessor lands on the new record', async () => {
    seedDead()
    await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, predecessor: pred })
    expect(live().predecessor).toEqual(pred)
  })

  test.each([
    ['a handoff (opts.predecessor)', { predecessor: pred }],
    ['a recovery of the successor (carryOver.predecessor)', { carryOver: { predecessor: pred } }],
  ] as const)('ask_predecessor is pushed to a bridge that registered before the record, for %s', async (_label, opts) => {
    const pushed: any[] = []
    ;(transport as any).sendOrQueue = (id: string, msg: any) => { pushed.push([id, msg]) }
    try {
      seedDead()
      await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, ...opts })
      const update = pushed.find(([id, m]) => id === live().sessionId && m.type === 'tools_update')
      expect(update?.[1].tools.map((t: any) => t.name)).toContain('ask_predecessor')
    } finally {
      ;(transport as any).sendOrQueue = () => {}
    }
  })

  // A read_only fork's launch options: a real dir that is not SPAWN_CWD, and the blocked tools.
  const kept = { launchCwd: tmpdir(), disallowedTools: ['Edit', 'Write', 'NotebookEdit'] }
  const keptBy = (l: LaunchInput | undefined) => ({ launchCwd: l?.cwd, disallowedTools: l?.disallowedTools })

  test('a resume into the thread keeps the dead record\'s predecessor and launch options; a plain replacement does not', async () => {
    seedDead({ predecessor: pred, ...kept })
    await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, resumeFrom: 'C-x' })
    expect(live().predecessor).toEqual(pred)
    expect(keptBy(launches[0])).toEqual(kept)
    expect({ launchCwd: live().launchCwd, disallowedTools: live().disallowedTools }).toEqual(kept)

    live().deadAt = Date.now()
    await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD })
    expect(live().predecessor).toBeUndefined()
    expect(keptBy(launches[1])).toEqual({ launchCwd: process.cwd(), disallowedTools: undefined })
  })

  test('opts.cwd (a specialist\'s workdir) starts a fresh launch there; a resume starts where its transcript is; a missing one fails', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'fp-workdir-'))
    try {
      seedDead({ ...kept })
      await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, resumeFrom: 'C-x', cwd: workdir })
      expect(launches[0]?.cwd).toBe(kept.launchCwd)
      live().deadAt = Date.now()
      mkdirSync(CLAUDE_CONFIG, { recursive: true })
      writeFileSync(join(CLAUDE_CONFIG, '.claude.json'), JSON.stringify({ projects: {} }))
      await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, cwd: workdir })
      expect(launches[1]?.cwd).toBe(workdir)
      // Trusted up front, so the first launch there doesn't wait on Claude's trust dialog.
      expect(JSON.parse(readFileSync(join(CLAUDE_CONFIG, '.claude.json'), 'utf8')).projects[workdir]?.hasTrustDialogAccepted).toBe(true)
      live().deadAt = Date.now()
      await expect(doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, cwd: join(workdir, 'gone') })).rejects.toThrow('does not exist')
    } finally {
      rmSync(workdir, { recursive: true, force: true })
    }
  })

  test('a session started in a workdir records it as its launch dir, so its resume starts there too', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'fp-workdir-'))
    try {
      seedDead()
      live().deadAt = Date.now()
      await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, cwd: workdir })
      expect(live().launchCwd).toBe(workdir)
      live().deadAt = Date.now()
      const n = launches.length
      await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, resumeFrom: 'C-x' })
      expect(launches[n]?.cwd).toBe(workdir)
    } finally {
      rmSync(workdir, { recursive: true, force: true })
    }
  })

  test('a workdir that is the whole home folder is used but never marked trusted', async () => {
    mkdirSync(CLAUDE_CONFIG, { recursive: true })
    writeFileSync(join(CLAUDE_CONFIG, '.claude.json'), JSON.stringify({ projects: {} }))
    seedDead()
    live().deadAt = Date.now()
    await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, cwd: homedir() })
    expect(launches.at(-1)?.cwd).toBe(homedir())
    expect(JSON.parse(readFileSync(join(CLAUDE_CONFIG, '.claude.json'), 'utf8')).projects[homedir()]).toBeUndefined()
  })

  test('recover: tier 2 (fork-from-dead) keeps the predecessor after tier 1 deleted the record', async () => {
    const dead = seedDead({ predecessor: pred, ...kept })
    failResume = true
    await handleRecoverIntercept({ channelId: 'ch', id: 'm1' } as any, dead.tmuxName)
    expect(launches.map(l => l.continuation?.kind === 'resume-claude' ? 'resume' : l.continuation?.kind === 'fork-claude' ? 'fork' : 'other')).toEqual(['resume', 'fork'])
    expect(live().predecessor).toEqual(pred)
    expect(launches.map(keptBy)).toEqual([kept, kept])
  })

  test('manual resume: tiers 2 (fork) and 3 (respawn) keep the predecessor', async () => {
    const msg = (): InboundMessage => ({
      id: `fp-msg-${++seq}`, channelId: THREAD, authorId: 'u1', authorUsername: 'op', content: 'resume', isDM: false,
      isThread: true, isBot: false, parentChannelId: PARENT, hasExistingThread: false, existingThreadId: null,
      referenceMessageId: null, effectiveThreadId: THREAD, attachments: [], createdAt: new Date(),
    })
    seedDead({ predecessor: pred, ...kept })
    failResume = true
    await handleResumeIntercept(msg())
    expect(launches.at(-1)?.continuation?.kind).toBe('fork-claude')
    expect(live().predecessor).toEqual(pred)
    expect(launches.map(keptBy)).toEqual([kept, kept])

    registry.delete(live().sessionId)
    launches.length = 0
    seedDead({ predecessor: pred, ...kept })
    failFork = true
    await handleResumeIntercept(msg())
    expect(launches.map(l => l.continuation?.kind === 'resume-claude' ? 'resume' : l.continuation?.kind === 'fork-claude' ? 'fork' : 'other')).toEqual(['resume', 'fork', 'other'])
    expect(live().predecessor).toEqual(pred)
    // The respawn is a fresh conversation: SPAWN_CWD, still read-only.
    expect(launches.map(keptBy)).toEqual([kept, kept, { launchCwd: process.cwd(), disallowedTools: kept.disallowedTools }])
    expect(live().launchCwd).toBeUndefined()
  })

  describe('authority passes through handoff and recovery, by session id', () => {
    const sent: { channel: string; text: string }[] = []
    let savedSend: typeof gateway.send
    beforeEach(() => {
      sent.length = 0
      savedSend = gateway.send
      ;(gateway as any).send = async (channel: string, text: string) => { sent.push({ channel, text }); return { id: 'm', channelId: channel } }
    })
    afterEach(() => {
      (gateway as any).send = savedSend
      for (const id of ['au-parent', 'au-child', 'au-legacy', 'au-recycled']) registry.delete(id)
    })
    const old = { createdAt: Date.now() - 2e6 }
    const errText = (r: any) => r.content[0].text as string
    const deathNotices = () => sent.filter(m => / (died|killed)[ ,]/.test(m.text)).map(m => m.channel)
    const parentAndKids = (pred: SessionInfo) => {
      mk('au-parent', 'auparent', { ...old, adapter: fakeClaude } as any)
      const child = mk('au-child', 'auchild', { parentId: pred.sessionId, adapter: fakeClaude } as any)
      const legacy = mk('au-legacy', 'aulegacy', { initiator: pred.tmuxName, adapter: fakeClaude } as any)  // pre-parentId record
      return { child, legacy }
    }
    const resumeMsg = (): InboundMessage => ({
      id: `fp-msg-${++seq}`, channelId: THREAD, authorId: 'u1', authorUsername: 'op', content: 'resume', isDM: false,
      isThread: true, isBot: false, parentChannelId: PARENT, hasExistingThread: false, existingThreadId: null,
      referenceMessageId: null, effectiveThreadId: THREAD, attachments: [], createdAt: new Date(),
    })

    test('handoff: the successor answers to the predecessor\'s parent, takes over its children, and a recycled name gets nothing', async () => {
      const pred = seedDead({ deadAt: undefined, parentId: 'au-parent', initiator: 'auparent' } as any)
      const { child, legacy } = parentAndKids(pred)
      const origKill = handoffIO.killSession
      handoffIO.killSession = (async (i: SessionInfo) => { registry.delete(i.sessionId) }) as any
      try {
        await handOff(pred, '/h.md')
      } finally { handoffIO.killSession = origKill }
      const succ = live()
      expect(succ.originFrom).toBe(pred.tmuxName)  // lineage only
      expect(succ.parentId).toBe('au-parent')
      expect(succ.initiator).toBe('auparent')
      expect(child.parentId).toBe(succ.sessionId)
      expect(legacy.parentId).toBe(succ.sessionId)
      // The history entry names the spawner by its thread (which a handoff keeps), for the ended-thread destroy.
      expect(threadRegistry.get(succ.threadId)?.sessionHistory.at(-1)?.spawnerThreadId).toBe('au-parent-thread')

      // A new, unrelated session reusing the dead predecessor's name holds no authority.
      mk('au-recycled', pred.tmuxName, { createdAt: Date.now() + 1000, adapter: fakeClaude } as any)
      expect(errText(await executeTool('kill_session', { session_id: child.sessionId }, 'au-recycled'))).toContain('cannot kill')
      expect(errText(await executeTool('peek_session', { name: child.tmuxName }, 'au-recycled'))).toContain('peek denied')
      expect(errText(await executeTool('kill_session', { session_id: succ.sessionId }, 'au-recycled'))).toContain('cannot kill')

      expect(errText(await executeTool('peek_session', { name: child.tmuxName }, succ.sessionId))).not.toContain('peek denied')
      expect((await executeTool('kill_session', { session_id: child.sessionId }, succ.sessionId)).isError).toBeFalsy()
      expect((await executeTool('kill_session', { session_id: succ.sessionId }, 'au-parent')).isError).toBeFalsy()
      expect(deathNotices()).toContain('au-parent-thread')
    })

    test('manual recover: the fork tier is told to re-verify, as resume is', async () => {
      failResume = true
      const dead = seedDead()
      const savedHas = transport.has
      ;(transport as any).has = (id: string) => id !== dead.sessionId
      try {
        await handleRecoverIntercept({ channelId: 'ch', id: `m-${++seq}` } as any, dead.tmuxName)
      } finally { (transport as any).has = savedHas }
      const fork = launches.find(l => l.continuation?.kind === 'fork-claude')!
      expect(fork.prompt).toContain(RECOVERY_REVERIFY_GUARD)
    })

    test('recover tier 1 (resume) and tier 2 (fork) keep the parent and take over the children', async () => {
      for (const failTier1 of [false, true]) {
        failResume = failTier1
        const dead = seedDead({ parentId: 'au-parent', initiator: 'auparent' } as any)
        const { child } = parentAndKids(dead)
        const savedHas = transport.has
        ;(transport as any).has = (id: string) => !failTier1 && id !== dead.sessionId  // tier 1 waits for the resumed bridge
        try {
          await handleRecoverIntercept({ channelId: 'ch', id: `m-${seq}` } as any, dead.tmuxName)
        } finally { (transport as any).has = savedHas }
        expect(launches.at(-1)?.continuation?.kind).toBe(failTier1 ? 'fork-claude' : 'resume-claude')
        expect(live().parentId).toBe('au-parent')
        expect(live().initiator).toBe('auparent')
        expect(child.parentId).toBe(live().sessionId)
        registry.delete(live().sessionId)
        for (const id of ['au-parent', 'au-child', 'au-legacy']) registry.delete(id)
      }
    })

    test('manual resume tier 3 (respawn) keeps the parent and takes over the children', async () => {
      const dead = seedDead({ parentId: 'au-parent', initiator: 'auparent' } as any)
      const { child } = parentAndKids(dead)
      failResume = true; failFork = true
      await handleResumeIntercept(resumeMsg())
      expect(launches.map(l => l.continuation?.kind === 'resume-claude' ? 'resume' : l.continuation?.kind === 'fork-claude' ? 'fork' : 'other')).toEqual(['resume', 'fork', 'other'])
      expect(live().parentId).toBe('au-parent')
      expect(child.parentId).toBe(live().sessionId)
    })

    test('a plain replacement spawn into the thread inherits no parent', async () => {
      seedDead({ parentId: 'au-parent' } as any)
      await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD })
      expect(live().parentId).toBeNull()
    })
  })

  test('a second recovery of the same thread while one runs is refused, not run twice', async () => {
    const sent: string[] = []
    const savedSend = gateway.send
    ;(gateway as any).send = async (c: string, text: string) => { sent.push(text); return { id: 'm', channelId: c } }
    try {
      const gone = mkdtempSync(join(tmpdir(), 'fp-gone-'))
      rmSync(gone, { recursive: true })
      seedDead({ launchCwd: gone })
      const anchor = (n: number) => ({ id: `fp-msg-${n}`, channelId: THREAD, isThread: true, effectiveThreadId: THREAD })
      await Promise.all([handleResumeIntercept(anchor(++seq)), handleResumeIntercept(anchor(++seq))])
      expect(launches).toHaveLength(1)
      expect(sent.filter(t => t.includes('already in progress'))).toHaveLength(1)
    } finally {
      ;(gateway as any).send = savedSend
    }
  })

  test('manual resume of a fork whose launch dir is gone: resume and fork refuse, the respawn starts in SPAWN_CWD', async () => {
    const gone = mkdtempSync(join(tmpdir(), 'fp-gone-'))
    rmSync(gone, { recursive: true })
    seedDead({ launchCwd: gone, disallowedTools: kept.disallowedTools })
    await handleResumeIntercept({ id: `fp-msg-${++seq}`, channelId: THREAD, isThread: true, effectiveThreadId: THREAD })
    expect(launches.map(l => [l.continuation?.kind === 'resume-claude' ? 'resume' : l.continuation?.kind === 'fork-claude' ? 'fork' : 'other', l.cwd])).toEqual([['other', process.cwd()]])
    expect(live().deadAt).toBeUndefined()
    expect(live().launchCwd).toBeUndefined()
    expect(live().disallowedTools).toEqual(kept.disallowedTools)
  })

  test('H1: an orphan resumed at tier 1 (the real tryResume) keeps read_only, its parent and its launch dir', async () => {
    const orphan = {
      sessionId: `fp-orphan-${++seq}`, topic: 'topic', threadId: THREAD, createdAt: Date.now() - 1e6, lastActive: Date.now(),
      tmuxName: `fporphan${seq}`, listening: false, engine: 'claude', sessionType: 'thread_owner', anchorChannelId: PARENT,
      adapter: { ...fakeClaude, liveness: () => 'alive' }, claudeSessionId: `C-orph-${seq}`,
      disallowedTools: kept.disallowedTools, launchCwd: kept.launchCwd, parentId: 'fp-orphan-parent', deadAt: Date.now(),  // stamped while running: an orphan
    } as any as SessionInfo
    registry.set(orphan.sessionId, orphan)
    registry.setThread(THREAD, orphan.sessionId)
    threadRegistry.recordSpawn(THREAD, { topic: 'topic', respawnCount: 0, sessionId: orphan.sessionId, tmuxName: orphan.tmuxName, originType: 'spawn', model: 'm', claudeSessionId: orphan.claudeSessionId } as any)
    const savedHas = transport.has
    ;(transport as any).has = (id: string) => id !== orphan.sessionId  // the orphan has no bridge; its successor's connects
    try {
      await handleResumeIntercept({ id: `fp-msg-${++seq}`, channelId: THREAD, isThread: true, effectiveThreadId: THREAD })
    } finally { (transport as any).has = savedHas }
    expect(launches.map(l => l.continuation)).toEqual([{ kind: 'resume-claude', claudeSessionId: orphan.claudeSessionId! }])
    expect(keptBy(launches[0])).toEqual(kept)
    expect(live().disallowedTools).toEqual(kept.disallowedTools)
    expect(live().parentId).toBe('fp-orphan-parent')
  })

  test('L2: a claimed name retires dead records of that name in other threads, so a lookup by name finds the new session', async () => {
    seedDead()
    registry.set('fp-l2-old', { sessionId: 'fp-l2-old', topic: 't', threadId: 'fp-l2-thread', createdAt: 1, lastActive: 1, tmuxName: 'opsl2',
      listening: false, engine: 'claude', sessionType: 'thread_owner', deadAt: 1, adapter: fakeClaude } as any)
    registry.setThread('fp-l2-thread', 'fp-l2-old')
    try {
      const r = await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, name: 'opsl2' })
      expect(registry.get('fp-l2-old')).toBeUndefined()
      expect(registry.getByThread('fp-l2-thread')).toBeUndefined()
      expect(registry.findByName('opsl2')?.sessionId).toBe(r.sessionId)
    } finally { registry.delete('fp-l2-old'); registry.deleteThread('fp-l2-thread') }
  })

  test('L2: a claimed name stamps an unstamped dead record of that name before it runs again, so it is retired too', async () => {
    seedDead()
    // Liveness by name, as tmux answers it: the name runs once the new session launches under it.
    const byName = { ...fakeClaude, liveness: () => launches.some(l => l.tmuxName === 'opsl3') ? 'alive' : 'dead' }
    registry.set('fp-l3-old', { sessionId: 'fp-l3-old', topic: 't', threadId: 'fp-l3-thread', createdAt: 1, lastActive: 1, tmuxName: 'opsl3',
      listening: false, engine: 'claude', sessionType: 'thread_owner', adapter: byName } as any)
    registry.setThread('fp-l3-thread', 'fp-l3-old')
    try {
      const r = await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, name: 'opsl3' })
      expect(registry.get('fp-l3-old')).toBeUndefined()
      expect(registry.findByName('opsl3')?.sessionId).toBe(r.sessionId)
    } finally { registry.delete('fp-l3-old'); registry.deleteThread('fp-l3-thread') }
  })

  test('L2: a claimed name stops the clocks of the records it replaces, so a reaper armed while they ran cannot end the new session', async () => {
    const { resumeIdleLimit, _idleTimersForTesting } = await import('../../sessions/idle-limit.js')
    seedDead()
    let alive = true
    const byName = { ...fakeClaude, liveness: () => alive || launches.some(l => l.tmuxName === 'opsl4') ? 'alive' : 'dead' }
    registry.set('fp-l4-old', { sessionId: 'fp-l4-old', topic: 't', threadId: 'fp-l4-thread', createdAt: 1, lastActive: 1, tmuxName: 'opsl4',
      listening: false, engine: 'claude', sessionType: 'thread_owner', ephemeral: true, idleDeadline: Date.now() + 3_600_000, adapter: byName } as any)
    registry.setThread('fp-l4-thread', 'fp-l4-old')
    try {
      resumeIdleLimit('fp-l4-old')
      expect(_idleTimersForTesting().has('fp-l4-old')).toBe(true)
      alive = false
      await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, name: 'opsl4' })
      expect(_idleTimersForTesting().has('fp-l4-old')).toBe(false)
    } finally { registry.delete('fp-l4-old'); registry.deleteThread('fp-l4-thread') }
  })

  test('prompts: a fork keeps buildForkPrompt', async () => {
    seedDead()
    await doSpawnSession('q2', undefined, undefined, { existingThreadId: THREAD, forkFrom: { claudeSessionId: 'cl-f', parentName: 'elder' } })
    const l = launches[0]
    expect(l.prompt).toBe(hydraPrompt(buildForkPrompt({ sessionId: l.sessionId, tmuxName: l.tmuxName, threadId: THREAD, topic: 'q2', originFrom: 'elder' })))

    await doSpawnSession('q3', undefined, undefined, { existingThreadId: THREAD, forkFrom: { claudeSessionId: 'cl-f', parentName: 'elder' }, promptPrefix: 'PREFIX' })
    expect(launches[1].prompt.startsWith('<hydra-prompt>\nPREFIX\n\n')).toBe(true)
  })

  test('prompts: a handoff successor with a predecessor gets the fork recipe; without one the prompt is unchanged', async () => {
    const base = (l: LaunchInput) => ({ sessionId: l.sessionId, tmuxName: l.tmuxName, threadId: THREAD, topic: 't', originFrom: 'elder', artifact: '/h.md' })
    seedDead()
    await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, handedOffFrom: 'elder', artifact: '/h.md' })
    expect(launches[0].prompt).toBe(hydraPrompt(buildHandoffPrompt(base(launches[0]))))
    expect(launches[0].prompt).not.toContain('fork_from')

    live().deadAt = Date.now()
    await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, handedOffFrom: 'elder', artifact: '/h.md', predecessor: pred })
    expect(launches[1].prompt).toContain('spawn_session(fork_from="predecessor", read_only=true, phase_budget="5m", topic="<question>; reply with send_to_thread(target=\\"parent\\", type=\\"result\\")")')
    expect(launches[1].prompt).toContain('call ask_predecessor(question)')
    expect(launches[1].prompt).toBe(hydraPrompt(buildHandoffPrompt({ ...base(launches[1]), hasPredecessor: true, canAsk: true })))

    // A Codex predecessor can't be forked yet, so its successor gets no recipe.
    live().deadAt = Date.now()
    await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, handedOffFrom: 'elder', artifact: '/h.md', predecessor: { engine: 'codex', fork: { codexThreadId: 'th-1', codexHomeName: 'elder', parentName: 'elder' }, cwd: '/src/dir' } })
    expect(launches[2].prompt).toBe(hydraPrompt(buildHandoffPrompt(base(launches[2]))))
    expect(launches[2].prompt).not.toContain('fork_from')
  })

  test('a handoff successor launches with the thread and type it is registered under', async () => {
    seedDead()
    await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, handedOffFrom: 'elder', artifact: '/h.md' })
    expect([launches[0].threadId, launches[0].sessionType]).toEqual([live().threadId, live().sessionType])
    expect(launches[0].sessionType).toBe('thread_owner')
  })

  test('predecessorOf: a Claude session with no stored id is discovered from its pane', () => {
    const info = mk('fp-6', 'fpdisc', { worktree: { repo: '/repo', path: '/wt/disc', branch: 'wt/x' } })
    fake.pid('fpdisc', '4242')
    fake.seedClaudeSession('4242', 'cl-discovered', '/launch/dir')
    try {
      expect(predecessorOf(info)?.fork).toEqual({ claudeSessionId: 'cl-discovered', parentName: 'fpdisc' })
    } finally { registry.delete('fp-6') }
  })

  test('predecessorOf: a session forked into a worktree gets the cwd it was launched from, read off its transcript', () => {
    const projectDir = join(fake.claudeDir, 'projects', projectDirName('/spawn/root'))
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'cl-forked.jsonl'), [
      JSON.stringify({ type: 'summary' }),
      JSON.stringify({ type: 'user', cwd: '/spawn/root' }),
      JSON.stringify({ type: 'user', cwd: '/wt/forked' }),  // a later `cd` into the worktree
    ].join('\n') + '\n')
    const info = mk('fp-7', 'fpfork', { claudeSessionId: 'cl-forked', worktree: { repo: '/repo', path: '/wt/forked', branch: 'wt/x' }, sessionMetadata: { model: 'm', cwd: '/wt/forked' } as any })
    const noTranscript = mk('fp-8', 'fpnone', { claudeSessionId: 'cl-missing', worktree: { repo: '/repo', path: '/wt/none', branch: 'wt/x' } })
    try {
      expect(predecessorOf(info)?.cwd).toBe('/spawn/root')
      expect(predecessorOf(noTranscript)?.cwd).toBe('/wt/none')
    } finally { registry.delete('fp-7'); registry.delete('fp-8') }
  })

  test('predecessorOf: a first cwd from another project is skipped for the one matching the transcript\'s dir', () => {
    const projectDir = join(fake.claudeDir, 'projects', projectDirName('/spawn/root'))
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'cl-moved.jsonl'), [
      JSON.stringify({ type: 'user', cwd: '/other/project' }),
      JSON.stringify({ type: 'user', cwd: '/spawn/root' }),
    ].join('\n') + '\n')
    const info = mk('fp-9', 'fpmoved', { claudeSessionId: 'cl-moved', worktree: { repo: '/repo', path: '/wt/moved', branch: 'wt/x' } })
    try {
      expect(predecessorOf(info)?.cwd).toBe('/spawn/root')
    } finally { registry.delete('fp-9') }
  })
})

// ---------------------------------------------------------------------------
// spawn_session fork_from / read_only, through dispatch.
// ---------------------------------------------------------------------------

describe('spawn_session fork_from and read_only', () => {
  let fake: FakeTmux
  let dir: string
  const launches: LaunchInput[] = []
  const orig: Record<string, any> = {}
  const fakeClaude = {
    provider: 'claude', channel: 'bridge', usage: () => null, isConnected: () => false,
    launch: async (input: LaunchInput) => { launches.push(input); return { provider: 'claude', model: input.model, identity: { claudeSessionId: `new-${launches.length}` } } },
    stop: async () => ({ status: 'stopped' }),
    liveness: () => 'dead',
    surface: () => null,
    recoveryPlan: (s: any, o: any) => orig.claude.recoveryPlan(s, o),
  }

  const ompLaunches: LaunchInput[] = []
  const fakeOmp = {
    provider: 'omp', channel: 'bridge',
    launch: async (input: LaunchInput) => { ompLaunches.push(input); return { provider: 'omp', model: input.model, identity: {} } },
    stop: async () => ({ status: 'stopped' }),
    liveness: () => 'dead',
    surface: () => null,
    recoveryPlan: () => ({ generic: false, resume: null, fork: null }),
  }

  beforeAll(() => {
    orig.claude = engines.claude
    orig.omp = engines.omp
    orig.persist = registry.persist; orig.tpersist = threadRegistry.persist
    orig.spawnCwd = process.env.SPAWN_CWD
    engines.claude = fakeClaude as any
    engines.omp = fakeOmp as any
    ;(registry as any).persist = () => {}
    ;(threadRegistry as any).persist = () => {}
    process.env.SPAWN_CWD = process.cwd()
  })
  afterAll(() => {
    engines.claude = orig.claude
    engines.omp = orig.omp
    ;(registry as any).persist = orig.persist; (threadRegistry as any).persist = orig.tpersist
    if (orig.spawnCwd === undefined) delete process.env.SPAWN_CWD; else process.env.SPAWN_CWD = orig.spawnCwd
  })
  const THREAD_STUBS = ['send', 'react', 'edit', 'fetchChannel', 'getThreadUrl', 'createThread'] as const
  const savedGateway: Record<string, unknown> = {}
  let threadCounter = 0
  beforeEach(() => {
    fake = withFakeTmux(); dir = mkdtempSync(join(tmpdir(), 'fp-src-')); launches.length = 0; ompLaunches.length = 0
    for (const k of THREAD_STUBS) savedGateway[k] = (gateway as any)[k]
    ;(gateway as any).send = async (c: string) => ({ id: 'm', channelId: c })
    ;(gateway as any).react = async () => {}
    ;(gateway as any).edit = async () => {}
    ;(gateway as any).fetchChannel = async () => ({ isThread: false, isDM: false })
    ;(gateway as any).getThreadUrl = async () => 'https://x/thread'
    ;(gateway as any).createThread = async () => ({ id: `fs-spawned-thread-${++threadCounter}`, url: 'https://x/thread' })
  })
  afterEach(() => {
    for (const k of THREAD_STUBS) (gateway as any)[k] = savedGateway[k]
    for (const s of [...registry.values()]) if (s.sessionId.startsWith('fs-') || s.initiator?.startsWith('fs')) registry.delete(s.sessionId)
    rmSync(dir, { recursive: true, force: true })
    fake.restore()
  })

  const spawn = (args: Record<string, unknown>, caller = 'fs-caller') =>
    executeTool('spawn_session', { topic: 'q — answer via send_to_thread(type=result)', ...args }, caller)
  const errorOf = async (args: Record<string, unknown>, caller?: string) => {
    const r = await spawn(args, caller)
    expect(r.isError).toBe(true)
    return (r.content[0] as { text: string }).text
  }

  test('an omp model alias launches the omp engine on that model; fork_from and read_only are refused with it', async () => {
    mk('fs-caller', 'fscaller')
    mk('fs-src', 'fssrc', { claudeSessionId: 'cl-src', worktree: { repo: '/repo', path: dir, branch: 'wt/x' }, sessionMetadata: { model: 'claude-src-model', cwd: dir } as any })
    expect((await spawn({ model: 'omp-sonnet' })).isError).toBeFalsy()
    expect(launches).toHaveLength(0)
    expect(ompLaunches).toHaveLength(1)
    expect(ompLaunches[0].model).toBe('claude-sonnet-5-6[1m]')
    expect(registry.get(ompLaunches[0].sessionId)?.engine).toBe('omp')
    expect(await errorOf({ model: 'omp-sonnet', fork_from: 'fssrc' })).toContain('omp sessions cannot be forked')
    expect(await errorOf({ model: 'omp-sonnet', read_only: true })).toContain('read_only is not enforced on omp sessions')
    expect(ompLaunches).toHaveLength(1)
  })

  test('fork_from and read_only are refused with an agy model alias', async () => {
    mk('fa-caller', 'facaller')
    mk('fa-src', 'fasrc', { claudeSessionId: 'cl-src', worktree: { repo: '/repo', path: dir, branch: 'wt/x' }, sessionMetadata: { model: 'claude-src-model', cwd: dir } as any })
    expect(await errorOf({ model: 'neon', fork_from: 'fasrc' })).toContain('agy sessions cannot be forked')
    expect(await errorOf({ model: 'neon', read_only: true })).toContain('read_only is not enforced on agy sessions')
  })

  test('with an agy spawn default (HYDRA_MODEL=neon): read_only is refused, and a fork runs on its source\'s engine and model', async () => {
    const saved = process.env.HYDRA_MODEL
    process.env.HYDRA_MODEL = 'neon'
    try {
      mk('fs-caller', 'fscaller')
      mk('fs-src', 'fssrc', { claudeSessionId: 'cl-src', worktree: { repo: '/repo', path: dir, branch: 'wt/x' }, sessionMetadata: { model: 'claude-src-model', cwd: dir } as any })
      expect(await errorOf({ read_only: true })).toContain('read_only is not enforced on agy sessions (the spawn default, HYDRA_MODEL, is agy\'s) — name a Claude model')
      expect(launches).toHaveLength(0)
      expect((await spawn({ fork_from: 'fssrc' })).isError).toBeFalsy()
      expect(launches).toHaveLength(1)
      expect(launches[0].model).toBe('claude-src-model')
    } finally {
      if (saved === undefined) delete process.env.HYDRA_MODEL; else process.env.HYDRA_MODEL = saved
    }
  })

  test('fork_from and read_only are refused with a Codex model', async () => {
    mk('fc-caller', 'fccaller')
    mk('fc-src', 'fcsrc', { claudeSessionId: 'cl-src', worktree: { repo: '/repo', path: dir, branch: 'wt/x' }, sessionMetadata: { model: 'claude-src-model', cwd: dir } as any })
    expect(await errorOf({ model: 'gpt-5.1', fork_from: 'fcsrc' })).toContain('Codex sessions cannot be forked')
    expect(await errorOf({ model: 'gpt-5.1', read_only: true })).toContain('read_only is not enforced on Codex sessions')
  })

  test('a session name resolves to its fork plan, launched in its cwd on its model', async () => {
    mk('fs-caller', 'fscaller')
    mk('fs-src', 'fssrc', { claudeSessionId: 'cl-src', worktree: { repo: '/repo', path: dir, branch: 'wt/x' }, sessionMetadata: { model: 'claude-src-model', cwd: dir } as any })
    expect((await spawn({ fork_from: 'fssrc' })).isError).toBeFalsy()
    expect(launches).toHaveLength(1)
    expect(launches[0].continuation).toEqual({ kind: 'fork-claude', claudeSessionId: 'cl-src' })
    expect(registry.get(launches[0].sessionId)?.originFrom).toBe('fssrc')
    expect(launches[0].cwd).toBe(dir)
    expect(launches[0].model).toBe('claude-src-model')
    expect(launches[0].worktreePath).toBeUndefined()
    expect(launches[0].disallowedTools).toBeUndefined()
  })

  test('"predecessor" resolves to the caller\'s predecessor; an explicit model wins; read_only blocks the editing tools', async () => {
    mk('fs-caller', 'fscaller', { predecessor: { engine: 'claude', fork: { claudeSessionId: 'cl-gone', parentName: 'elder' }, cwd: dir, model: 'claude-old' } })
    expect((await spawn({ fork_from: 'predecessor', model: 'claude-explicit', read_only: true })).isError).toBeFalsy()
    expect(launches[0].continuation).toEqual({ kind: 'fork-claude', claudeSessionId: 'cl-gone' })
    expect(launches[0].cwd).toBe(dir)
    expect(launches[0].model).toBe('claude-explicit')
    expect(launches[0].disallowedTools).toEqual(['Edit', 'Write', 'NotebookEdit'])
    // Persisted, so a later resume keeps both.
    const child = registry.get(launches[0].sessionId)!
    expect(child.originFrom).toBe('elder')
    expect({ launchCwd: child.launchCwd, disallowedTools: child.disallowedTools }).toEqual({ launchCwd: dir, disallowedTools: ['Edit', 'Write', 'NotebookEdit'] })
  })

  // A history entry for name in its own thread; its transcript says it launched from dir.
  const historyOnly = (name: string, claudeSessionId: string, threadId: string, extra: Partial<ThreadSessionEntry>[] = []) => {
    const projectDir = join(fake.claudeDir, 'projects', projectDirName(dir))
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, `${claudeSessionId}.jsonl`), JSON.stringify({ type: 'user', cwd: dir }) + '\n')
    threadRegistry.threads.set(threadId, {
      threadId, topic: 't', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0,
      sessionHistory: [{ sessionId: `${name}-sid`, tmuxName: name, originType: 'spawn', engine: 'claude', startedAt: 1, endedAt: 2, messageCount: 0, claudeSessionId, model: 'claude-hist' }, ...extra as ThreadSessionEntry[]],
    } as any)
  }

  test('a dead record still in the registry is forked by its name', async () => {
    mk('fs-caller', 'fscaller')
    mk('fs-dead', 'fsdead', { claudeSessionId: 'cl-dead', worktree: { repo: '/repo', path: dir, branch: 'wt/x' }, deadAt: Date.now() })
    expect((await spawn({ fork_from: 'fsdead' })).isError).toBeFalsy()
    expect(launches[0].continuation).toEqual({ kind: 'fork-claude', claudeSessionId: 'cl-dead' })
    expect(registry.get(launches[0].sessionId)?.originFrom).toBe('fsdead')
  })

  test('a name known only from thread history is forked from its transcript\'s directory', async () => {
    mk('fs-caller', 'fscaller')
    historyOnly('fshist', 'cl-hist', 'fs-hist-thread')
    try {
      expect((await spawn({ fork_from: 'fshist' })).isError).toBeFalsy()
      expect(launches[0].continuation).toEqual({ kind: 'fork-claude', claudeSessionId: 'cl-hist' })
      expect(registry.get(launches[0].sessionId)?.originFrom).toBe('fshist')
      expect(launches[0].cwd).toBe(dir)
      expect(launches[0].model).toBe('claude-hist')
    } finally { threadRegistry.threads.delete('fs-hist-thread') }
  })

  test('a handed-off name forks the session that ran under it, not its live successor', async () => {
    mk('fs-caller', 'fscaller')
    historyOnly('fsold', 'cl-old', 'fs-ho-thread', [{ sessionId: 'fs-new', tmuxName: 'fsnew', originType: 'handoff', originFrom: 'fsold', startedAt: 3, messageCount: 0 }])
    mk('fs-new', 'fsnew', { threadId: 'fs-ho-thread', claudeSessionId: 'cl-new', worktree: { repo: '/repo', path: dir, branch: 'wt/x' } })
    registry.setThread('fs-ho-thread', 'fs-new')
    try {
      expect((await spawn({ fork_from: 'fsold' })).isError).toBeFalsy()
      expect(launches[0].continuation).toEqual({ kind: 'fork-claude', claudeSessionId: 'cl-old' })
      expect(registry.get(launches[0].sessionId)?.originFrom).toBe('fsold')
    } finally { threadRegistry.threads.delete('fs-ho-thread'); registry.deleteThread('fs-ho-thread') }
  })

  test('errors: unknown name, no conversation id, no predecessor, Codex source, worktree, gone directory', async () => {
    mk('fs-caller', 'fscaller')
    mk('fs-bare', 'fsbare')
    mk('fs-codex', 'fscodex', { engine: 'codex', codexThreadId: 'th-1', worktree: { repo: '/repo', path: dir, branch: 'wt/x' } })
    mk('fs-gone', 'fsgone', { claudeSessionId: 'cl-g', worktree: { repo: '/repo', path: join(dir, 'removed'), branch: 'wt/x' } })
    expect(await errorOf({ fork_from: 'nobody-here' })).toContain('no session named "nobody-here"')
    expect(await errorOf({ fork_from: 'fsbare' })).toContain('fsbare has no conversation id to fork')
    expect(await errorOf({ fork_from: 'predecessor' })).toContain('fscaller has no predecessor')
    expect(await errorOf({ fork_from: 'fscodex' })).toContain('fscodex runs on the Codex engine')
    expect(await errorOf({ fork_from: 'fscodex', worktree: 'hydra' })).toContain('cannot be combined with worktree')
    expect(await errorOf({ fork_from: 'fsgone' })).toContain(`launch directory ${join(dir, 'removed')} no longer exists`)
    expect(launches).toEqual([])
  })

  test('a Codex predecessor is refused the same way', async () => {
    mk('fs-caller', 'fscaller', { predecessor: { engine: 'codex', fork: { codexThreadId: 'th-2', codexHomeName: 'h', parentName: 'cxold' }, cwd: dir } })
    expect(await errorOf({ fork_from: 'predecessor' })).toContain('cxold runs on the Codex engine')
  })

  // Whether an engine's sessions can be forked is its profile's `forkable`; each source below is asked that, not matched by name.
  const UNFORKABLE = ENGINES.filter(e => !ENGINE_PROFILES[e].forkable)
  test.each(UNFORKABLE)('a session on the %s engine as the fork source is refused for its engine, with or without a conversation id', async (engine) => {
    const { label } = ENGINE_PROFILES[engine]
    const refusal = `the ${label} engine, and ${label} sessions cannot be forked — spawn fresh with read_thread instead`
    mk('fs-caller', 'fscaller')
    mk('fs-ru', 'fsrunbare', { engine })                                                                    // a live record with no id of its own
    mk('fs-rid', 'fsrunid', { engine, claudeSessionId: 'cl-x', codexThreadId: 'th-x', worktree: { repo: '/repo', path: dir, branch: 'wt/x' } })  // one that carries ids
    threadRegistry.threads.set('fs-uf-thread', {
      threadId: 'fs-uf-thread', topic: 't', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0,
      sessionHistory: [{ sessionId: 'fsufhist-sid', tmuxName: 'fsufhist', originType: 'spawn', startedAt: 1, endedAt: 2, messageCount: 0, engine, claudeSessionId: 'cl-x' }],
    } as any)
    try {
      for (const name of ['fsrunbare', 'fsrunid', 'fsufhist']) expect(await errorOf({ fork_from: name })).toContain(`${name} runs on ${refusal}`)
    } finally { threadRegistry.threads.delete('fs-uf-thread') }
    mk('fs-pred', 'fspred', { predecessor: { engine, fork: { claudeSessionId: 'cl-x', parentName: 'old' }, cwd: dir } })
    expect(await errorOf({ fork_from: 'predecessor' }, 'fs-pred')).toContain(`old runs on ${refusal}`)
    expect(launches).toEqual([])
  })

  describe('fork_from with a Claude conversation\'s sessionId', () => {
    const OLDER = '11111111-1111-4111-8111-111111111111'
    const NEWER = '22222222-2222-4222-8222-222222222222'
    const transcriptOnly = (id: string) => {
      const projectDir = join(fake.claudeDir, 'projects', projectDirName(dir))
      mkdirSync(projectDir, { recursive: true })
      writeFileSync(join(projectDir, `${id}.jsonl`), JSON.stringify({ type: 'user', cwd: dir }) + '\n')
    }
    // Claude's own trust, as `<config dir>/.claude.json` holds it.
    const configFile = join(CLAUDE_CONFIG, '.claude.json')
    let savedConfig: string | undefined
    const trust = (...folders: string[]) => writeFileSync(configFile, JSON.stringify({ projects: Object.fromEntries(folders.map(f => [f, { hasTrustDialogAccepted: true }])) }))
    beforeEach(() => { mkdirSync(CLAUDE_CONFIG, { recursive: true }); savedConfig = existsSync(configFile) ? readFileSync(configFile, 'utf8') : undefined; trust() })
    afterEach(() => { if (savedConfig === undefined) rmSync(configFile, { force: true }); else writeFileSync(configFile, savedConfig) })
    afterEach(() => { for (const id of [...threadRegistry.threads.keys()]) if (id.startsWith('fs-id-')) threadRegistry.threads.delete(id) })

    test('two conversations shared one name: each id forks its own, while the name forks the live one', async () => {
      mk('fs-caller', 'fscaller')
      historyOnly('fsshared', OLDER, 'fs-id-shared')
      mk('fs-live', 'fsshared', { claudeSessionId: NEWER, worktree: { repo: '/repo', path: dir, branch: 'wt/x' } })
      transcriptOnly(NEWER)
      for (const from of [OLDER, NEWER, 'fsshared']) expect((await spawn({ fork_from: from })).isError).toBeFalsy()
      expect(launches.map(l => l.continuation)).toEqual([OLDER, NEWER, NEWER].map(claudeSessionId => ({ kind: 'fork-claude', claudeSessionId })))
      expect(registry.get(launches[0].sessionId)?.originFrom).toBe('fsshared')
    })

    test('an id known only from thread history is forked in its folder, on its model', async () => {
      mk('fs-caller', 'fscaller')
      historyOnly('fsidhist', OLDER, 'fs-id-hist')
      expect((await spawn({ fork_from: OLDER })).isError).toBeFalsy()
      expect(launches[0]).toMatchObject({ continuation: { kind: 'fork-claude', claudeSessionId: OLDER }, cwd: dir, model: 'claude-hist' })
    })

    test('an id known only from its transcript is forked on Claude in the folder it names, whatever the spawn default; read_only is kept', async () => {
      const saved = process.env.HYDRA_MODEL
      process.env.HYDRA_MODEL = 'neon'
      try {
        mk('fs-caller', 'fscaller')
        transcriptOnly(OLDER)
        trust(realpathSync.native(dir))
        expect((await spawn({ fork_from: OLDER, read_only: true })).isError).toBeFalsy()
        expect(launches[0]).toMatchObject({ continuation: { kind: 'fork-claude', claudeSessionId: OLDER }, cwd: dir, disallowedTools: ['Edit', 'Write', 'NotebookEdit'] })
        expect(registry.get(launches[0].sessionId)).toMatchObject({ originFrom: 'conversation 11111111', disallowedTools: ['Edit', 'Write', 'NotebookEdit'] })
      } finally {
        if (saved === undefined) delete process.env.HYDRA_MODEL; else process.env.HYDRA_MODEL = saved
      }
    })

    test.each([['live', {}], ['ended', { deadAt: 1 }]])('an id whose transcript is gone is refused before a thread is made, though a %s record has it', async (_kind, over) => {
      const threads = threadCounter
      mk('fs-caller', 'fscaller')
      mk('fs-lost', 'fslost', { claudeSessionId: OLDER, worktree: { repo: '/repo', path: dir, branch: 'wt/x' }, ...over })
      expect(await errorOf({ fork_from: OLDER })).toContain('no transcript found for fslost — its conversation is gone')
      expect([launches.length, threadCounter]).toEqual([0, threads])
    })

    test('a conversation hydra has no record of is refused, before a thread is made, in a folder Claude does not trust; the folder stays untrusted', async () => {
      const threads = threadCounter
      mk('fs-caller', 'fscaller')
      transcriptOnly(OLDER)
      const before = readFileSync(configFile, 'utf8')
      const why = await errorOf({ fork_from: OLDER })
      expect(why).toContain(dir)
      expect(why).toContain('Claude does not trust')
      expect(why).toContain(`CLAUDE_CONFIG_DIR='${CLAUDE_CONFIG}' claude`)
      expect([launches.length, threadCounter, readFileSync(configFile, 'utf8')]).toEqual([0, threads, before])
    })

    test('a conversation hydra has a record of is forked whether or not Claude trusts its folder', async () => {
      mk('fs-caller', 'fscaller')
      historyOnly('fsuntrusted', OLDER, 'fs-id-untrusted')
      expect((await spawn({ fork_from: OLDER })).isError).toBeFalsy()
    })

    test('after /clear, a live session\'s new conversation is its own before its record catches up: its name and model', async () => {
      const fakeEngine = engines.claude as any
      fakeEngine.conversationNow = (s: { tmuxName: string }) => s.tmuxName === 'fscleared' ? NEWER : undefined
      try {
        mk('fs-caller', 'fscaller')
        mk('fs-cleared', 'fscleared', { claudeSessionId: OLDER, sessionMetadata: { model: 'claude-src-model', cwd: dir } as any })
        transcriptOnly(NEWER)
        expect((await spawn({ fork_from: NEWER })).isError).toBeFalsy()
        expect(launches[0]).toMatchObject({ continuation: { kind: 'fork-claude', claudeSessionId: NEWER }, cwd: dir, model: 'claude-src-model' })
        expect(registry.get(launches[0].sessionId)?.originFrom).toBe('fscleared')
        expect(registry.get('fs-cleared')?.claudeSessionId).toBe(OLDER)
      } finally { delete fakeEngine.conversationNow }
    })

    test('an id is matched in any case; a name that contains an id is a name', async () => {
      const ID = 'abcdefab-1111-4111-8111-abcdefabcdef'
      mk('fs-caller', 'fscaller')
      historyOnly('fsupper', ID, 'fs-id-upper')
      expect((await spawn({ fork_from: ID.toUpperCase() })).isError).toBeFalsy()
      expect(launches[0].continuation).toEqual({ kind: 'fork-claude', claudeSessionId: ID })
      for (const name of [`x${ID}`, `${ID}x`]) expect(await errorOf({ fork_from: name })).toContain(`no session named "${name}"`)
    })

    test('an id nothing has is an error, even when a session is named that', async () => {
      mk('fs-caller', 'fscaller')
      mk('fs-named', OLDER, { claudeSessionId: NEWER, worktree: { repo: '/repo', path: dir, branch: 'wt/x' } })
      expect(await errorOf({ fork_from: OLDER })).toContain(`no Claude conversation ${OLDER}`)
      expect(launches).toEqual([])
    })

    test('hydra\'s own session id is refused, saying which id is wanted: a live session\'s and an ended one\'s', async () => {
      mk('fs-caller', 'fscaller')
      const live = mk(OLDER, 'fsown', { claudeSessionId: 'cl-own', initiator: 'fs' })
      historyOnly('fsownhist', 'cl-own-hist', 'fs-id-own')
      threadRegistry.threads.get('fs-id-own')!.sessionHistory[0].sessionId = NEWER
      try {
        for (const [id, name] of [[OLDER, 'fsown'], [NEWER, 'fsownhist']]) {
          expect(await errorOf({ fork_from: id })).toContain(`${id} is hydra's own session id for ${name} — pass the Claude conversation's sessionId`)
        }
        expect(launches).toEqual([])
      } finally { registry.delete(live.sessionId) }
    })

    test.each(UNFORKABLE)('the id of a session on the %s engine is refused for its engine', async (engine) => {
      mk('fs-caller', 'fscaller')
      mk('fs-uf', 'fsunfork', { engine, claudeSessionId: OLDER, codexThreadId: NEWER })
      for (const id of [OLDER, NEWER]) expect(await errorOf({ fork_from: id })).toContain(`fsunfork runs on the ${ENGINE_PROFILES[engine].label} engine`)
      expect(launches).toEqual([])
    })

    // An id opens nothing a name does not: the same launch from a limited source, the same refusal to a limited caller.
    const POLICIES: [string, LaunchPolicy][] = [
      ['restricted', { specialist: 'fsops', id: 'p', restricted: true, workdir: '/tmp', tools: ['Read'], servers: [] }],
      ['write-confined', { specialist: 'fsgem', id: 'p', restricted: false, canOnlyWriteTo: { workdir: '/tmp', denyCommands: [], cannotRead: [], servers: [] } }],
    ]
    const launchOf = ({ sessionId, tmuxName, threadId, prompt, sessionToken, ...rest }: LaunchInput) => rest

    test.each(POLICIES)('a %s source, live or ended: its id starts the same session its name does', async (_kind, policy) => {
      mk('fs-caller', 'fscaller')
      mk('fs-lim', 'fslimited', { claudeSessionId: NEWER, policy, worktree: { repo: '/repo', path: dir, branch: 'wt/x' } })
      transcriptOnly(NEWER)
      historyOnly('fslimhist', OLDER, 'fs-id-lim')
      threadRegistry.threads.get('fs-id-lim')!.sessionHistory[0].policy = policy
      for (const from of ['fslimited', NEWER, 'fslimhist', OLDER]) expect((await spawn({ fork_from: from })).isError).toBeFalsy()
      const [liveByName, liveById, endedByName, endedById] = launches.map(launchOf)
      expect(liveById).toEqual(liveByName)
      expect(endedById).toEqual(endedByName)
    })

    test.each(POLICIES)('a %s caller is refused an id as it is a name', async (_kind, policy) => {
      mk('fs-lim', 'fslimited', { policy })
      mk('fs-src', 'fssrc', { claudeSessionId: OLDER, worktree: { repo: '/repo', path: dir, branch: 'wt/x' } })
      const byName = await errorOf({ fork_from: 'fssrc' }, 'fs-lim')
      expect(byName).toContain('spawn_session is not available')
      expect(await errorOf({ fork_from: OLDER }, 'fs-lim')).toBe(byName)
      expect(launches).toEqual([])
    })
  })

  test('a Claude session as the fork source is not refused for its engine', async () => {
    mk('fs-caller', 'fscaller')
    mk('fs-cl', 'fsclaude', { claudeSessionId: 'cl-ok', worktree: { repo: '/repo', path: dir, branch: 'wt/x' } })
    expect((await spawn({ fork_from: 'fsclaude' })).isError).toBeFalsy()
    expect(launches[0].continuation).toEqual({ kind: 'fork-claude', claudeSessionId: 'cl-ok' })
    expect(registry.get(launches[0].sessionId)?.originFrom).toBe('fsclaude')
  })

  test('a threaded fork whose source dir is gone fails before a thread exists', async () => {
    const calls: string[] = []
    const saved = { createThread: gateway.createThread, send: gateway.send }
    ;(gateway as any).createThread = async () => { calls.push('createThread'); return { id: 'fs-orphan' } }
    ;(gateway as any).send = async (c: string) => { calls.push(`send:${c}`); return { id: 'm', channelId: c } }
    try {
      mk('fs-caller', 'fscaller')
      mk('fs-gone', 'fsgone', { claudeSessionId: 'cl-g', worktree: { repo: '/repo', path: join(dir, 'removed'), branch: 'wt/x' } })
      expect(await errorOf({ fork_from: 'fsgone', chat_id: 'fs-chan' })).toContain(`launch directory ${join(dir, 'removed')} no longer exists`)
      expect(calls).toEqual([])
      expect(launches).toEqual([])
    } finally { Object.assign(gateway, saved) }
  })

  describe('authority over a fork belongs to its spawner', () => {
    const sent: { channel: string; text: string }[] = []
    const delivered: string[] = []
    let savedSend: typeof gateway.send
    let savedSendOrQueue: typeof transport.sendOrQueue
    let savedDeliver: typeof transport.deliver
    beforeEach(() => {
      sent.length = 0; delivered.length = 0
      savedSend = gateway.send; savedSendOrQueue = transport.sendOrQueue; savedDeliver = transport.deliver
      ;(gateway as any).send = async (channel: string, text: string) => { sent.push({ channel, text }); return { id: 'm', channelId: channel } }
      ;(transport as any).sendOrQueue = (sessionId: string) => { delivered.push(sessionId) }
      ;(transport as any).deliver = async (sessionId: string) => { delivered.push(sessionId); return { status: 'accepted' } }
    })
    afterEach(() => { (gateway as any).send = savedSend; (transport as any).sendOrQueue = savedSendOrQueue; (transport as any).deliver = savedDeliver })

    const deathNotices = () => sent.filter(m => / (died|killed)[ ,]/.test(m.text)).map(m => m.channel)
    const errText = (r: { content: { text: string }[] }) => r.content[0].text
    // Authorized peeks get past the check and fail later: these sessions have no tmux.
    const PEEK_ALLOWED = 'tmux not running'
    const privateSend = (from: string, target: string) => executeTool('send_to_thread', { target, type: 'result', text: 'r', visibility: 'private' }, from)
    const old = { createdAt: Date.now() - 60_000 }

    test('a live source can neither kill nor peek its fork; the spawner can, and gets the death notice', async () => {
      mk('fs-caller', 'fscaller', old)
      mk('fs-src', 'fssrc', { ...old, claudeSessionId: 'cl-src', worktree: { repo: '/repo', path: dir, branch: 'wt/x' } })
      expect((await spawn({ fork_from: 'fssrc' })).isError).toBeFalsy()
      const child = registry.get(launches[0].sessionId)!
      expect(child.originFrom).toBe('fssrc')  // lineage stays the source

      expect(errText(await executeTool('peek_session', { name: child.tmuxName }, 'fs-src') as any)).toContain('peek denied')
      expect(errText(await executeTool('peek_session', { name: child.tmuxName }, 'fs-caller') as any)).toContain(PEEK_ALLOWED)
      expect(errText(await executeTool('kill_session', { session_id: child.sessionId }, 'fs-src') as any)).toContain(`cannot kill ${child.tmuxName}`)
      expect(errText(await privateSend(child.sessionId, 'fssrc') as any)).toContain('"fssrc" is not your parent session')
      expect((await privateSend(child.sessionId, 'fscaller')).isError).toBeFalsy()
      expect(delivered).toEqual(['fs-caller'])

      expect((await executeTool('kill_session', { session_id: child.sessionId }, 'fs-caller')).isError).toBeFalsy()
      expect(deathNotices()).toEqual(['fs-caller-thread'])
    })

    test('fork_from="predecessor": the source is dead, and the spawner still gets the death notice', async () => {
      mk('fs-caller', 'fscaller', { ...old, predecessor: { engine: 'claude', fork: { claudeSessionId: 'cl-gone', parentName: 'fselder' }, cwd: dir } })
      expect((await spawn({ fork_from: 'predecessor' })).isError).toBeFalsy()
      const child = registry.get(launches[0].sessionId)!
      expect(child.originFrom).toBe('fselder')
      expect((await executeTool('kill_session', { session_id: child.sessionId }, 'fs-caller')).isError).toBeFalsy()
      expect(deathNotices()).toEqual(['fs-caller-thread'])
    })

    test('a human fork (no spawner) still answers to its source', async () => {
      mk('fs-src', 'fssrc', old)
      mk('fs-other', 'fsother', old)
      // The fork command names the source as parent (commands/thread.ts handleForkIntercept).
      await doSpawnSession('t', undefined, undefined, { forkFrom: { claudeSessionId: 'cl-src', parentName: 'fssrc' }, parentId: 'fs-src' })
      const child = registry.get(launches[0].sessionId)!
      expect(child.initiator).toBeUndefined()

      expect(errText(await executeTool('peek_session', { name: child.tmuxName }, 'fs-other') as any)).toContain('peek denied')
      expect(errText(await executeTool('peek_session', { name: child.tmuxName }, 'fs-src') as any)).toContain(PEEK_ALLOWED)
      expect(errText(await executeTool('kill_session', { session_id: child.sessionId }, 'fs-other') as any)).toContain(`cannot kill ${child.tmuxName}`)
      expect((await executeTool('kill_session', { session_id: child.sessionId }, 'fs-src')).isError).toBeFalsy()
      expect(deathNotices()).toEqual(['fs-src-thread'])
    })
  })

  test('a fork launches with its own new thread and its type, not its source\'s or its spawner\'s', async () => {
    mk('fs-caller', 'fscaller')
    mk('fs-src', 'fssrc', { claudeSessionId: 'cl-src', worktree: { repo: '/repo', path: dir, branch: 'wt/x' }, sessionMetadata: { model: 'claude-src-model', cwd: dir } as any })
    expect((await spawn({ fork_from: 'fssrc' })).isError).toBeFalsy()
    const child = registry.get(launches[0].sessionId)!
    expect(launches[0].threadId).toMatch(/^fs-spawned-thread-/)
    expect(launches[0].threadId).not.toBe(registry.get('fs-src')!.threadId)
    expect(launches[0].threadId).not.toBe(registry.get('fs-caller')!.threadId)
    expect([launches[0].threadId, launches[0].sessionType]).toEqual([child.threadId, child.sessionType])
  })

  test('read_only without fork_from reaches the launch too', async () => {
    mk('fs-caller', 'fscaller')
    expect((await spawn({ read_only: true })).isError).toBeFalsy()
    expect(launches[0].continuation).toBeUndefined()
    expect(launches[0].disallowedTools).toEqual(['Edit', 'Write', 'NotebookEdit'])
  })
})

describe('Claude fork argv', () => {
  let fake: FakeTmux
  beforeEach(() => { fake = withFakeTmux() })
  afterEach(() => fake.restore())

  const launchFork = async (disallowedTools?: string[]) => {
    const name = `fpargv${Math.random().toString(36).slice(2, 8)}`
    await new ClaudeEngine(transport).launch({ host: LOCAL_HOST,
      sessionId: `sid-${name}`, tmuxName: name, cwd: '/src/dir', originalCwd: '/spawn', model: 'm', prompt: 'P',
      continuation: { kind: 'fork-claude', claudeSessionId: 'cl-argv' }, ...(disallowedTools ? { disallowedTools } : {}),
    })
    return fake.calls().find(c => c.startsWith('new-session') && c.includes(name)) ?? ''
  }

  test('a resumed read_only fork keeps --disallowedTools and starts in its launch dir', async () => {
    const name = `fpresume${Math.random().toString(36).slice(2, 8)}`
    await new ClaudeEngine(transport).launch({ host: LOCAL_HOST,
      sessionId: `sid-${name}`, tmuxName: name, cwd: '/src/dir', originalCwd: '/spawn', model: 'm', prompt: 'P',
      continuation: { kind: 'resume-claude', claudeSessionId: 'cl-forked' }, disallowedTools: ['Edit', 'Write', 'NotebookEdit'],
    })
    const line = fake.calls().find(c => c.startsWith('new-session') && c.includes(name)) ?? ''
    expect(line).toContain("--resume 'cl-forked'")
    expect(line).toContain("--disallowedTools 'CronCreate,ScheduleWakeup,Edit,Write,NotebookEdit'")
    expect(line).toContain("cd '/src/dir'")
  })

  test('read_only puts --disallowedTools on the fork launch; without it only Claude\'s timers are off', async () => {
    const restricted = await launchFork(['Edit', 'Write', 'NotebookEdit'])
    expect(restricted).toContain("--resume 'cl-argv' --fork-session")
    expect(restricted).toContain("--disallowedTools 'CronCreate,ScheduleWakeup,Edit,Write,NotebookEdit'")
    expect(restricted).toContain("cd '/src/dir'")
    expect(await launchFork()).toContain("--disallowedTools 'CronCreate,ScheduleWakeup' ")
  })

  test('a fork exports the Claude session it continues; a fresh launch and a resume export none', async () => {
    expect(await launchFork()).toContain("export HYDRA_FORKED_FROM_CLAUDE_SESSION_ID='cl-argv'")
    for (const extra of [{}, { continuation: { kind: 'resume-claude' as const, claudeSessionId: 'cl-forked' } }]) {
      const name = `fplineage${Math.random().toString(36).slice(2, 8)}`
      await new ClaudeEngine(transport).launch({ host: LOCAL_HOST, sessionId: `sid-${name}`, tmuxName: name, cwd: '/src/dir', originalCwd: '/spawn', model: 'm', prompt: 'P', ...extra })
      const line = fake.calls().find(c => c.startsWith('new-session') && c.includes(name)) ?? ''
      expect(line).toContain(`export HYDRA_SESSION_ID='sid-${name}'`)
      expect(line).not.toContain('HYDRA_FORKED_FROM_CLAUDE_SESSION_ID')
    }
  })

  test('the spawn env names the session\'s thread and type; empty when unknown', async () => {
    const launchLine = async (extra: Partial<LaunchInput>) => {
      const name = `fpthread${Math.random().toString(36).slice(2, 8)}`
      await new ClaudeEngine(transport).launch({ host: LOCAL_HOST, sessionId: `sid-${name}`, tmuxName: name, cwd: '/src/dir', originalCwd: '/spawn', model: 'm', prompt: 'P', ...extra })
      return fake.calls().find(c => c.startsWith('new-session') && c.includes(name)) ?? ''
    }
    const line = await launchLine({ threadId: 'th-own', sessionType: 'thread_guest' })
    expect(line).toContain("export HYDRA_THREAD_ID='th-own'")
    expect(line).toContain("export HYDRA_SESSION_TYPE='thread_guest'")
    const bare = await launchLine({})
    expect(bare).toContain("export HYDRA_THREAD_ID=''")
    expect(bare).toContain("export HYDRA_SESSION_TYPE=''")
  })
})

test('isParentOf: by session id when set; legacy records by name, guarded against recycled names, lineage only for forks', () => {
  const t = 1_000_000
  const p = { sessionId: 'p1', tmuxName: 'pa', createdAt: t }
  expect(isParentOf(p, { parentId: 'p1', createdAt: t + 1 })).toBe(true)
  expect(isParentOf(p, { parentId: 'p2', initiator: 'pa', createdAt: t + 1 })).toBe(false)  // id wins over name
  expect(isParentOf(p, { parentId: null, initiator: 'pa', createdAt: t + 1 })).toBe(false)  // explicit: no parent
  // Legacy (no parentId):
  expect(isParentOf(p, { initiator: 'pa', createdAt: t + 1 })).toBe(true)
  expect(isParentOf({ ...p, createdAt: t + 2 }, { initiator: 'pa', createdAt: t + 1 })).toBe(false)  // recycled name, born later
  expect(isParentOf(p, { originType: 'fork', originFrom: 'pa', createdAt: t + 1 })).toBe(true)
  expect(isParentOf(p, { originType: 'handoff', originFrom: 'pa', createdAt: t + 1 })).toBe(false)
  expect(isParentOf(p, { originType: 'resurrect', originFrom: 'pa', createdAt: t + 1 })).toBe(false)
})

test('parentId survives persist and a reload, null included', () => {
  const file = join(STATE_DIR, 'sessions.json')
  const saved = existsSync(file) ? readFileSync(file, 'utf8') : null
  mk('fp-pid-1', 'pidone', { parentId: 'someone' })
  mk('fp-pid-2', 'pidtwo', { parentId: null })
  try {
    registry.persist()
    const reloaded = new SessionRegistry()
    expect(reloaded.get('fp-pid-1')?.parentId).toBe('someone')
    expect(reloaded.get('fp-pid-2')?.parentId).toBeNull()
  } finally {
    registry.delete('fp-pid-1'); registry.delete('fp-pid-2')
    if (saved === null) rmSync(file, { force: true }); else writeFileSync(file, saved)
  }
})
