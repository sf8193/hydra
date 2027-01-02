import { describe, expect, setSystemTime, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { changesSince, fleetNow } from '../../app/web-fleet.js'
import { registry, threadRegistry } from '../../sessions/registry.js'
import { reportUsage, _setUsageAlertsIO, _resetUsageAlertsIO } from '../../app/usage-alerts.js'
import { resolveEngine } from '../../sessions/engine-instances.js'
import { EMPTY_CONFIG } from '../../config/load.js'
import { STATE_DIR } from '../../infra/config.js'
import { appendLog, DECISIONS_LOG } from '../../infra/decision-log.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { progressDayFile, type ProgressEntry } from '../../shared/progress-log.js'
import { _resetMergedPrsForTesting, listRecentMergedPrs, recordMergedPr } from '../../connectors/github/merged-prs.js'
import { unwatchPr, _setWatchForTesting } from '../../connectors/github/pr-watch.js'
import { setSpecialist, removeSpecialist } from '../../sessions/specialists.js'
import { DAY_MS, KEEP_DAYS_DEFAULT } from '../../shared/day-files.js'
import { arrived, lanesOf, LEFT_MS } from '../../shared/web-fleet.js'
import type { Mark } from '../../shared/web-reader.js'

const mark = (at: number, marked = at): Mark => ({ id: 'm', at: new Date(at).toISOString(), marked })
const alive = { liveness: () => 'alive' as const, isConnected: () => true }
const seedRoot = (id: string, now: number, extra: Record<string, unknown> = {}) => {
  const tmuxName = (extra.tmuxName as string | undefined) ?? id
  registry.set(id, { sessionId: id, tmuxName, threadId: `t-${id}`, sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * 60_000, adapter: alive, ...extra } as never)
}
const seedHistory = (threadId: string, now: number, sessionHistory: Record<string, unknown>[]) => {
  threadRegistry.threads.set(threadId, { threadId, topic: threadId, respawnCount: 0, createdAt: now - 30 * 60_000, lastActive: now, totalMessages: 0, sessionHistory: sessionHistory.map(h => ({ originType: 'spawn', startedAt: now - 30 * 60_000, messageCount: 0, engine: 'claude', ...h })) } as never)
}

const at = (h: number) => Date.UTC(2026, 0, 1, h)
const line = (h: number, extra: Partial<ProgressEntry>, id = 'a'): ProgressEntry =>
  ({ ts: new Date(at(h)).toISOString(), session: id, session_id: id, thread_id: `t-${id}`, key: id, turn: true, ...extra })

describe('lanesOf', () => {
  // Guards: waiting time miscounted: a turn carried from yesterday, an answer, and a line that changes no holder.
  test('carries the turn into the day and ends the wait at the answer', () => {
    const { lanes } = lanesOf([
      line(1, { holder: { to: 'you' } }),
      line(4, { move: { to: 'still asking' } }),
      line(5, { answered: true, holder: { from: 'you' } }),
    ], at(3), at(8), () => undefined)
    expect(lanes[0]!.segments).toEqual([{ state: 'you', from: at(3), to: at(5) }, { state: 'working', from: at(5), to: at(8) }])
    expect(lanes[0]!.waitedMs).toBe(2 * 3_600_000)
  })
  // Guards: the wait vanishing for a successor that only repeated "on you", which logs no line until it is answered.
  test('draws the wait an answer ends where no line began it', () => {
    const { lanes } = lanesOf([line(5, { answered: true, askedAt: at(4), holder: { from: 'you' } })], at(3), at(8), () => undefined)
    expect(lanes[0]!.waitedMs).toBe(3_600_000)
  })
  // Guards: the same wait vanishing when the session moves on by itself.
  test('draws the wait a session leaves unanswered where no line began it', () => {
    const { lanes } = lanesOf([line(6, { askedAt: at(4), holder: { from: 'you', to: 'me' } })], at(3), at(8), () => undefined)
    expect(lanes[0]!.segments).toEqual([{ state: 'you', from: at(4), to: at(6) }, { state: 'working', from: at(6), to: at(8) }])
  })
  // Guards: a session that died holding "you" counting as waiting until now.
  test('stops where the session stopped, or at its last line when hydra does not know', () => {
    const lines = [line(4, { holder: { to: 'you' } }), line(4, { holder: { to: 'you' } }, 'b')]
    const { lanes } = lanesOf(lines, at(3), at(9), e => e.session_id === 'a' ? at(6) : 'unknown')
    expect(lanes.map(l => [l.name, l.waitedMs])).toEqual([['a', 2 * 3_600_000]])
  })
})

describe('arrived', () => {
  // Guards: a short wait for a reply opening "Since you left" (threshold is 1 hour).
  test('counts only a long enough absence as having left', () => {
    expect(arrived({ seen: 0 }, 59 * 60_000)).toEqual({ seen: 59 * 60_000 })
    expect(arrived({ seen: 0 }, 60 * 60_000)).toEqual({ seen: 60 * 60_000, from: 0, to: 60 * 60_000 })
    expect(arrived({ seen: 0 }, LEFT_MS - 1)).toEqual({ seen: LEFT_MS - 1 })
  })
  // Guards: a reload wiping the unread stretch, or a second absence moving its start forward.
  test('keeps the stretch from the first time away until it is read', () => {
    const left = arrived({ seen: 0 }, LEFT_MS)
    expect(left).toEqual({ seen: LEFT_MS, from: 0, to: LEFT_MS })
    expect(arrived(left, LEFT_MS + 1)).toEqual({ seen: LEFT_MS + 1, from: 0, to: LEFT_MS })
    expect(arrived(left, 3 * LEFT_MS)).toEqual({ seen: 3 * LEFT_MS, from: 0, to: 3 * LEFT_MS })
  })
})

// Guards: bare progress-log answered/finished, internal moves, non-turn items, and 'fixed'/two-track/corrupt phase.to leaking into Since you left; live Needs you stays.
test('since drops bare progress-log answered/finished lines and keeps live Needs you', () => {
  const dir = join(STATE_DIR, 'progress')
  mkdirSync(dir, { recursive: true })
  const now = Date.now()
  const names = ['ash', 'elm', 'birch', 'oak', 'pine', 'item', 'verifying', 'mixed', 'badphase']
  for (const n of names) seedRoot(n, now, n === 'ash' ? { progress: { at: now, holder: 'you', inFlight: '', next: 'Merge it', needsYou: [] } } : undefined)
  const entry = (session: string, extra: Partial<ProgressEntry>) => JSON.stringify({ ts: new Date(now).toISOString(), session, session_id: session, thread_id: `t-${session}`, key: 'PR 1', turn: true, ...extra })
  writeFileSync(progressDayFile(STATE_DIR, now), [
    entry('ash', { holder: { to: 'you' }, move: { to: 'Merge it' } }),
    entry('ash', { holder: { to: 'me' }, move: { to: 'internal next TODO' } }),
    entry('elm', { holder: { to: 'me' }, move: { to: 'Review, merge, and deploy both web fixes' } }),
    entry('birch', { phase: { to: ['complete'] } }),
    entry('item', { turn: undefined, phase: { to: ['complete'] } }),
    entry('verifying', { phase: { to: ['fixed'] } }),
    entry('mixed', { phase: { to: ['complete', 'deciding'] } }),
    entry('badphase', { phase: { to: 'complete' as never } }),
    entry('oak', { answered: true }),
    entry('pine', {}),
  ].join('\n'))
  try {
    expect(changesSince(now - 1000, undefined, {}).changes.map(c => [c.name, c.text])).toEqual([
      ['ash', 'Needs you: Merge it'],
    ])
    expect(changesSince(now, undefined, {}).changes).toEqual([])
    expect(changesSince(now, now - 1000, {}).changes).toEqual([])
  } finally { rmSync(dir, { recursive: true, force: true }); for (const n of names) registry.delete(n) }
})

// Guards: changes made after the operator came back listed as missed.
test('since stops at `to`', () => {
  const now = at(12), min = 60_000
  for (const [n, off] of [['before', 30], ['away', 10], ['back', 1]] as const) seedRoot(n, now, { progress: { at: now - off * min, holder: 'you', inFlight: '', next: 'Merge it', needsYou: [] } })
  const names = (to?: number) => changesSince(now - 20 * min, to, {}).changes.map(c => c.name)
  try {
    setSystemTime(now)
    expect(names(now - 10 * min)).toEqual(['away'])
    expect(names()).toEqual(['back', 'away'])
  } finally { setSystemTime(); for (const n of ['before', 'away', 'back']) registry.delete(n) }
})

// Guards: internal holder:'me' churn, bare holder:'you', stale needsYou under a newer overview, bare starts, already-answered replies, and re-emitted 'complete' leaking; delegated child-builder needs and open decision cards surface on the root.
test('since drops starts and internal updates, and keeps needs/replies/overview-needs/delegated-needs/cards in the stretch', () => {
  const now = Date.now(), min = 60_000
  registry.set('churn-1', { sessionId: 'churn-1', tmuxName: 'churn', threadId: 't-churn', sessionType: 'thread_owner', parentId: null, createdAt: now - 10 * min, adapter: alive, progress: { at: now - 6 * min, holder: 'me', inFlight: 'editing', next: 'Review, merge, and deploy', needsYou: [] } } as never)
  registry.set('bare-1', { sessionId: 'bare-1', tmuxName: 'bare', threadId: 't-bare', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, progress: { at: now - 6 * min, holder: 'you', inFlight: '', next: '', needsYou: [] } } as never)
  registry.set('old-need-1', { sessionId: 'old-need-1', tmuxName: 'old-need', threadId: 't-old-need', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, progress: { at: now - 25 * min, holder: 'you', inFlight: '', next: 'before you left', needsYou: ['before you left'] } } as never)
  registry.set('need-1', { sessionId: 'need-1', tmuxName: 'need', threadId: 't-need', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, attentionAt: now - 6 * min, progress: { at: now - 8 * min, holder: 'you', inFlight: '', next: 'fallback', needsYou: ['Approve deploy'] } } as never)
  registry.set('ov-stale-1', { sessionId: 'ov-stale-1', tmuxName: 'ov-stale', threadId: 't-ov-stale', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, progress: { at: now - 8 * min, holder: 'me', inFlight: '', next: '', needsYou: ['stale line'], overview: { at: now - 7 * min, items: [{ key: 'k', move: 'working', holder: 'me', seen: now - 7 * min }] } } } as never)
  registry.set('ov-need-1', { sessionId: 'ov-need-1', tmuxName: 'ov-need', threadId: 't-ov-need', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, progress: { at: now - 6 * min, holder: 'me', inFlight: '', next: '', needsYou: [], overview: { at: now - 6 * min, items: [{ key: 'k', move: 'Approve PR', holder: 'you', seen: now - 6 * min }] } } } as never)
  registry.set('coord-1', { sessionId: 'coord-1', tmuxName: 'coord', threadId: 't-coord', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, progress: { at: now - 24 * min, holder: 'me', inFlight: '', next: '', needsYou: ['old ask'], overview: { at: now - 25 * min, items: [{ key: 'lava', move: 'waiting', builder: 'lava', seen: now - 25 * min }, { key: 'deadkid', move: 'waiting', builder: 'deadkid', seen: now - 25 * min }] } } } as never)
  registry.set('lava-kid-1', { sessionId: 'lava-kid-1', tmuxName: 'lava', threadId: 't-lava-kid', sessionType: 'thread_owner', parentId: 'coord-1', createdAt: now - 30 * min, adapter: alive, progress: { at: now - 6 * min - 500, holder: 'you', inFlight: '', next: 'Approve PR from child', needsYou: [] } } as never)
  seedRoot('deadkid-1', now, { tmuxName: 'deadkid', parentId: 'coord-1', deadAt: now - 7 * min, progress: { at: now - 8 * min, holder: 'you', inFlight: '', next: 'stale dead child ask', needsYou: [] } })
  seedHistory('t-deadkid-1', now, [{ sessionId: 'deadkid-1', tmuxName: 'deadkid', endedAt: now - 7 * min, endedAs: 'died from crash', parentId: 'coord-1' }])
  registry.set('already-done-1', { sessionId: 'already-done-1', tmuxName: 'already-done', threadId: 't-already-done', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, progress: { at: now - 7 * min, holder: 'me', phase: ['complete'], inFlight: 'tweaked', next: 'internal', needsYou: [] } } as never)
  registry.set('replied-1', { sessionId: 'replied-1', tmuxName: 'replied', threadId: 't-replied', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, lastReplyAt: now - 9 * min, lastReplyGist: 'Shipped fix' } as never)
  registry.set('replied-bare-1', { sessionId: 'replied-bare-1', tmuxName: 'replied-bare', threadId: 't-replied-bare', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, lastReplyAt: now - 9 * min } as never)
  registry.set('silent-1', { sessionId: 'silent-1', tmuxName: 'silent', threadId: 't-silent', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, lastReplyAt: now - 25 * min, attentionAt: now - 6 * min - 200 } as never)
  registry.set('silent-old-ov-1', { sessionId: 'silent-old-ov-1', tmuxName: 'silent-old-ov', threadId: 't-silent-old-ov', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, lastOperatorMessageAt: now - 24 * min, attentionAt: now - 6 * min - 100, progress: { at: now - 25 * min, holder: 'me', inFlight: '', next: '', needsYou: [], overview: { at: now - 25 * min, items: [{ key: 'k', move: 'Old overview ask', holder: 'you', seen: now - 25 * min }] } } } as never)
  registry.set('silent-answered-1', { sessionId: 'silent-answered-1', tmuxName: 'silent-answered', threadId: 't-silent-answered', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, lastReplyAt: now - 9 * min, attentionAt: now - 9 * min, lastOperatorMessageAt: now - 9 * min } as never)
  registry.set('inv-need-1', { sessionId: 'inv-need-1', tmuxName: 'inv-need', threadId: 't-inv-need', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, progress: { at: now - 7 * min, holder: 'you', inFlight: '', next: '   \u200b   ', needsYou: ['\u200b'] } } as never)
  registry.set('answered-reply-1', { sessionId: 'answered-reply-1', tmuxName: 'answered-reply', threadId: 't-answered-reply', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, lastReplyAt: now - 9 * min, lastReplyGist: 'Old answer', lastOperatorMessageAt: now - 8 * min } as never)
  registry.set('card-1', { sessionId: 'card-1', tmuxName: 'card', threadId: 't-card', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive } as never)
  _setHydraConfigForTesting({ ...EMPTY_CONFIG, decisions: { enabled: true } })
  appendLog(STATE_DIR, { event: 'asked', id: 'c1', thread: 't-card', messageId: 'm1', session: 'card', question: 'Ship v2?', options: ['Yes', 'No'], pick: 'a', at: new Date(now - 7 * min - 500).toISOString(), expiresAt: new Date(now + 60 * min).toISOString() })
  const ids = ['churn-1', 'bare-1', 'old-need-1', 'need-1', 'ov-stale-1', 'ov-need-1', 'coord-1', 'lava-kid-1', 'deadkid-1', 'already-done-1', 'replied-1', 'replied-bare-1', 'silent-1', 'silent-old-ov-1', 'silent-answered-1', 'inv-need-1', 'answered-reply-1', 'card-1']
  try {
    const got = changesSince(now - 20 * min, now - 5 * min, {}).changes
    expect(got.map(c => [c.name, c.text])).toEqual([
      ['ov-need', 'Needs you: Approve PR'],
      ['silent-old-ov', 'Needs you'],
      ['silent', 'Needs you'],
      ['coord', 'Needs you: Approve PR from child'],
      ['card', 'Needs you: Ship v2?'],
      ['need', 'Needs you: Approve deploy'],
      ['replied', 'Shipped fix'],
    ])
    expect(got.find(c => c.name === 'silent')!.at).toBe(now - 6 * min - 200)
  } finally {
    _setHydraConfigForTesting(undefined)
    rmSync(join(STATE_DIR, DECISIONS_LOG), { force: true })
    threadRegistry.threads.delete('t-deadkid-1')
    for (const id of ids) registry.delete(id)
  }
})

// Guards: child builders, thread guests, unrecorded sessions, and normal ended/restarted/handed-off/finished roots cluttering "Since you left"; crashed roots keep description over pre-crash ask.
test('since excludes child builders, guests, unrecorded, and normal endings; keeps crashed roots with description', () => {
  const dir = join(STATE_DIR, 'progress')
  mkdirSync(dir, { recursive: true })
  const now = Date.now(), min = 60_000
  const entry = (session: string, sessionId: string, threadId: string, when: number, extra: Partial<ProgressEntry>) =>
    JSON.stringify({ ts: new Date(when).toISOString(), session, session_id: sessionId, thread_id: threadId, key: session, turn: true, ...extra })
  writeFileSync(progressDayFile(STATE_DIR, now), [
    entry('ghost', 'ghost-1', 't-ghost', now - 5 * min, { holder: { to: 'you' }, move: { to: 'destroyed child or pruned guest' } }),
    entry('lava', 'lava-1', 't-lava', now - 4 * min, { holder: { to: 'you' }, move: { to: 'fix or explain it, then report to sage' } }),
    entry('legacy-child', 'legacy-child-1', 't-wrong', now - 4 * min, { answered: true }),
    entry('guest', 'guest-1', 't-root', now - 3 * min, { holder: { to: 'you' }, move: { to: 'review comment' } }),
    entry('root', 'root-1', 't-root', now - 2 * min, { holder: { to: 'you' }, move: { to: 'Ship it?' } }),
  ].join('\n'))
  registry.set('root-1', { sessionId: 'root-1', tmuxName: 'root', threadId: 't-root', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, progress: { at: now - 2 * min, holder: 'you', inFlight: '', next: 'Ship it?', needsYou: [] } } as never)
  registry.set('guest-1', { sessionId: 'guest-1', tmuxName: 'guest', threadId: 't-root', sessionType: 'thread_guest', parentId: null, createdAt: now - 30 * min, adapter: alive, progress: { at: now - 3 * min, holder: 'you', inFlight: '', next: 'review comment', needsYou: [] } } as never)
  registry.set('child-live-1', { sessionId: 'child-live-1', tmuxName: 'child-live', threadId: 't-child-live', sessionType: 'thread_owner', parentId: 'root-1', createdAt: now - 30 * min, adapter: alive, progress: { at: now - min, holder: 'you', inFlight: '', next: 'internal', needsYou: ['ask parent'] } } as never)
  registry.set('legacy-child-1', { sessionId: 'legacy-child-1', tmuxName: 'legacy-child', threadId: 't-legacy-child', sessionType: 'thread_owner', createdAt: now - 30 * min, adapter: alive, progress: { at: now - min, holder: 'you', inFlight: '', next: 'legacy ask', needsYou: [] } } as never)
  registry.set('dead-root-1', { sessionId: 'dead-root-1', tmuxName: 'dead-root', threadId: 't-dead-root', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, deadAt: now - 5 * min, adapter: alive, progress: { at: now - 6 * min, holder: 'you', inFlight: '', next: 'pre-crash ask', needsYou: [] } } as never)
  registry.set('disowned-1', { sessionId: 'disowned-1', tmuxName: 'disowned', threadId: 't-disowned', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, lastReplyAt: now - 4 * min, lastReplyGist: 'Disowned update' } as never)
  threadRegistry.threads.set('t-disowned', { threadId: 't-disowned', topic: 'disowned', respawnCount: 0, createdAt: now - 30 * min, lastActive: now - 4 * min, totalMessages: 0, sessionHistory: [{ sessionId: 'disowned-1', tmuxName: 'disowned', originType: 'spawn', startedAt: now - 30 * min, messageCount: 0, engine: 'claude', parentId: null, formerSpawnerThreadId: 't-root' }] })
  threadRegistry.threads.set('t-legacy-child', { threadId: 't-legacy-child', topic: 'legacy', respawnCount: 0, createdAt: now - 30 * min, lastActive: now - min, totalMessages: 0, sessionHistory: [{ sessionId: 'legacy-child-1', tmuxName: 'legacy-child', originType: 'spawn', startedAt: now - 30 * min, messageCount: 0, engine: 'claude', spawnerThreadId: 't-dead-parent' }] })
  threadRegistry.threads.set('t-lava', { threadId: 't-lava', topic: 'child', respawnCount: 0, createdAt: now - 30 * min, lastActive: now - min, totalMessages: 0, sessionHistory: [{ sessionId: 'lava-1', tmuxName: 'lava', originType: 'spawn', startedAt: now - 30 * min, endedAt: now - min, endedAs: 'died from crash', messageCount: 0, engine: 'claude', parentId: 'root-1' }] })
  threadRegistry.threads.set('t-tower', { threadId: 't-tower', topic: 'child', respawnCount: 0, createdAt: now - 30 * min, lastActive: now - min, totalMessages: 0, sessionHistory: [{ sessionId: 'tower-1', tmuxName: 'tower', originType: 'spawn', startedAt: now - 30 * min, endedAt: now - min, messageCount: 0, engine: 'claude', spawnerThreadId: 't-root' }] })
  const longDesc = 'Fix flaky login '.repeat(12).trim()
  const expectedCrash = `crashed: ${longDesc}`.slice(0, 160)
  threadRegistry.threads.set('t-dead-root', { threadId: 't-dead-root', topic: 'root', description: longDesc, respawnCount: 0, createdAt: now - 30 * min, lastActive: now - 2 * min, totalMessages: 0, sessionHistory: [{ sessionId: 'dead-root-1', tmuxName: 'dead-root', originType: 'spawn', startedAt: now - 30 * min, endedAt: now - 5 * min, endedAs: 'died from crash', messageCount: 0, engine: 'claude', parentId: null }] })
  threadRegistry.threads.set('t-dead-blank', { threadId: 't-dead-blank', topic: 'root', description: '  \u200b  ', respawnCount: 0, createdAt: now - 30 * min, lastActive: now - 5 * min - 1000, totalMessages: 0, sessionHistory: [{ sessionId: 'dead-blank-1', tmuxName: 'dead-blank', originType: 'spawn', startedAt: now - 30 * min, endedAt: now - 5 * min - 1000, endedAs: 'died from crash', messageCount: 0, engine: 'claude', parentId: null }] })
  threadRegistry.threads.set('t-recovered-crash', { threadId: 't-recovered-crash', topic: 'root', description: 'Task B', respawnCount: 0, createdAt: now - 30 * min, lastActive: now - 5 * min, totalMessages: 0, sessionHistory: [{ sessionId: 'rc1', tmuxName: 'rec-crash', originType: 'spawn', startedAt: now - 30 * min, endedAt: now - 6 * min, endedAs: 'died from crash', messageCount: 0, engine: 'claude', parentId: null }, { sessionId: 'rc2', tmuxName: 'rec-crash', originType: 'resurrect', startedAt: now - 5 * min, messageCount: 0, engine: 'claude', parentId: null }] })
  threadRegistry.threads.set('t-seen-crash', { threadId: 't-seen-crash', topic: 'root', description: 'Seen task', respawnCount: 0, createdAt: now - 30 * min, lastActive: now - 6 * min, totalMessages: 0, sessionHistory: [{ sessionId: 'sc1', tmuxName: 'seen-crash', originType: 'spawn', startedAt: now - 30 * min, endedAt: now - 6 * min, endedAs: 'died from crash', endSeen: true, messageCount: 0, engine: 'claude', parentId: null }] })
  threadRegistry.threads.set('t-restarted', { threadId: 't-restarted', topic: 'root', respawnCount: 0, createdAt: now - 30 * min, lastActive: now - 6 * min, totalMessages: 0, sessionHistory: [{ sessionId: 'r1', tmuxName: 'restarted', originType: 'spawn', startedAt: now - 30 * min, endedAt: now - 6 * min, endedAs: 'killed by hydra', messageCount: 0, engine: 'claude', parentId: null }, { sessionId: 'r2', tmuxName: 'restarted', originType: 'resurrect', startedAt: now - 5 * min - 30_000, messageCount: 0, engine: 'claude', parentId: null }] })
  threadRegistry.threads.set('t-ended', { threadId: 't-ended', topic: 'root', respawnCount: 0, createdAt: now - 30 * min, lastActive: now - 7 * min, totalMessages: 0, sessionHistory: [{ sessionId: 'e1', tmuxName: 'ended-root', originType: 'spawn', startedAt: now - 30 * min, endedAt: now - 7 * min, messageCount: 0, engine: 'claude', parentId: null }] })
  threadRegistry.threads.set('t-finished', { threadId: 't-finished', topic: 'cron', respawnCount: 0, createdAt: now - 30 * min, lastActive: now - 8 * min, totalMessages: 0, sessionHistory: [{ sessionId: 'f1', tmuxName: 'cron-rev', originType: 'spawn', startedAt: now - 30 * min, endedAt: now - 8 * min, endedAs: 'finished', messageCount: 0, engine: 'claude', parentId: null }] })
  threadRegistry.threads.set('t-handoff', { threadId: 't-handoff', topic: 'root', respawnCount: 0, createdAt: now - 30 * min, lastActive: now - 9 * min, totalMessages: 0, sessionHistory: [{ sessionId: 'h1', tmuxName: 'handed-root', originType: 'spawn', startedAt: now - 30 * min, endedAt: now - 9 * min, endedAs: 'handed off', messageCount: 0, engine: 'claude', parentId: null }] })
  try {
    const got = changesSince(now - 20 * min, now, {}).changes
    expect(got.map(c => [c.name, c.text])).toEqual([
      ['root', 'Needs you: Ship it?'],
      ['dead-root', expectedCrash],
      ['dead-blank', 'crashed'],
      ['disowned', 'Disowned update'],
    ])
    expect(got.find(c => c.name === 'dead-root')!.at).toBe(now - 5 * min)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    for (const id of ['root-1', 'guest-1', 'child-live-1', 'legacy-child-1', 'dead-root-1', 'disowned-1']) registry.delete(id)
    for (const tid of ['t-disowned', 't-legacy-child', 't-lava', 't-tower', 't-dead-root', 't-dead-blank', 't-recovered-crash', 't-seen-crash', 't-restarted', 't-ended', 't-finished', 't-handoff']) threadRegistry.threads.delete(tid)
  }
})

// Guards: chats already read at or after the change re-appearing (including lastReplyAt slightly after entry cursor, corrupt marked: NaN, or an unchanged ask whose progress.at bumped), or an already-read ask hiding a newer unread outcome.
test('since omits chats already read at or after the change, keeps unread outcomes, and uses needsSeen', () => {
  const now = Date.now(), min = 60_000
  registry.set('read-1', { sessionId: 'read-1', tmuxName: 'sage', threadId: 't-read', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, lastReplyAt: now - 10 * min, lastReplyGist: 'Read reply' } as never)
  registry.set('marked-1', { sessionId: 'marked-1', tmuxName: 'marked', threadId: 't-marked', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, lastReplyAt: now - 10 * min + 500, lastReplyGist: 'Marked reply' } as never)
  registry.set('nan-1', { sessionId: 'nan-1', tmuxName: 'nan', threadId: 't-nan', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, lastReplyAt: now - 10 * min, lastReplyGist: 'Nan reply' } as never)
  registry.set('exact-1', { sessionId: 'exact-1', tmuxName: 'exact', threadId: 't-exact', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, lastReplyAt: now - 10 * min, lastReplyGist: 'Exact reply' } as never)
  registry.set('seen-ask-1', { sessionId: 'seen-ask-1', tmuxName: 'seen-ask', threadId: 't-seen-ask', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, progress: { at: now - 2 * min, holder: 'you', inFlight: 'still waiting', next: 'Old ask', needsYou: [], needsSeen: { 'old ask': now - 10 * min } } } as never)
  registry.set('coupled-1', { sessionId: 'coupled-1', tmuxName: 'coupled', threadId: 't-coupled', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, lastReplyAt: now - 5 * min, lastReplyGist: 'Coupled reply', progress: { at: now - 10 * min, holder: 'you', inFlight: '', next: 'Old ask', needsYou: [] } } as never)
  registry.set('unread-1', { sessionId: 'unread-1', tmuxName: 'unread', threadId: 't-unread', sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, lastReplyAt: now - 5 * min, lastReplyGist: 'Unread reply', progress: { at: now - 2 * min, holder: 'me', inFlight: 'still going', next: 'internal', needsYou: [] } } as never)
  const seen = {
    't-read': mark(now - 4 * min),
    't-marked': mark(now - 10 * min, now - 9 * min),
    't-nan': mark(now - 4 * min, NaN),
    't-exact': mark(now - 10 * min),
    't-seen-ask': mark(now - 9 * min),
    't-coupled': mark(now - 9 * min),
    't-unread': mark(now - 8 * min),
  }
  try {
    expect(changesSince(now - 20 * min, now, seen).changes.map(c => [c.name, c.text])).toEqual([
      ['coupled', 'Coupled reply'],
      ['unread', 'Unread reply'],
    ])
    // Internal churn at -2m must not push unread's change past a read mark at -4m.
    expect(changesSince(now - 20 * min, now, { ...seen, 't-unread': mark(now - 4 * min) }).changes.map(c => [c.name, c.text])).toEqual([['coupled', 'Coupled reply']])
  } finally { for (const id of ['read-1', 'marked-1', 'nan-1', 'exact-1', 'seen-ask-1', 'coupled-1', 'unread-1']) registry.delete(id) }
})

// Guards: an unbounded "Since you left" list on Home.
test('since caps changes at 12 and counts the rest in more', () => {
  const now = Date.now(), min = 60_000
  const ids = Array.from({ length: 14 }, (_, i) => `cap-${i}`)
  for (let i = 0; i < ids.length; i++) registry.set(ids[i]!, { sessionId: ids[i], tmuxName: ids[i], threadId: `t-${ids[i]}`, sessionType: 'thread_owner', parentId: null, createdAt: now - 30 * min, adapter: alive, lastReplyAt: now - (i + 1) * min, lastReplyGist: `Reply ${i}` } as never)
  try {
    const res = changesSince(now - 20 * min, now, {})
    expect(res.changes.length).toBe(12)
    expect(res.more).toBe(2)
  } finally { for (const id of ids) registry.delete(id) }
})

// Guards: an already-answered progress log "you" turn re-appearing as "Needs you".
test('since does not report Needs you for an already-answered live session', () => {
  const dir = join(STATE_DIR, 'progress')
  mkdirSync(dir, { recursive: true })
  const now = Date.now(), min = 60_000
  writeFileSync(progressDayFile(STATE_DIR, now), JSON.stringify({ ts: new Date(now - 5 * min).toISOString(), session: 'sage', session_id: 'sage-1', thread_id: 't-sage', key: 'sage', turn: true, holder: { to: 'you' }, move: { to: 'Old ask' } }) + '\n')
  seedRoot('sage-1', now, { tmuxName: 'sage', threadId: 't-sage', lastOperatorMessageAt: now - 3 * min, progress: { at: now - 5 * min, holder: 'you', inFlight: '', next: 'Old ask', needsYou: ['Old ask'] } })
  try {
    expect(changesSince(now - 20 * min, now, {}).changes).toEqual([])
  } finally { rmSync(dir, { recursive: true, force: true }); registry.delete('sage-1') }
})

// Guards: unread reply dropping its gist, splitting emoji gists at UTF-16 code units, or emitting bare "replied"/blank bullets when gist is absent or invisible.
test('since shows lastReplyGist when present and omits replies without a real gist', () => {
  const now = Date.now(), min = 60_000
  const emoji = '🎉'.repeat(120)
  seedRoot('gist-1', now, { tmuxName: 'gist', lastReplyAt: now - 2 * min, lastReplyGist: 'PR #1452 merged' })
  seedRoot('emoji-1', now, { tmuxName: 'emoji', lastReplyAt: now - 2 * min - 1000, lastReplyGist: emoji })
  seedRoot('nogist-1', now, { tmuxName: 'nogist', lastReplyAt: now - 3 * min })
  seedRoot('blankgist-1', now, { tmuxName: 'blankgist', lastReplyAt: now - 3 * min - 1000, lastReplyGist: '   \u200b  ' })
  try {
    expect(changesSince(now - 10 * min, now, {}).changes.map(c => [c.name, c.text])).toEqual([
      ['gist', 'PR #1452 merged'],
      ['emoji', emoji],
    ])
  } finally { for (const id of ['gist-1', 'emoji-1', 'nogist-1', 'blankgist-1']) registry.delete(id) }
})

// Guards: a newer casual reply burying Needs you, crashed/ended, or merged PRs; non-canonical PR URL dupes; one read thread hiding an unread watcher; restart wiping merged PRs; or retention/cap drifting.
test('since sorts by priority rank before timestamp and includes persisted canonical merged PRs', () => {
  const now = Date.now(), min = 60_000
  setSystemTime(now)
  _resetMergedPrsForTesting()
  seedRoot('need-p', now, { tmuxName: 'need-p', progress: { at: now - 10 * min, holder: 'you', inFlight: '', next: 'Approve', needsYou: [] } })
  threadRegistry.threads.set('t-crash-p', { threadId: 't-crash-p', topic: 'c', respawnCount: 0, createdAt: now - 30 * min, lastActive: now - 8 * min, totalMessages: 0, sessionHistory: [{ sessionId: 'crash-p', tmuxName: 'crash-p', originType: 'spawn', startedAt: now - 30 * min, endedAt: now - 8 * min, endedAs: 'died from crash', messageCount: 0, engine: 'claude', parentId: null }] })
  seedRoot('reply-p', now, { tmuxName: 'reply-p', lastReplyAt: now - min, lastReplyGist: 'Newest casual reply' })
  const prUrl = 'https://github.com/o/r/pull/1452'
  recordMergedPr({ prUrl: 'http://github.com/O/R/pull/1452/?x=1#top', threadId: 't-pr-a', at: now - 5 * min })
  // Second record with canonical URL is idempotent: keeps earliest timestamp, fills missing title, unions threadIds.
  recordMergedPr({ prUrl, title: 'Web: page long chats', threadId: 't-pr-b', at: now - 2 * min })
  // Non-GitHub URL is rejected.
  recordMergedPr({ prUrl: 'https://evil.example/github.com/o/r/pull/999', title: 'Evil', at: now - 3 * min })
  recordMergedPr({ prUrl: 'https://github.com/o/r/pull/1453', title: 'Already read PR', threadId: 't-pr-read', at: now - 6 * min })
  setSpecialist('spec-pr', { channel: 'c', threadId: 't-spec-moved', kickoff: 'k', updatedAt: now } as never)
  recordMergedPr({ prUrl: 'https://github.com/o/r/pull/1455', title: 'Specialist PR', threadId: 'spec-pr', at: now - 6 * min })
  try {
    // Simulate a restart before any explicit load: writing a new PR must preserve previously persisted PRs.
    _resetMergedPrsForTesting(true)
    recordMergedPr({ prUrl: 'https://github.com/o/r/pull/1454', title: 'Post-restart merge', threadId: 't-pr-read', at: now - 6 * min })
    const afterRestart = listRecentMergedPrs(now - 20 * min, now, now)
    expect(afterRestart.map(m => m.prNumber).sort()).toEqual([1452, 1453, 1454, 1455])
    // Force another reload from disk to confirm merged-prs.json holds all pre- and post-restart entries.
    _resetMergedPrsForTesting(true)
    expect(listRecentMergedPrs(now - 20 * min, now, now).map(m => m.prNumber).sort()).toEqual([1452, 1453, 1454, 1455])
    // Reading only one of two watching threads keeps #1452 visible; reading specialist's moved thread suppresses #1455.
    const partial = changesSince(now - 20 * min, now, { 't-pr-a': mark(now - 4 * min), 't-pr-read': mark(now - 5 * min), 't-spec-moved': mark(now - 5 * min) })
    expect(partial.changes.map(c => [c.kind, c.name, c.text, c.kind === 'pr' ? c.url : undefined])).toEqual([
      ['session', 'need-p', 'Needs you: Approve', undefined],
      ['session', 'crash-p', 'crashed', undefined],
      ['pr', '#1452', 'merged: Web: page long chats', prUrl],
      ['session', 'reply-p', 'Newest casual reply', undefined],
    ])
    expect(partial.changes[2]!.at).toBe(now - 5 * min)
    // Reading both watching threads suppresses the PR.
    const allRead = changesSince(now - 20 * min, now, { 't-pr-a': mark(now - 4 * min), 't-pr-b': mark(now - 4 * min), 't-pr-read': mark(now - 5 * min), 't-spec-moved': mark(now - 5 * min) })
    expect(allRead.changes.some(c => c.kind === 'pr')).toBe(false)
    // Mutating returned clones does not corrupt internal state.
    afterRestart[0]!.threadIds.push('mutated')
    expect(listRecentMergedPrs(now - 20 * min, now, now).some(m => m.threadIds.includes('mutated'))).toBe(false)
    // Whitespace/invisible-only title renders bare 'merged' (no dangling colon); non-finite/stale at cannot overwrite or drop retained PRs.
    recordMergedPr({ prUrl: 'https://github.com/o/r/pull/1456', title: ' \u200b\t ', at: now - 4 * min })
    recordMergedPr({ prUrl: 'https://github.com/o/r/pull/1456', title: 'Older ignored', at: now - KEEP_DAYS_DEFAULT * DAY_MS - 1 })
    recordMergedPr({ prUrl: 'https://github.com/o/r/pull/1456', at: NaN })
    recordMergedPr({ prUrl: 'https://github.com/o/r/pull/1456', at: Infinity })
    expect(changesSince(now - 20 * min, now, { 't-pr-a': mark(now - 4 * min), 't-pr-b': mark(now - 4 * min), 't-pr-read': mark(now - 5 * min), 't-spec-moved': mark(now - 5 * min) }).changes.filter(c => c.kind === 'pr').map(c => [c.name, c.text, c.at])).toEqual([['#1456', 'merged', now - 4 * min]])
    // Corrupt JSON on disk is ignored cleanly without throwing.
    writeFileSync(join(STATE_DIR, 'merged-prs.json'), '{not json')
    _resetMergedPrsForTesting(true)
    expect(listRecentMergedPrs(0, now, now)).toEqual([])
    // Retention keeps exact boundary (now - MERGED_KEEP_MS) and drops 1ms older; caps at 50 newest entries.
    recordMergedPr({ prUrl: 'https://github.com/o/r/pull/98', title: 'Exact edge', at: now - KEEP_DAYS_DEFAULT * DAY_MS })
    recordMergedPr({ prUrl: 'https://github.com/o/r/pull/99', title: 'Too old', at: now - KEEP_DAYS_DEFAULT * DAY_MS - 1 })
    expect(listRecentMergedPrs(0, now, now).map(m => m.prNumber)).toEqual([98])
    for (let i = 1; i <= 55; i++) recordMergedPr({ prUrl: `https://github.com/o/r/pull/${2000 + i}`, at: now - (60 - i) * 1000 })
    const capped = listRecentMergedPrs(0, now, now)
    expect(capped.length).toBe(50)
    expect(capped.some(m => m.prNumber === 2001)).toBe(false)
    expect(capped.some(m => m.prNumber === 2055)).toBe(true)
  } finally {
    setSystemTime()
    removeSpecialist('spec-pr')
    _resetMergedPrsForTesting()
    registry.delete('need-p')
    registry.delete('reply-p')
    threadRegistry.threads.delete('t-crash-p')
  }
})

// Guards: a browser's garbled time throwing, or reading days without end.
test('since takes any number', () => {
  for (const from of [NaN, -Infinity, 9e15]) expect(changesSince(from, undefined, {}).changes).toEqual([])
  expect(() => changesSince(0, undefined, {})).not.toThrow()
})

// Guards: Claude's or an engine's quota read and never put on the page.
test('the limits drawn include what an engine reads of its own', () => {
  const agy = resolveEngine('agy'), line = { label: 'Antigravity subscription, weekly', left: 0, at: 0 }, real = agy.limits
  Object.assign(agy, { limits: () => [line] })
  _setUsageAlertsIO({ send: () => {}, log: () => {}, now: () => 1, relativeTime: () => undefined, load: () => ({}), save: () => {} })
  reportUsage({ kind: 'five_hour', percentUsed: 40, source: 'claude' })
  try { expect(fleetNow().limits).toEqual([{ label: 'Claude, 5-hour', left: 60, at: 1 }, line]) } finally { Object.assign(agy, { limits: real }); _resetUsageAlertsIO() }
})

// Guards: a close-only watch, which never learns the checks, hiding in the fleet what another watch of the PR knows.
test('a PR watched twice is one in the fleet, with the checks one of its watches knows', () => {
  const url = 'https://github.com/o/fleet/pull/7'
  const watch = (to: string, prUrl: string, lastCheckStatus: string) => _setWatchForTesting({ prUrl, owner: 'o', repo: 'fleet', prNumber: 7, to, threadId: to, lastCheckStatus } as never)
  watch('t-pm', `${url}/files`, 'failure'); watch('t-kid', url, 'unknown')
  try { expect(fleetNow().prs.filter(p => p.repo === 'fleet').map(p => p.check)).toEqual(['failure']) } finally { unwatchPr(url) }
})
