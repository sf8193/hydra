// The Recent list on Home says what finished sessions did: a thread's description, never the prompt its session was spawned with, and
// never the board's own session or a placeholder that made a thread and said nothing.
import { afterAll, expect, test } from 'bun:test'
import { __test as dashboardTest } from '../../app/dashboard.js'
import type { HomeLayout } from '../../shared/home-layout.js'

/** `recent` is an opt-in module (`/sessions` no longer draws it). */
const SESSIONS_LAYOUT: HomeLayout = { modules: ['tree', 'idle', 'recent'] }
import { registry, threadRegistry, type ThreadMetadata } from '../../sessions/registry.js'
import { executeTool } from '../../app/bridge-dispatch.js'
import { fakeAdapter } from './test-harness.js'

const T0 = Date.now() - 3_600_000
const threads: string[] = []
/** A thread whose last session ended; `from` is the session that spawned it. */
function ended(threadId: string, over: Partial<ThreadMetadata>, from?: string): void {
  threads.push(threadId)
  threadRegistry.set(threadId, {
    threadId, topic: 'You are a builder. Do the following long task...', respawnCount: 0, createdAt: T0, lastActive: T0 + 1000, totalMessages: 3, threadUrl: `https://x.test/${threadId}`,
    sessionHistory: [{ sessionId: `${threadId}-s`, tmuxName: `${threadId}-name`, originType: 'spawn', ...(from ? { parentId: from } : {}), engine: 'claude', startedAt: T0, endedAt: T0 + 60_000, messageCount: 3 }],
    ...over,
  } as ThreadMetadata)
}

registry.set('rc-own', {
  sessionId: 'rc-own', tmuxName: 'rcown', threadId: 'rc-own-thread', topic: 't', createdAt: Date.now(), lastActive: Date.now(),
  listening: false, engine: 'claude', sessionType: 'thread_owner', adapter: fakeAdapter({ liveness: () => 'alive', usage: () => null }),
} as never)
registry.threadToSession.set('rc-own-thread', 'rc-own')
ended('rc-done', { description: 'Shipped the refund fix', lastActive: T0 + 5000 }, 'rc-own')
ended('rc-prompt-only', { lastActive: T0 + 4000 }, 'rc-own')                                  // no description: only its spawn prompt
ended('rc-placeholder', { topic: 'Placeholder thread. Do nothing.', lastActive: T0 + 3000 }, 'rc-own')
// A handoff: the first session of the thread ended and its successor is still running there.
ended('rc-handoff', { description: 'Half of the work', lastActive: T0 + 7000 }, 'rc-own')
threadRegistry.get('rc-handoff')!.sessionHistory.push({ sessionId: 'rc-handoff-s2', tmuxName: 'rc-handoff-next', originType: 'handoff', engine: 'claude', startedAt: T0 + 60_000, messageCount: 0 } as never)
// A thread with no history at all (a record made before any session): described, and nothing to have ended.
ended('rc-empty', { description: 'Never had a session', lastActive: T0 + 8000, sessionHistory: [] })
ended('rc-own-thread', { description: 'The earlier life of the board\'s own session', lastActive: T0 + 6000 })
afterAll(() => { registry.threadToSession.delete('rc-own-thread'); registry.delete('rc-own'); for (const t of threads) threadRegistry.threads.delete(t) })

const probe = async () => ({ status: 'idle' as const, actionable: false, oauthUrl: null })

// Guards: Recent filled with the prompts sessions were given, and with the board's own session and placeholders.
test('Recent lists described threads only, the board\'s own thread left out', async () => {
  const scoped = await dashboardTest!.homeBoards(probe)('rc-own-thread', false, 40, SESSIONS_LAYOUT)
  expect(scoped.recent.map(r => [r.name, r.description])).toEqual([['rc-done-name', 'Shipped the refund fix']])   // the handoff thread, whose last session is running, is not there
})

test('the all-sessions board lists every described thread, newest first, and no prompt', async () => {
  const all = await dashboardTest!.homeBoards(probe)('C-elsewhere', true, 40, SESSIONS_LAYOUT)
  const mine = all.recent.filter(r => r.name.startsWith('rc-'))
  expect(mine.map(r => r.description)).toEqual(["The earlier life of the board's own session", 'Shipped the refund fix'])
  expect(all.recent.some(r => r.description.includes('You are a builder'))).toBe(false)
})

// Guards: Recent blank on live data, where nothing wrote a session's description onto its thread. Through the real tool and the real end of a session.
test('what a session says it did with set_description is what Recent lists once it ends', async () => {
  const sid = 'rc-live', tid = 'rc-live-thread'
  const info = { sessionId: sid, tmuxName: 'rclive', threadId: tid, topic: 'You are a builder. Do the long task', createdAt: T0, lastActive: T0, listening: false, engine: 'claude', sessionType: 'thread_owner', adapter: fakeAdapter({ liveness: () => 'alive' }) } as never
  registry.set(sid, info)
  threads.push(tid)
  threadRegistry.set(tid, { threadId: tid, topic: 'x', respawnCount: 0, createdAt: T0, lastActive: Date.now(), totalMessages: 1, threadUrl: `https://x.test/${tid}`,
    sessionHistory: [{ sessionId: sid, tmuxName: 'rclive', originType: 'spawn', engine: 'claude', startedAt: T0, messageCount: 1 }] } as ThreadMetadata)
  await executeTool('set_description', { session_id: sid, description: 'Fixed the retry loop' }, sid)
  threadRegistry.closeHistoryEntry(tid, registry.get(sid)!)
  registry.delete(sid)
  const all = await dashboardTest!.homeBoards(probe)('C-elsewhere', true, 40, SESSIONS_LAYOUT)
  expect(all.recent.find(r => r.name === 'rclive')?.description).toBe('Fixed the retry loop')
})
