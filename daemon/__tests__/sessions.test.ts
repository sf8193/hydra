import { describe, test, expect } from 'bun:test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from '../../infra/config.js'
import { authorityId, parentSessionOf, SessionRegistry, ThreadRegistry, SESSION_NAMES, sessionEmoji, ensureSessionType, type SessionInfo, type ThreadMetadata } from '../../sessions/registry.js'
import { _setTmuxForTesting } from '../../infra/tmux.js'
import { hosts } from '../../infra/host/pool.js'

// Suppress stderr
process.stderr.write = (() => true) as any

function makeInfo(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    sessionId: 'sid-1',
    topic: 'test topic',
    threadId: 'thread-1',
    createdAt: Date.now(),
    lastActive: Date.now(),
    tmuxName: 'spark',
    listening: false,
    ...overrides,
  } as SessionInfo // deliberately partial: no engine/adapter/sessionType, like a pre-backfill persisted record
}

function makeThread(overrides: Partial<ThreadMetadata> = {}): ThreadMetadata {
  return {
    threadId: 'thread-1',
    topic: 'test',
    respawnCount: 0,
    createdAt: Date.now(),
    lastActive: Date.now(),
    totalMessages: 0,
    sessionHistory: [],
    ...overrides,
  }
}

// Note: SessionRegistry constructor loads from STATE_DIR/sessions.json and checks tmux.
// Real sessions may exist on the host, so we test behaviors that are additive/relative.

describe('SessionRegistry', () => {
  test('dropArtifact removes a URL from every session\'s list, keeps the others, and persists only when something changed', () => {
    const file = join(STATE_DIR, 'sessions.json')
    const saved = existsSync(file) ? readFileSync(file, 'utf8') : null
    try {
      const reg = new SessionRegistry()
      reg.set('da-1', makeInfo({ sessionId: 'da-1', tmuxName: 'da-1', artifacts: ['https://x/pr/1', 'https://x/pr/2'] }))
      reg.set('da-2', makeInfo({ sessionId: 'da-2', tmuxName: 'da-2', artifacts: ['https://x/pr/1'] }))
      reg.set('da-3', makeInfo({ sessionId: 'da-3', tmuxName: 'da-3' }))
      let persists = 0
      const persist = reg.persist.bind(reg)
      reg.persist = () => { persists++; persist() }
      reg.dropArtifact('https://x/pr/1')
      expect(reg.get('da-1')!.artifacts).toEqual(['https://x/pr/2'])
      expect(reg.get('da-2')!.artifacts).toEqual([])
      expect(reg.get('da-3')!.artifacts).toBeUndefined()
      expect(persists).toBe(1)
      reg.dropArtifact('https://x/pr/none')
      expect(persists).toBe(1)
    } finally { if (saved === null) rmSync(file, { force: true }); else writeFileSync(file, saved) }
  })

  test('a record saved before `host` existed is on the local host', () => {
    const file = join(STATE_DIR, 'sessions.json')
    const saved = existsSync(file) ? readFileSync(file, 'utf8') : null
    try {
      writeFileSync(file, JSON.stringify([makeInfo({ sessionId: 'test-no-host', tmuxName: 'test-no-host' })]))   // makeInfo has no host: a pre-field record
      expect(hosts.of(new SessionRegistry().get('test-no-host')!)).toBe(hosts.local)
    } finally { if (saved === null) rmSync(file, { force: true }); else writeFileSync(file, saved) }
  })

  test('a persisted turnState (retired field) is dropped on load, not carried or re-persisted', () => {
    const file = join(STATE_DIR, 'sessions.json')
    const saved = existsSync(file) ? readFileSync(file, 'utf8') : null
    try {
      writeFileSync(file, JSON.stringify([{ ...makeInfo({ sessionId: 'test-retired-turnstate', tmuxName: 'test-retired-turnstate' }), turnState: 'working' }]))
      const reg = new SessionRegistry()
      expect((reg.get('test-retired-turnstate') as any).turnState).toBeUndefined()
      expect(readFileSync(file, 'utf8')).not.toContain('turnState')
    } finally { if (saved === null) rmSync(file, { force: true }); else writeFileSync(file, saved) }
  })

  test('a record with the three old worktree fields loads as one `worktree`; saved, it carries `worktree` alone', () => {
    const file = join(STATE_DIR, 'sessions.json')
    const saved = existsSync(file) ? readFileSync(file, 'utf8') : null
    try {
      const old = { worktreeRepo: '/r', worktreePath: '/p', worktreeBranch: 'wt/b' }
      writeFileSync(file, JSON.stringify([{ ...makeInfo({ sessionId: 'test-wt-old', tmuxName: 'test-wt-old' }), ...old }]))
      const reg = new SessionRegistry()
      expect(reg.get('test-wt-old')!.worktree).toEqual({ repo: '/r', path: '/p', branch: 'wt/b' })
      reg.persist()
      const written = JSON.parse(readFileSync(file, 'utf8')).find((r: SessionInfo) => r.sessionId === 'test-wt-old')
      expect(written.worktree).toEqual({ repo: '/r', path: '/p', branch: 'wt/b' })
      for (const k of Object.keys(old)) expect(written).not.toHaveProperty(k)
      expect(new SessionRegistry().get('test-wt-old')!.worktree).toEqual(written.worktree)   // the loader (unchanged from main) reads `worktree` first
    } finally { if (saved === null) rmSync(file, { force: true }); else writeFileSync(file, saved) }
  })

  // Guards: a specialist's record with `parentId: null` (the form a fill now writes, where it used to inherit the placeholder's parent) not
  // loading, or an older build giving it a parent back. `null` is the existing "no parent" form: the loader keeps it and authorityId and
  // parentSessionOf (what recovery and /home read) answer none, even with a session in the registry that a legacy name match could pick.
  test('a record with parentId null loads, round-trips, and has no parent for recovery or /home', () => {
    const file = join(STATE_DIR, 'sessions.json')
    const saved = existsSync(file) ? readFileSync(file, 'utf8') : null
    try {
      writeFileSync(file, JSON.stringify([
        { ...makeInfo({ sessionId: 'test-sp-owner', tmuxName: 'test-sp-owner' }) },
        { ...makeInfo({ sessionId: 'test-sp-new', tmuxName: 'test-sp-new' }), parentId: null, policy: { specialist: 'ops', restricted: false, id: 'operator' } },
      ]))
      const reg = new SessionRegistry()
      const info = reg.get('test-sp-new')!
      expect(info.parentId).toBeNull()
      expect(authorityId(info)).toBeNull()
      expect(parentSessionOf(info)).toBeUndefined()
      reg.persist()
      expect(new SessionRegistry().get('test-sp-new')!.parentId).toBeNull()
    } finally { if (saved === null) rmSync(file, { force: true }); else writeFileSync(file, saved) }
  })

  // Guards: the overview on a stored progress breaking a load either way. The loader reads `progress` as stored and never looks inside
  // it, so a build from before the overview loads a record that has one (its four fields intact, the rest ignored), and this build
  // loads a record that has none.
  test('a stored progress loads with or without an overview; the four older fields are the same either way', () => {
    const file = join(STATE_DIR, 'sessions.json')
    const saved = existsSync(file) ? readFileSync(file, 'utf8') : null
    try {
      const old = { inFlight: 'a', next: 'b', needsYou: ['c'], at: 7 }
      const overview = { at: 9, lead: 'l', items: [{ key: 'k', move: 'm', holder: 'you' as const, since: 5, seen: 6, links: ['https://a.b/c'] }] }
      writeFileSync(file, JSON.stringify([
        { ...makeInfo({ sessionId: 'test-pr-old', tmuxName: 'test-pr-old' }), progress: old },
        { ...makeInfo({ sessionId: 'test-pr-new', tmuxName: 'test-pr-new' }), progress: { ...old, overview } },
      ]))
      const reg = new SessionRegistry()
      expect(reg.get('test-pr-old')!.progress).toEqual(old)
      expect(reg.get('test-pr-new')!.progress).toEqual({ ...old, overview })
      const { overview: _o, ...asOldBuildReadsIt } = reg.get('test-pr-new')!.progress!
      expect(asOldBuildReadsIt).toEqual(old)
      reg.persist()
      expect(new SessionRegistry().get('test-pr-new')!.progress).toEqual({ ...old, overview })
    } finally { if (saved === null) rmSync(file, { force: true }); else writeFileSync(file, saved) }
  })

  test('a tmux that does not answer at load leaves each record as it was saved: a dead one stays dead', () => {
    const file = join(STATE_DIR, 'sessions.json')
    const saved = existsSync(file) ? readFileSync(file, 'utf8') : null
    const deadAt = Date.now() - 60_000
    // Every tmux call times out: no tmux is touched.
    _setTmuxForTesting({ exec: (() => { throw Object.assign(new Error('tmux ETIMEDOUT'), { code: 'ETIMEDOUT' }) }) as any })
    try {
      writeFileSync(file, JSON.stringify([
        makeInfo({ sessionId: 'test-hold-dead', tmuxName: 'test-hold-dead', threadId: 'thread-hold-dead', deadAt }),
        makeInfo({ sessionId: 'test-hold-live', tmuxName: 'test-hold-live', threadId: 'thread-hold-live' }),
      ]))
      const reg = new SessionRegistry()
      expect(reg.get('test-hold-dead')!.deadAt).toBe(deadAt)
      expect(reg.get('test-hold-live')!.deadAt).toBeUndefined()
      expect(JSON.parse(readFileSync(file, 'utf8')).find((r: SessionInfo) => r.sessionId === 'test-hold-dead').deadAt).toBe(deadAt)
    } finally {
      _setTmuxForTesting()
      if (saved === null) rmSync(file, { force: true }); else writeFileSync(file, saved)
    }
  })

  test('set and get', () => {
    const reg = new SessionRegistry()
    const baseline = reg.size
    const info = makeInfo({ sessionId: 'test-set-get' })
    reg.set('test-set-get', info)
    expect(reg.get('test-set-get')).toBe(info)
    expect(reg.has('test-set-get')).toBe(true)
    expect(reg.size).toBe(baseline + 1)
  })

  test('delete removes session', () => {
    const reg = new SessionRegistry()
    const id = 'test-delete-' + Date.now()
    reg.set(id, makeInfo({ sessionId: id }))
    expect(reg.has(id)).toBe(true)
    reg.delete(id)
    expect(reg.has(id)).toBe(false)
  })

  test('thread mapping', () => {
    const reg = new SessionRegistry()
    reg.setThread('thread-42', 'sid-1')
    expect(reg.getByThread('thread-42')).toBe('sid-1')
    reg.deleteThread('thread-42')
    expect(reg.getByThread('thread-42')).toBeUndefined()
  })

  test('resolveThreadSessionFromMsg finds session by channelId', () => {
    const reg = new SessionRegistry()
    const info = makeInfo({ sessionId: 'sid-resolve-1', threadId: 'thread-99' })
    reg.set('sid-resolve-1', info)
    reg.setThread('thread-99', 'sid-resolve-1')

    const found = reg.resolveThreadSessionFromMsg({ channelId: 'thread-99', effectiveThreadId: null, isThread: true })
    expect(found).toBe(info)
  })

  test('resolveThreadSessionFromMsg finds session by effectiveThreadId', () => {
    const reg = new SessionRegistry()
    const info = makeInfo({ sessionId: 'sid-resolve-2', threadId: 'thread-100' })
    reg.set('sid-resolve-2', info)
    reg.setThread('thread-100', 'sid-resolve-2')

    const found = reg.resolveThreadSessionFromMsg({ channelId: 'unknown-channel', effectiveThreadId: 'thread-100', isThread: true })
    expect(found).toBe(info)
  })

  test('resolveThreadSessionFromMsg returns null when isThread=false', () => {
    const reg = new SessionRegistry()
    const id = 'sid-resolve-3'
    reg.set(id, makeInfo({ sessionId: id, threadId: 'thread-101' }))
    reg.setThread('thread-101', id)

    expect(reg.resolveThreadSessionFromMsg({ channelId: 'thread-101', effectiveThreadId: null, isThread: false })).toBeNull()
  })

  test('resolveThreadSessionFromMsg returns null when not found', () => {
    const reg = new SessionRegistry()
    expect(reg.resolveThreadSessionFromMsg({ channelId: 'nonexistent-thread-xyz', effectiveThreadId: null, isThread: true })).toBeNull()
  })
})

describe('SessionRegistry.pickSessionName reuse', () => {
  test('a recovered session keeps its old name unless another session took it', () => {
    const reg = new SessionRegistry()
    reg.set('sid-dead', makeInfo({ sessionId: 'sid-dead', tmuxName: 'reuse-me', deadAt: 1 }))
    const reuse = { name: 'reuse-me', replacing: 'sid-dead' }
    expect(reg.pickSessionName(reuse)).toBe('reuse-me')
    expect(reg.pickSessionName()).not.toBe('reuse-me')

    reg.set('sid-thief', makeInfo({ sessionId: 'sid-thief', tmuxName: 'reuse-me' }))
    expect(reg.pickSessionName(reuse)).not.toBe('reuse-me')
  })
})

describe('a new session gets the least recently used name', () => {
  const entry = (tmuxName: string, startedAt: number, endedAt?: number) => ({ sessionId: `sid-${tmuxName}-${startedAt}`, tmuxName, originType: 'spawn' as const, engine: 'claude' as const, startedAt, messageCount: 0, ...(endedAt !== undefined && { endedAt }) })

  test('lastUsedByName: the latest end of a name across threads; an entry with no end counts from its start', () => {
    const tr = new ThreadRegistry()
    tr.threads.set('t1', makeThread({ threadId: 't1', sessionHistory: [entry('a', 100, 500), entry('b', 200), entry('a', 50, 300)] }))
    tr.threads.set('t2', makeThread({ threadId: 't2', sessionHistory: [entry('a', 350, 400), entry('c', 10, 20)] }))
    expect([...tr.lastUsedByName()].sort()).toEqual([['a', 500], ['b', 200], ['c', 20]])
  })

  test('a name never used comes first, in catalog order, whatever the others\' last use', () => {
    const reg = new SessionRegistry()
    const used = new Map(SESSION_NAMES.slice(0, 3).map((n, i) => [n, 1000 + i]))
    expect(reg.pickSessionName(undefined, used)).toBe(SESSION_NAMES[3])
    expect(reg.pickSessionName(undefined, new Map())).toBe(SESSION_NAMES[0])
  })

  test('with every name used, the one whose last session ended longest ago', () => {
    const reg = new SessionRegistry()
    const last = new Map(SESSION_NAMES.map((n, i) => [n, 10_000 + i * 10]))
    last.set(SESSION_NAMES[7], 5)
    expect(reg.pickSessionName(undefined, last)).toBe(SESSION_NAMES[7])
    last.set(SESSION_NAMES[7], 99_999)
    expect(reg.pickSessionName(undefined, last)).toBe(SESSION_NAMES[0])
  })

  test('a name a live session holds is skipped, however long ago it was last used', () => {
    const reg = new SessionRegistry()
    const last = new Map(SESSION_NAMES.map((n, i) => [n, 10_000 + i]))
    last.set(SESSION_NAMES[4], 1)
    reg.set('sid-live', makeInfo({ sessionId: 'sid-live', tmuxName: SESSION_NAMES[4] }))
    expect(reg.pickSessionName(undefined, last)).toBe(SESSION_NAMES[0])
  })

  test('a recovered session still gets its old name back, however recently it was used', () => {
    const reg = new SessionRegistry()
    reg.set('sid-dead', makeInfo({ sessionId: 'sid-dead', tmuxName: 'reuse-me', deadAt: 1 }))
    expect(reg.pickSessionName({ name: 'reuse-me', replacing: 'sid-dead' }, new Map([['reuse-me', Date.now()]]))).toBe('reuse-me')
  })

  test('only when every catalog name is held live is the name session-<hex>', () => {
    const reg = new SessionRegistry()
    SESSION_NAMES.forEach((n, i) => reg.set(`sid-${i}`, makeInfo({ sessionId: `sid-${i}`, tmuxName: n, threadId: `th-${i}` })))
    const name = reg.pickSessionName(undefined, new Map())
    expect(name).toMatch(/^session-[0-9a-f]{6}$/)
    expect(SESSION_NAMES).not.toContain(name)
    reg.delete('sid-5')
    expect(reg.pickSessionName(undefined, new Map())).toBe(SESSION_NAMES[5])
  })
})

describe('SessionRegistry.claimSessionName', () => {
  test('gives the requested name, also when a dead record being replaced held it, and refuses a taken one', () => {
    const reg = new SessionRegistry()
    expect(reg.claimSessionName('claim-me')).toBe('claim-me')
    reg.set('sid-dead', makeInfo({ sessionId: 'sid-dead', tmuxName: 'claim-me', deadAt: 1 }))
    expect(() => reg.claimSessionName('claim-me')).toThrow(/already in use/)
    expect(reg.claimSessionName('claim-me', 'sid-dead')).toBe('claim-me')
    reg.set('sid-live', makeInfo({ sessionId: 'sid-live', tmuxName: 'claim-me' }))
    expect(() => reg.claimSessionName('claim-me', 'sid-dead')).toThrow(/already in use/)
  })

  test('refuses a name recovery has reserved for its own respawn', () => {
    const reg = new SessionRegistry()
    reg.reservedNames.add('held-by-recovery')
    expect(() => reg.claimSessionName('held-by-recovery')).toThrow(/already in use/)
  })
})

describe('ThreadRegistry', () => {
  test('set and get', () => {
    const tr = new ThreadRegistry()
    const info = makeThread({ threadId: 'thread-tr-1' })
    tr.set('thread-tr-1', info)
    expect(tr.get('thread-tr-1')).toBe(info)
    expect(tr.has('thread-tr-1')).toBe(true)
    expect(tr.size).toBe(1)
  })

  test('delete removes thread', () => {
    const tr = new ThreadRegistry()
    const info = makeThread({ threadId: 'thread-tr-2' })
    tr.set('thread-tr-2', info)
    expect(tr.has('thread-tr-2')).toBe(true)
    tr.delete('thread-tr-2')
    expect(tr.has('thread-tr-2')).toBe(false)
  })

  test('boot creates threads from sessions', () => {
    const tr = new ThreadRegistry()
    const reg = new SessionRegistry()
    reg.set('sid-boot-1', makeInfo({ sessionId: 'sid-boot-1', threadId: 'thread-boot-1', topic: 'boot test' }))
    tr.boot(reg)
    const thread = tr.get('thread-boot-1')
    expect(thread).toBeDefined()
    expect(thread!.topic).toBe('boot test')
    expect(thread!.sessionHistory).toHaveLength(1)
    expect(thread!.sessionHistory[0].sessionId).toBe('sid-boot-1')
  })

  // Guards: a history entry without its record's policy, so the ended session reads as unconfined.
  test('boot keeps the session\'s policy on a backfilled entry, and adds it to one already there without it', () => {
    const tr = new ThreadRegistry()
    const reg = new SessionRegistry()
    const policy: SessionInfo['policy'] = { specialist: 'x', id: '1', restricted: false }
    reg.set('sid-new', makeInfo({ sessionId: 'sid-new', threadId: 'thread-new', policy }))
    reg.set('sid-old', makeInfo({ sessionId: 'sid-old', threadId: 'thread-old', policy }))
    tr.set('thread-old', makeThread({ threadId: 'thread-old', sessionHistory: [{ sessionId: 'sid-old', tmuxName: 'spark', originType: 'spawn', engine: 'claude', startedAt: 1, messageCount: 0 }] }))
    tr.boot(reg)
    for (const id of ['thread-new', 'thread-old']) expect(tr.get(id)!.sessionHistory[0]!.policy).toEqual(policy)
  })

  test('boot skips join members', () => {
    const tr = new ThreadRegistry()
    const reg = new SessionRegistry()
    reg.set('sid-join', makeInfo({ sessionId: 'sid-join', threadId: 'thread-join', sessionType: 'thread_guest' }))
    tr.boot(reg)
    expect(tr.has('thread-join')).toBe(false)
  })

  test('boot sets parentChannelId from anchorChannelId on new threads', () => {
    const tr = new ThreadRegistry()
    const reg = new SessionRegistry()
    reg.set('sid-p', makeInfo({ sessionId: 'sid-p', threadId: 'thread-p', anchorChannelId: 'channel-123' }))
    tr.boot(reg)
    expect(tr.get('thread-p')!.parentChannelId).toBe('channel-123')
  })

  test('boot backfills parentChannelId on existing threads missing it', () => {
    const tr = new ThreadRegistry()
    const existing = makeThread({ threadId: 'thread-bf', anchorChannelId: 'channel-456' })
    expect(existing.parentChannelId).toBeUndefined()
    tr.set('thread-bf', existing)
    const reg = new SessionRegistry()
    tr.boot(reg)
    expect(tr.get('thread-bf')!.parentChannelId).toBe('channel-456')
  })

  test('boot does not overwrite existing parentChannelId', () => {
    const tr = new ThreadRegistry()
    const existing = makeThread({ threadId: 'thread-keep', anchorChannelId: 'channel-old', parentChannelId: 'channel-original' })
    tr.set('thread-keep', existing)
    const reg = new SessionRegistry()
    tr.boot(reg)
    expect(tr.get('thread-keep')!.parentChannelId).toBe('channel-original')
  })

  test('boot does not overwrite existing threads', () => {
    const tr = new ThreadRegistry()
    const existing = makeThread({ threadId: 'thread-existing', topic: 'original topic', respawnCount: 3, totalMessages: 10 })
    tr.set('thread-existing', existing)
    const reg = new SessionRegistry()
    reg.set('sid-ex', makeInfo({ sessionId: 'sid-ex', threadId: 'thread-existing', topic: 'new topic' }))
    tr.boot(reg)
    expect(tr.get('thread-existing')!.topic).toBe('original topic')
    expect(tr.get('thread-existing')!.respawnCount).toBe(3)
  })
})

describe('ensureSessionType', () => {
  test('session without sessionType gets thread_owner by default', () => {
    const info = makeInfo({ sessionId: 'test-type-owner' })
    delete (info as Partial<SessionInfo>).sessionType // simulate a legacy record
    ensureSessionType(info)
    expect(info.sessionType).toBe('thread_owner')
  })

  test('session with existing sessionType is not overwritten', () => {
    const info = makeInfo({ sessionId: 'test-type-keep', sessionType: 'thread_guest' })
    ensureSessionType(info)
    expect(info.sessionType).toBe('thread_guest')
  })
})

describe('sessionEmoji', () => {
  test('known names return correct emoji', () => {
    expect(sessionEmoji('drift')).toBe('\uD83C\uDF0A') // wave
    expect(sessionEmoji('flint')).toBe('\uD83E\uDEA8') // rock
    expect(sessionEmoji('bloom')).toBe('\uD83C\uDF38') // blossom
  })

  test('unknown name returns default', () => {
    expect(sessionEmoji('unknown-name')).toBe('\uD83D\uDD39') // small blue diamond
  })
})

// contract PR-0 S0.1: adapter is required, so boot's reattach is what supplies it.
describe('reattachAdapters', () => {
  test("every record gets its engine's adapter; a record without an engine gets Claude's", async () => {
    const { registry, reattachAdapters } = await import('../../sessions/registry.js')
    const { engines, resolveEngine } = await import('../../sessions/engine-instances.js')
    // reattach walks the whole shared registry: put back what other files left there.
    const saved = [...registry.values()].map(i => [i, i.adapter] as const)
    const seeded = [['ra-claude', 'claude'], ['ra-codex', 'codex'], ['ra-none', undefined]] as const
    for (const [id, engine] of seeded) registry.set(id, { ...makeInfo({ sessionId: id, threadId: id }), engine } as SessionInfo)
    try {
      reattachAdapters(resolveEngine)
      expect(registry.get('ra-claude')!.adapter).toBe(engines.claude)
      expect(registry.get('ra-codex')!.adapter).toBe(engines.codex)
      expect(registry.get('ra-none')!.adapter).toBe(engines.claude)
    } finally {
      for (const [id] of seeded) registry.delete(id)
      for (const [info, adapter] of saved) info.adapter = adapter
    }
  })
})
