import * as discord from 'discord.js'
// An ended session's thread: a deliberate end repaints it ✅ and archives it; a crash, a handoff, a replacement and a resumable idle end do not.
// Four layers, each pinned here: the decision (`endMark`, per end path), the repaint-then-archive order in killSession, a gateway with no
// `archiveThread`, and Discord's one-edit rename+archive and its unarchive on a revive.

import { describe, expect, test } from 'bun:test'
import { registry, threadRegistry } from '../../sessions/registry.js'
import type { SessionInfo } from '../../sessions/registry.js'
import { existsSync, mkdtempSync, writeFileSync } from 'fs'
import { join } from 'path'
import { fixtureRoot, git, gitCommit, gitInit } from './git-fixture.js'
import { afterAll } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { killSession } from '../../app/lifecycle/kill.js'
import type { SessionEnd } from '../../app/parent-notice.js'
import { DiscordGateway } from '../../gateways/discord.js'
import { formatThreadName } from '../../gateways/discord-thread-name.js'
import { slackSessionStatus, slackSessionTitles } from '../../gateways/slack.js'

process.stderr.write = (() => true) as any

const mk = (id: string, extra = {}): SessionInfo => ({
  sessionId: id, tmuxName: id, topic: 't', threadId: `t-${id}`, createdAt: Date.now(), lastActive: Date.now(),
  listening: false, engine: 'claude', adapter: { stop: async () => {}, liveness: (i: any) => i.deadAt ? 'dead' : 'alive', isConnected: () => false, usage: () => null }, sessionType: 'thread_owner', ...extra,
} as any)

// Every way a session ends, with the options its caller passes (the call sites are listed in the PR).
const PATHS: Array<{ path: string; ended: SessionEnd | undefined; opts?: { keepRecord?: boolean; keepWatches?: boolean }; mark: 'done' | 'killed' | 'crashed' }> = [
  { path: 'kill by a person (chat, CLI, reaction)', ended: 'killed', mark: 'done' },
  { path: 'kill by a parent (kill_session tool)', ended: 'killed', mark: 'done' },
  { path: 'anchor message deleted', ended: 'killed', mark: 'done' },
  { path: 'phase-budget reap', ended: 'killed by hydra', mark: 'done' },
  { path: 'idle reap, not resumable', ended: 'killed by hydra', mark: 'done' },
  { path: 'protocol closing / complete / phase ended / cancelled', ended: 'killed by hydra', mark: 'done' },
  { path: 'idle reap, resumable (keepRecord)', ended: 'killed by hydra', opts: { keepRecord: true }, mark: 'killed' },
  { path: 'replaced by a new spawn (keepWatches)', ended: 'killed by hydra', opts: { keepWatches: true }, mark: 'killed' },
  { path: 'resume health check failed (keepWatches)', ended: 'died from crash', opts: { keepWatches: true }, mark: 'crashed' },
  { path: 'launch verification refused (keepWatches)', ended: 'killed by hydra', opts: { keepWatches: true }, mark: 'killed' },
  { path: 'handoff', ended: 'handed off', opts: { keepWatches: true }, mark: 'killed' },
  { path: 'kill_and_respawn handoff', ended: 'handed off', opts: { keepWatches: true }, mark: 'killed' },
  { path: 'recovery of a crashed orphan', ended: 'died from crash', opts: { keepWatches: true }, mark: 'crashed' },
  { path: 'kill and destroy (the thread is deleted)', ended: 'killed & destroyed', mark: 'killed' },
  { path: 'an end nobody classified', ended: undefined, mark: 'killed' },
]

/** The archive waits for the kill's worktree cleanup, so it lands a little after killSession returns. */
async function killed(...args: Parameters<typeof killSession>): Promise<void> { await killSession(...args); await Bun.sleep(40) }

async function quietly(run: (seen: string[]) => Promise<void>, archive: ((t: string) => Promise<void>) | 'absent') {
  const seen: string[] = []
  const orig = { send: gateway.send, visual: (gateway as any).updateSessionVisual, archive: (gateway as any).archiveThread, rp: registry.persist, tp: threadRegistry.persist, isThreadId: gateway.isThreadId }
  ;(gateway as any).send = async () => ({ id: 'm' })
  ;(gateway as any).isThreadId = () => true
  ;(gateway as any).updateSessionVisual = async (t: string, o: { state: string }) => { seen.push(`paint:${o.state}:${t}`) }
  if (archive === 'absent') delete (gateway as any).archiveThread
  else (gateway as any).archiveThread = async (t: string) => { seen.push(`archive:${t}`); await archive(t) }
  ;(registry as any).persist = () => {}; (threadRegistry as any).persist = () => {}
  try { await run(seen) } finally {
    ;(gateway as any).send = orig.send; (gateway as any).updateSessionVisual = orig.visual; (gateway as any).archiveThread = orig.archive
    ;(gateway as any).isThreadId = orig.isThreadId; (registry as any).persist = orig.rp; (threadRegistry as any).persist = orig.tp
  }
}

describe('each end path: its mark, and whether its thread is archived', () => {
  let n = 0
  for (const p of PATHS) {
    test(`${p.path} → ${p.mark}${p.mark === 'done' ? ', archived' : ', not archived'}`, async () => {
      await quietly(async seen => {
        const s = mk(`ep-${++n}`); registry.set(s.sessionId, s); registry.setThread(s.threadId, s.sessionId)
        await killed(s, 'x', { ...p.opts, ended: p.ended })
        expect(seen).toEqual(p.mark === 'done' ? [`paint:done:${s.threadId}`, `archive:${s.threadId}`] : [`paint:${p.mark}:${s.threadId}`])
      }, async () => {})
    })
  }

  test('a guest speaks for no thread: nothing is painted or archived', async () => {
    await quietly(async seen => {
      const s = mk('ep-g', { sessionType: 'thread_guest' }); registry.set(s.sessionId, s)
      await killed(s, 'x', { ended: 'killed' })
      expect(seen).toEqual([])
    }, async () => {})
  })

  test('a record a successor replaced is not archived', async () => {
    await quietly(async seen => {
      const old = mk('ep-old', { threadId: 'shared', deadAt: Date.now() - 1 }); const next = mk('ep-old', { sessionId: 'ep-next', threadId: 'shared', createdAt: Date.now() + 1 })
      registry.set(old.sessionId, old); registry.set(next.sessionId, next); registry.setThread('shared', next.sessionId)
      await killed(old, 'x', { ended: 'killed' })
      expect(seen.some(l => l.startsWith('archive:'))).toBe(false)
      registry.delete(next.sessionId)
    }, async () => {})
  })
})

describe('killSession: repaint first, then archive', () => {
  test('a deliberate end paints done and then archives its thread', async () => {
    await quietly(async seen => {
      const s = mk('ka-1'); registry.set(s.sessionId, s); registry.setThread(s.threadId, s.sessionId)
      await killed(s, 'session ended', { ended: 'killed' })
      expect(seen).toEqual([`paint:done:${s.threadId}`, `archive:${s.threadId}`])
    }, async () => {})
  })

  test('a crash-style end, a handoff and a resumable idle end paint but do not archive', async () => {
    await quietly(async seen => {
      for (const [id, opts, state] of [
        ['ka-crash', { ended: 'died from crash' as const, keepWatches: true }, 'crashed'],
        ['ka-hand', { ended: 'handed off' as const, keepWatches: true }, 'killed'],
        ['ka-idle', { ended: 'killed by hydra' as const, keepRecord: true }, 'killed'],
      ] as const) {
        const s = mk(id); registry.set(s.sessionId, s); registry.setThread(s.threadId, s.sessionId)
        await killed(s, 'x', opts)
        expect(seen.at(-1)).toBe(`paint:${state}:${s.threadId}`)
      }
      expect(seen.some(l => l.startsWith('archive:'))).toBe(false)
    }, async () => {})
  })

  test('a gateway with no archiveThread (Slack) ends the session without error, and still paints done', async () => {
    await quietly(async seen => {
      const s = mk('ka-slack'); registry.set(s.sessionId, s); registry.setThread(s.threadId, s.sessionId)
      await killed(s, 'session ended', { ended: 'killed' })
      expect(seen).toEqual([`paint:done:${s.threadId}`])
      expect(registry.get(s.sessionId)).toBeUndefined()
    }, 'absent')
  })

  test('an archive that fails is logged, and the kill still completes', async () => {
    await quietly(async () => {
      const s = mk('ka-fail'); registry.set(s.sessionId, s); registry.setThread(s.threadId, s.sessionId)
      await killed(s, 'session ended', { ended: 'killed' })
      expect(registry.get(s.sessionId)).toBeUndefined()
    }, async () => { throw new Error('boom') })
  })
})

describe('the done mark', () => {
  const base = { state: 'live' as const, emoji: '🔣', sessionName: 'glyph', description: 'fixing auth middleware' }
  test('Discord: done reads ✅ where killed reads ☠️ and crashed 💥, all high priority, position grammar unchanged', () => {
    expect(formatThreadName({ ...base, state: 'done' })).toEqual({ name: '› ✅ fixing auth middleware · glyph', priority: 'high' })
    expect(formatThreadName({ ...base, state: 'killed' }).name).toBe('› ☠️ fixing auth middleware · glyph')
    expect(formatThreadName({ ...base, state: 'crashed' }).name).toBe('› 💥 fixing auth middleware · glyph')
    expect(formatThreadName({ ...base, state: 'done', respawnCount: 2, paused: true }).name).toBe('› ✅ fixing auth middleware · glyph²')
  })
  test('Slack: done closes the session and reads ✅', () => {
    expect(slackSessionStatus('done')).toBe('closed')
    expect(slackSessionTitles({ ...base, state: 'done' })[0]).toStartWith('✅ ')
  })
})

// A fake Discord client: a thread that remembers what was done to it.
function fakeDiscord(archived: boolean) {
  const gw = new DiscordGateway()
  const calls: string[] = []
  const thread = {
    archived, name: 'old',
    isThread: () => true, isTextBased: () => true,
    edit: async (p: { name?: string; archived?: boolean }) => { calls.push(`edit:${JSON.stringify(p)}`); if (p.archived !== undefined) thread.archived = p.archived; if (p.name !== undefined) thread.name = p.name },
    setArchived: async (v: boolean) => { calls.push(`setArchived:${v}`); thread.archived = v },
    send: async () => { calls.push(`send:archived=${thread.archived}`); return { id: 'm1', channelId: 'th' } },
  }
  ;(gw as any).conn = { discord, client: { channels: { fetch: async () => thread }, user: { id: 'bot' } } }
  ;(gw as any).threadEditQueue.drainMs = DRAIN_MS
  return { gw, calls, thread }
}
const tick = (ms = 10) => new Promise(r => setTimeout(r, ms))
const DRAIN_MS = 250
const DRAIN = DRAIN_MS * 2 // past one queue drain interval

describe('Discord: one edit, then unarchive on a revive', () => {
  test('the done repaint goes first, and the archive is its own edit one drain interval later', async () => {
    const { gw, calls } = fakeDiscord(false)
    await gw.updateSessionVisual('th', { state: 'done', emoji: '🔣', sessionName: 'glyph', description: 'work' })
    await gw.archiveThread('th')
    await tick(DRAIN)
    expect(calls).toEqual([`edit:${JSON.stringify({ name: '› ✅ work · glyph' })}`, `edit:${JSON.stringify({ archived: true })}`])
  })

  test('when the queue is busy and both are still waiting, the rename and the archive leave as one edit', async () => {
    const { gw, calls } = fakeDiscord(false)
    await gw.renameThread('busy', 'x'); await tick(); calls.length = 0
    await gw.updateSessionVisual('th', { state: 'done', emoji: '🔣', sessionName: 'glyph', description: 'work' })
    await gw.archiveThread('th')
    await tick(DRAIN)
    expect(calls).toEqual([`edit:${JSON.stringify({ name: '› ✅ work · glyph', archived: true })}`])
  })

  test('a rename that failed and was dropped still lands: the archive carries the name', async () => {
    const { gw, calls, thread } = fakeDiscord(false)
    const realEdit = thread.edit; let fail = true
    thread.edit = async (p: any) => { if (fail && p.name) { fail = false; throw new Error('transient') } return realEdit(p) }
    await gw.updateSessionVisual('th', { state: 'done', emoji: '🔣', sessionName: 'glyph', description: 'work' })
    await tick()
    await gw.archiveThread('th')
    await tick(DRAIN * 2)
    expect(calls).toEqual([`edit:${JSON.stringify({ name: '› ✅ work · glyph', archived: true })}`])
    expect(thread.name).toBe('› ✅ work · glyph')
  })

  test('a post into an archived thread whose unarchive fails is still sent', async () => {
    const { gw, calls, thread } = fakeDiscord(true)
    thread.setArchived = async () => { throw new Error('missing permissions') }
    expect((await gw.send('th', 'hi')).id).toBe('m1')
    expect(calls).toEqual(['send:archived=true'])
  })

  test('a revive repaint of an archived thread renames it and brings it back in the same edit', async () => {
    const { gw, calls, thread } = fakeDiscord(true)
    await gw.updateSessionVisual('th', { state: 'live', emoji: '🔣', sessionName: 'glyph', description: 'work' })
    await tick()
    expect(calls).toEqual([`edit:${JSON.stringify({ name: '🔣 work · glyph', archived: false })}`])
    expect(thread.archived).toBe(false)
  })

  test('a live repaint after an archive intent cancels the archive (a revive)', async () => {
    const { gw, calls } = fakeDiscord(false)
    await gw.renameThread('other', 'first'); await tick(); calls.length = 0
    await gw.archiveThread('th')
    await gw.updateSessionVisual('th', { state: 'live', emoji: '🔣', sessionName: 'glyph', description: 'revived' })
    await tick(DRAIN)
    expect(calls).toEqual([`edit:${JSON.stringify({ name: '🔣 revived · glyph' })}`])
  })

  test('a plain rename after an archive intent keeps the archive: an unrelated repaint mid-kill does not drop it', async () => {
    const { gw, calls } = fakeDiscord(false)
    await gw.renameThread('other', 'first'); await tick(); calls.length = 0
    await gw.archiveThread('th')
    await gw.renameThread('th', 'renamed')
    await tick(DRAIN)
    expect(calls).toEqual([`edit:${JSON.stringify({ name: 'renamed', archived: true })}`])
  })

  test('a post into an archived thread unarchives it first, and is delivered', async () => {
    const { gw, calls, thread } = fakeDiscord(true)
    const sent = await gw.send('th', 'hello again')
    expect(calls).toEqual(['setArchived:false', 'send:archived=false'])
    expect(sent.id).toBe('m1')
    expect(thread.archived).toBe(false)
  })

  test('a post into a thread that is not archived makes no extra call', async () => {
    const { gw, calls } = fakeDiscord(false)
    await gw.send('th', 'hi')
    expect(calls).toEqual(['send:archived=false'])
  })

  test('the anchor reaction for done is ✅, on the same queue path as before', async () => {
    const enqueued: Array<{ emoji: string }> = []
    const self = { renameThread: async () => {}, reactionQueue: { enqueue: (_id: string, r: { emoji: string }) => { enqueued.push(r) } } }
    await DiscordGateway.prototype.updateSessionVisual.call(self, 't', { state: 'done', emoji: '🔭', sessionName: 's', anchorChannelId: 'c', anchorMessageId: 'm' })
    expect(enqueued[0]?.emoji).toBe('✅')
  })
})

// The archive waits for the kill's worktree cleanup, and a thread holding a warning stays in the list.
const { path: root, cleanup } = fixtureRoot('end-archive')
afterAll(cleanup)
function worktree(name: string) {
  const base = mkdtempSync(join(root, 'r-'))
  const remote = join(base, 'remote.git'), repo = join(base, 'repo')
  gitInit(remote, '--bare'); gitInit(repo, '-b', 'main'); gitCommit(repo, 'init', '--allow-empty')
  git(repo, 'remote', 'add', 'origin', remote); git(repo, 'push', '-q', '-u', 'origin', 'main')
  const path = join(base, '.worktrees', name)
  git(repo, 'worktree', 'add', '-q', '-b', `wt/${name}`, path, 'origin/main'); git(repo, 'branch', '-q', '-u', 'origin/main', `wt/${name}`)
  return { repo, path, branch: `wt/${name}` }
}

describe('the archive waits for cleanup and never hides a warning', () => {
  async function run(name: string, dirty: boolean) {
    const posts: string[] = []
    let result: string[] = []
    await quietly(async seen => {
      ;(gateway as any).send = async (c: string, t: string) => { posts.push(t); return { id: 'm' } }
      const wt = worktree(name)
      if (dirty) writeFileSync(join(wt.path, 'uncommitted.txt'), 'work')
      const s = mk(`wa-${name}`, { worktree: wt }); registry.set(s.sessionId, s); registry.setThread(s.threadId, s.sessionId)
      await killSession(s, 'session ended', { ended: 'killed' })
      for (let i = 0; i < 100 && !(dirty ? posts.some(t => t.includes('Worktree')) : !existsSync(wt.path)); i++) await Bun.sleep(25)
      await Bun.sleep(80)
      result = [...seen]
    }, async () => {})
    return { result, posts }
  }

  test('a worktree that is kept (uncommitted changes): the warning is posted, the thread is painted ✅ and not archived', async () => {
    const { result, posts } = await run('kept', true)
    expect(posts.some(t => t.includes('Worktree') && t.includes('kept'))).toBe(true)
    expect(result).toEqual(['paint:done:t-wa-kept'])
  })

  test('a worktree that is removed cleanly: archived, after the cleanup', async () => {
    const { result } = await run('clean', false)
    expect(result).toEqual(['paint:done:t-wa-clean', 'archive:t-wa-clean'])
  })

  test('a session that now lives in the thread (a replacement began there) keeps it unarchived', async () => {
    await quietly(async seen => {
      const s = mk('wa-old'); registry.set(s.sessionId, s); registry.setThread(s.threadId, s.sessionId)
      const next = mk('wa-new', { threadId: s.threadId, adapter: { stop: async () => {}, liveness: () => 'alive', isConnected: () => true, usage: () => null } })
      registry.set(next.sessionId, next)
      ;(registry as any).getByThread = ((orig) => (t: string) => t === s.threadId ? next.sessionId : orig.call(registry, t))(registry.getByThread)
      try { await killed(s, 'x', { ended: 'killed' }) } finally { delete (registry as any).getByThread; registry.delete(next.sessionId) }
      expect(seen.some(l => l.startsWith('archive:'))).toBe(false)
    }, async () => {})
  })
})
