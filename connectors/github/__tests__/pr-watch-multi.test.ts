// Several sessions can watch the same PR independently with their own wake_on list:
// one GitHub fetch per PR per poll, isolated delivery/failure per watcher, per-session unwatch,
// auto-watches never blocked or removed by a close-only watch, and revert-safe pr-watches.json ordering.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  autoWatch, listWatches, parsePersistedWatches, prWatchDeps, retargetWatches, serializeWatches, unwatchBySession,
  unwatchPr, watchPr, _pollAllForTesting, _setPortsForTesting, _setWatchForTesting, type WatchEntry,
} from '../pr-watch.js'
import { advanceSince, earliestSince } from '../pr-feedback.js'
import { handleUnwatchIntercept } from '../../../app/commands/watch.js'
import type { DeliverOutcome } from '../../../app/targets.js'
import { registry } from '../../../sessions/registry.js'
import { clearIdempotency, prEndedKey } from '../../../infra/idempotency.js'
import { STATE_DIR, gateway } from '../../../infra/config.js'

process.stderr.write = (() => true) as any

const URL = 'https://github.com/o/r/pull/42'
const real = { api: prWatchDeps.api, send: gateway.send, pin: gateway.pin, unpin: gateway.unpin }

let apiCalls: string[] = []
let delivered: Array<{ to: string; text: string; opts: any }> = []
let deliverFn: (t: { to: string; revive?: true }, text: string, opts: any) => Promise<DeliverOutcome>
let prState: { state: 'open' | 'closed'; merged?: boolean; headSha: string }
let reviewComments: any[] = []
let ciConclusion: 'success' | 'failure' = 'success'

const landed = (to = 't'): DeliverOutcome => ({ ok: true, status: 'queued', sessionId: 's', sessionName: 's', threadId: to, revived: false })
const settle = async () => { for (let i = 0; i < 10; i++) await Bun.sleep(1) }

beforeEach(() => {
  apiCalls = []; delivered = []; reviewComments = []; ciConclusion = 'success'
  prState = { state: 'open', headSha: 'h1' }
  registry.set('s-parent', { sessionId: 's-parent', threadId: 'th-parent', tmuxName: 'parent' } as any)
  registry.set('s-builder', { sessionId: 's-builder', threadId: 'th-builder', tmuxName: 'builder' } as any)
  registry.set('s-board', { sessionId: 's-board', threadId: 'th-board', tmuxName: 'board' } as any)
  registry.setThread('th-parent', 's-parent')
  registry.setThread('th-builder', 's-builder')
  registry.setThread('th-board', 's-board')
  prWatchDeps.api = async (endpoint: string) => {
    apiCalls.push(endpoint)
    if (endpoint.endsWith('pulls/42')) return { state: prState.state, merged: prState.merged, title: 'PR 42', head: { sha: prState.headSha }, mergeable: true }
    if (endpoint.includes('pulls/42/comments')) return reviewComments
    if (endpoint.includes('/reviews')) return []
    if (endpoint.includes('issues/42/comments')) return []
    if (endpoint.includes('check-runs')) return { check_runs: [{ name: 'ci', status: 'completed', conclusion: ciConclusion, html_url: '' }] }
    if (endpoint.endsWith('/status')) return { statuses: [] }
    return []
  }
  deliverFn = async (t) => landed(t.to)
  _setPortsForTesting({
    deliver: async (t, text, opts) => { delivered.push({ to: t.to, text, opts }); return deliverFn(t, text, opts) },
    onWatchRemoved: () => {},
  })
  ;(gateway as any).send = async () => ({ id: 'm1' })
  ;(gateway as any).pin = async () => {}
  ;(gateway as any).unpin = async () => {}
})

afterEach(() => {
  unwatchPr(URL)
  for (const th of ['th-parent', 'th-builder', 'th-board']) clearIdempotency(prEndedKey(URL, 'merged', th))   // each test merges the PR anew
  Object.assign(prWatchDeps, { api: real.api })
  Object.assign(gateway as any, { send: real.send, pin: real.pin, unpin: real.unpin })
  for (const id of ['s-parent', 's-builder', 's-board']) registry.delete(id)
  for (const th of ['th-parent', 'th-builder', 'th-board']) registry.deleteThread(th)
})

describe('multiple watches on one PR', () => {
  test('two watches on one PR cost one GitHub fetch per poll, and each watcher only gets its own wake_on events', async () => {
    await watchPr(URL, 's-builder', 'th-builder', { wakeOn: ['feedback', 'green', 'close'] })
    await watchPr(URL, 's-parent', 'th-parent', { wakeOn: ['close'] })
    expect(listWatches().filter(w => w.prUrl === URL)).toHaveLength(2)

    apiCalls = []; delivered = []
    const nowIso = new Date().toISOString()
    reviewComments = [{ id: 101, user: { login: 'rev' }, body: 'fix this', path: 'a.ts', line: 1, html_url: 'u', created_at: nowIso, updated_at: nowIso }]
    await _pollAllForTesting()

    // Exactly one GitHub fetch per endpoint for the PR across both watchers.
    expect(apiCalls.filter(e => e.endsWith('pulls/42'))).toHaveLength(1)
    expect(apiCalls.filter(e => e.includes('pulls/42/comments'))).toHaveLength(1)
    expect(apiCalls.filter(e => e.includes('/reviews'))).toHaveLength(1)
    expect(apiCalls.filter(e => e.includes('issues/42/comments'))).toHaveLength(1)
    expect(apiCalls.filter(e => e.includes('check-runs'))).toHaveLength(1)
    expect(apiCalls.filter(e => e.endsWith('/status'))).toHaveLength(1)

    // Builder got green wake + feedback; parent (close-only) got neither.
    expect(delivered.every(d => d.to === 'th-builder')).toBe(true)
    expect(delivered.some(d => d.text.includes('CI is green'))).toBe(true)
    expect(delivered.some(d => d.text.includes('fix this'))).toBe(true)

    // When the PR merges, one fetch tells both watchers and removes both watches.
    apiCalls = []; delivered = []
    prState = { state: 'closed', merged: true, headSha: 'h1' }
    await _pollAllForTesting()
    expect(apiCalls).toEqual(['repos/o/r/pulls/42'])
    expect(delivered.map(d => d.to).sort()).toEqual(['th-builder', 'th-parent'])
    expect(delivered.every(d => d.text.includes('#42 was merged'))).toBe(true)
    expect(listWatches()).toEqual([])
  })

  test('one watcher failing delivery or ending never drops or delays the other watcher\'s notice', async () => {
    await watchPr(URL, 's-builder', 'th-builder')
    await watchPr(URL, 's-parent', 'th-parent', { wakeOn: ['close'] })

    // Builder fails transiently (exit 5) on merge while parent succeeds: parent is notified and unwatched; builder stays to retry.
    prState = { state: 'closed', merged: true, headSha: 'h1' }
    deliverFn = async (t) => t.to === 'th-builder' ? { ok: false, failure: { kind: 'deferred', reason: 'busy' } } : landed(t.to)
    await _pollAllForTesting()
    expect(delivered.map(d => d.to).sort()).toEqual(['th-builder', 'th-parent'])
    expect(listWatches().map(w => w.to)).toEqual(['th-builder'])

    // Next poll retries only builder; parent is not woken twice.
    delivered = []
    deliverFn = async (t) => landed(t.to)
    await _pollAllForTesting()
    expect(delivered.map(d => d.to)).toEqual(['th-builder'])
    expect(listWatches()).toEqual([])
  })

  test('a builder finishing and unwatching its PR leaves the parent\'s close watch alive to hear the merge', async () => {
    await watchPr(URL, 's-builder', 'th-builder')
    await watchPr(URL, 's-parent', 'th-parent', { wakeOn: ['close'] })

    expect(unwatchBySession({ sessionId: 's-builder', threadId: 'th-builder' })).toBe(1)
    expect(listWatches().map(w => w.to)).toEqual(['th-parent'])

    prState = { state: 'closed', merged: true, headSha: 'h1' }
    await _pollAllForTesting()
    expect(delivered.map(d => d.to)).toEqual(['th-parent'])
    expect(delivered[0].text).toContain('#42 was merged')
    expect(listWatches()).toEqual([])
  })

  test('unwatchPr from a session removes only its own watch', async () => {
    await watchPr(URL, 's-builder', 'th-builder')
    await watchPr(URL, 's-parent', 'th-parent', { wakeOn: ['close'] })

    expect(unwatchPr(URL, 's-parent')).toBe(`stopped watching ${URL}`)
    expect(listWatches().map(w => w.to)).toEqual(['th-builder'])
    expect(unwatchPr(URL, 's-parent')).toBe('cannot unwatch — it delivers to builder')
    expect(unwatchPr(URL, 's-builder')).toBe(`stopped watching ${URL}`)
    expect(listWatches()).toEqual([])
  })

  test('two feedback watchers on one PR get distinct idempotency keys so neither suppresses the other', async () => {
    await watchPr(URL, 's-builder', 'th-builder')
    await watchPr(URL, 's-parent', 'th-parent')

    delivered = []
    const nowIso = new Date().toISOString()
    reviewComments = [{ id: 201, user: { login: 'rev' }, body: 'same comment', path: 'a.ts', line: 1, html_url: 'u', created_at: nowIso, updated_at: nowIso }]
    await _pollAllForTesting()

    expect(delivered.map(d => d.to).sort()).toEqual(['th-builder', 'th-parent'])
    const keys = delivered.map(d => d.opts.idempotencyKey as string)
    expect(keys[0]).not.toBe(keys[1])
    expect(keys.every(k => k.startsWith(`prwatch:${URL}:`))).toBe(true)
  })

  test('shared fetch never rewinds a sibling watcher\'s cursor and earliestSince honors empty cursors', async () => {
    expect(earliestSince(['', '2026-12-25T12:00:00Z'])).toBe('')
    expect(earliestSince(['2026-12-25T12:00:00Z', ''])).toBe('')
    expect(earliestSince(['2026-12-25T12:00:00Z', '2026-12-25T10:00:00Z'])).toBe('2026-12-25T10:00:00Z')
    expect(advanceSince('2026-12-25T12:00:00Z', [{ updated_at: '2026-12-25T11:00:00Z' }], '2026-12-25T09:00:00Z')).toBe('2026-12-25T12:00:00Z')
    expect(advanceSince('2026-12-25T12:00:00Z', [{ updated_at: '2026-12-25T13:00:00Z' }], '2026-12-25T09:00:00Z')).toBe('2026-12-25T13:00:00Z')

    _setWatchForTesting({ prUrl: URL, owner: 'o', repo: 'r', prNumber: 42, to: 'th-builder', revive: true, threadId: 'th-builder', lastCheckedAt: '2026-12-25T10:00:00Z', reviewCommentsSince: '2026-12-25T10:00:00Z', lastReviewCommentId: 50, lastIssueCommentId: 0, lastReviewId: 0, lastHeadSha: 'h1', lastCheckStatus: 'success', createdAt: 1 })
    _setWatchForTesting({ prUrl: URL, owner: 'o', repo: 'r', prNumber: 42, to: 'th-parent', revive: true, threadId: 'th-parent', lastCheckedAt: '2026-12-25T12:00:00Z', reviewCommentsSince: '2026-12-25T12:00:00Z', lastReviewCommentId: 100, lastIssueCommentId: 0, lastReviewId: 0, lastHeadSha: 'h1', lastCheckStatus: 'success', createdAt: 2 })
    reviewComments = [{ id: 80, user: { login: 'rev' }, body: 'older than parent', path: 'a.ts', line: 1, html_url: 'u', created_at: '2026-12-25T11:00:00Z', updated_at: '2026-12-25T11:00:00Z' }]
    await _pollAllForTesting()

    expect(listWatches().find(w => w.to === 'th-parent')?.reviewCommentsSince).toBe('2026-12-25T12:00:00Z')
    expect(listWatches().find(w => w.to === 'th-builder')?.reviewCommentsSince).toBe('2026-12-25T11:00:00Z')
  })

  test('failed CI-failure delivery never leaks failure status to disk when a sibling concurrently persists', async () => {
    await watchPr(URL, 's-builder', 'th-builder')
    await watchPr(URL, 's-parent', 'th-parent')

    // Head moves to failing h2: parent lands and persists immediately, builder fails transiently.
    prState = { state: 'open', headSha: 'h2' }
    ciConclusion = 'failure'
    deliverFn = async (t) => t.to === 'th-builder' ? { ok: false, failure: { kind: 'deferred', reason: 'busy' } } : landed(t.to)
    await _pollAllForTesting()

    const onDisk = parsePersistedWatches(readFileSync(join(STATE_DIR, 'pr-watches.json'), 'utf8'))
    expect(onDisk.find(w => w.to === 'th-parent')?.lastCheckStatus).toBe('failure')
    expect(onDisk.find(w => w.to === 'th-builder')?.lastCheckStatus).toBe('success')
    expect(onDisk.find(w => w.to === 'th-builder')?.lastHeadSha).toBe('h1')
  })

  test('upgrading own close-only watch to include feedback inherits auto-watch watermarks or seeds from GitHub', async () => {
    // With a stray auto-watch: inherits its seeded IDs so comments since auto-watch are not lost.
    _setWatchForTesting({ prUrl: URL, owner: 'o', repo: 'r', prNumber: 42, to: 'th-board', revive: true, threadId: 'th-board', lastCheckedAt: '2026-12-25T11:00:00Z', lastReviewCommentId: 77, lastIssueCommentId: 88, lastReviewId: 99, lastHeadSha: 'h1', lastCheckStatus: 'success', createdAt: 1, auto: true })
    await watchPr(URL, 's-builder', 'th-builder', { wakeOn: ['close'] })
    await watchPr(URL, 's-builder', 'th-builder', { wakeOn: ['feedback', 'close'] })
    const upgraded = listWatches().find(w => w.to === 'th-builder')!
    expect(upgraded.lastReviewCommentId).toBe(77)
    expect(upgraded.lastIssueCommentId).toBe(88)
    expect(upgraded.lastReviewId).toBe(99)
    expect(listWatches().some(w => w.to === 'th-board')).toBe(false)

    // Without a stray auto-watch: plain rewatch on close-only does not hit GitHub; upgrading to feedback seeds IDs.
    unwatchPr(URL)
    reviewComments = [{ id: 300, user: { login: 'rev' }, body: 'old', path: 'a.ts', line: 1, html_url: 'u', created_at: '2026-12-25T10:00:00Z', updated_at: '2026-12-25T10:00:00Z' }]
    await watchPr(URL, 's-builder', 'th-builder', { wakeOn: ['close'] })
    expect(listWatches()[0].lastReviewCommentId).toBe(0)
    apiCalls = []
    await watchPr(URL, 's-builder', 'th-builder', { notifyGreen: true })
    expect(apiCalls).toEqual([])
    expect(listWatches()[0].lastReviewCommentId).toBe(0)
    await watchPr(URL, 's-builder', 'th-builder', { wakeOn: ['feedback', 'close'] })
    expect(listWatches()[0].lastReviewCommentId).toBe(300)
  })
})

describe('auto-watch interaction with non-feedback watches', () => {
  test('a parent\'s close-only watch neither removes an existing auto-watch nor stops a builder\'s auto-watch from being made', async () => {
    // Case 1: parent watches ['close'] first → builder links PR → auto-watch is still created for builder.
    await watchPr(URL, 's-parent', 'th-parent', { wakeOn: ['close'] })
    autoWatch('s-builder', `opened ${URL}`)
    await settle()
    expect(listWatches().map(w => [w.to, w.auto, w.wakeOn])).toEqual([
      ['th-parent', undefined, ['close']],
      ['th-builder', true, undefined],
    ])

    // Parent linking the same PR does not overwrite its own ['close'] watch or add another.
    autoWatch('s-parent', `tracking ${URL}`)
    await settle()
    expect(listWatches().find(w => w.to === 'th-parent')?.wakeOn).toEqual(['close'])
    expect(listWatches()).toHaveLength(2)

    // Case 2: board auto-watches first → parent adds ['close'] → board's auto-watch stays intact until builder claims with feedback.
    unwatchPr(URL)
    autoWatch('s-board', `board ${URL}`)
    await settle()
    await watchPr(URL, 's-parent', 'th-parent', { wakeOn: ['close'] })
    expect(listWatches().map(w => [w.to, w.auto, w.wakeOn])).toEqual([
      ['th-board', true, undefined],
      ['th-parent', undefined, ['close']],
    ])

    // Builder explicitly watches with feedback: claims board's auto-watch, leaves parent's ['close'] watch untouched.
    const claimed = await watchPr(URL, 's-builder', 'th-builder')
    expect(claimed).toContain('moved here from board')
    expect(listWatches().map(w => [w.to, w.auto, w.wakeOn]).sort()).toEqual([
      ['th-builder', undefined, undefined],
      ['th-parent', undefined, ['close']],
    ])
  })
})

describe('retargetWatches with multiple watches', () => {
  test('dedup drops duplicate and persists to disk even when moved is 0', async () => {
    await watchPr(URL, 's-builder', 'th-builder')
    await watchPr(URL, 's-parent', 'th-parent', { wakeOn: ['close'] })
    expect(retargetWatches({ sessionId: 's-parent', threadId: 'th-parent' }, { sessionId: 's-builder', threadId: 'th-builder' })).toBe(0)
    expect(listWatches().map(w => [w.to, w.wakeOn])).toEqual([['th-builder', undefined]])
    const onDisk = parsePersistedWatches(readFileSync(join(STATE_DIR, 'pr-watches.json'), 'utf8'))
    expect(onDisk.map(w => w.to)).toEqual(['th-builder'])
  })

  test('collision merges wakeOn union and keeps feedback cursors for both winners (auto and explicit builder)', async () => {
    const cases: Array<{ builderAuto: boolean; winner: 'builder' | 'parent' }> = [
      { builderAuto: true, winner: 'builder' },
      { builderAuto: true, winner: 'parent' },
      { builderAuto: false, winner: 'builder' },
      { builderAuto: false, winner: 'parent' },
    ]
    for (const { builderAuto, winner } of cases) {
      unwatchPr(URL)
      _setWatchForTesting({
        prUrl: URL, owner: 'o', repo: 'r', prNumber: 42, to: 'th-builder', revive: true, threadId: 'th-builder',
        lastCheckedAt: '2026-12-25T10:00:00Z', reviewCommentsSince: '2026-12-25T10:05:00Z', issueCommentsSince: '2026-12-25T10:06:00Z',
        lastReviewCommentId: 55, lastIssueCommentId: 66, lastReviewId: 77, lastHeadSha: 'h1', lastCheckStatus: 'success',
        createdAt: 1, ...(builderAuto ? { auto: true as const } : { wakeOn: ['feedback', 'green', 'close'] }),
      })
      _setWatchForTesting({
        prUrl: URL, owner: 'o', repo: 'r', prNumber: 42, to: 'th-parent', revive: true, threadId: 'th-parent',
        lastCheckedAt: '2026-12-25T09:00:00Z', lastReviewCommentId: 0, lastIssueCommentId: 0, lastReviewId: 0,
        lastHeadSha: '', lastCheckStatus: 'unknown', createdAt: 2, wakeOn: ['close'],
      })

      const builder = { sessionId: 's-builder', threadId: 'th-builder' }
      const parent = { sessionId: 's-parent', threadId: 'th-parent' }
      if (winner === 'builder') retargetWatches(parent, builder)
      else retargetWatches(builder, parent)

      const kept = listWatches()
      expect(kept).toHaveLength(1)
      expect(kept[0].to).toBe(winner === 'builder' ? 'th-builder' : 'th-parent')
      // Union of wakeOn preserves feedback (and green when explicit builder had it).
      expect(kept[0].wakeOn).toEqual(builderAuto ? undefined : ['feedback', 'green', 'close'])
      // Feedback side's comment and CI cursors are preserved whichever side won.
      expect(kept[0].lastReviewCommentId).toBe(55)
      expect(kept[0].lastIssueCommentId).toBe(66)
      expect(kept[0].lastReviewId).toBe(77)
      expect(kept[0].reviewCommentsSince).toBe('2026-12-25T10:05:00Z')
      expect(kept[0].issueCommentsSince).toBe('2026-12-25T10:06:00Z')
      expect(kept[0].lastHeadSha).toBe('h1')
      expect(kept[0].lastCheckStatus).toBe('success')

      // Subsequent review comment + CI failure reaches the surviving watch.
      delivered = []
      reviewComments = [{ id: 80, user: { login: 'rev' }, body: 'fix me', path: 'a.ts', line: 1, html_url: 'u', created_at: '2026-12-25T12:00:00Z', updated_at: '2026-12-25T12:00:00Z' }]
      prState = { state: 'open', headSha: 'h2' }
      ciConclusion = 'failure'
      await _pollAllForTesting()
      expect(delivered).toHaveLength(1)
      expect(delivered[0].text).toContain('fix me')
      expect(delivered[0].text).toContain('CI Failed')
      reviewComments = []; prState = { state: 'open', headSha: 'h1' }; ciConclusion = 'success'
    }
  })

  test('collision copies loser greenWokenSha only when winner did not already watch for green', () => {
    // Winner already watches green and has NOT been woken yet: loser's greenWokenSha must NOT suppress winner's wake.
    unwatchPr(URL)
    _setWatchForTesting({ prUrl: URL, owner: 'o', repo: 'r', prNumber: 42, to: 'th-builder', revive: true, threadId: 'th-builder', lastCheckedAt: '', lastReviewCommentId: 0, lastIssueCommentId: 0, lastReviewId: 0, lastHeadSha: 'h1', lastCheckStatus: 'success', createdAt: 1, wakeOn: ['green', 'close'] })
    _setWatchForTesting({ prUrl: URL, owner: 'o', repo: 'r', prNumber: 42, to: 'th-parent', revive: true, threadId: 'th-parent', lastCheckedAt: '', lastReviewCommentId: 0, lastIssueCommentId: 0, lastReviewId: 0, lastHeadSha: 'h1', lastCheckStatus: 'success', createdAt: 2, wakeOn: ['green', 'close'], greenWokenSha: 'h1' })
    retargetWatches({ sessionId: 's-parent', threadId: 'th-parent' }, { sessionId: 's-builder', threadId: 'th-builder' })
    expect(listWatches()[0].greenWokenSha).toBeUndefined()

    // Winner did NOT watch green: inherits loser's greenWokenSha so an already-woken head does not double-wake.
    unwatchPr(URL)
    _setWatchForTesting({ prUrl: URL, owner: 'o', repo: 'r', prNumber: 42, to: 'th-builder', revive: true, threadId: 'th-builder', lastCheckedAt: '', lastReviewCommentId: 0, lastIssueCommentId: 0, lastReviewId: 0, lastHeadSha: 'h1', lastCheckStatus: 'success', createdAt: 1, wakeOn: ['close'] })
    _setWatchForTesting({ prUrl: URL, owner: 'o', repo: 'r', prNumber: 42, to: 'th-parent', revive: true, threadId: 'th-parent', lastCheckedAt: '', lastReviewCommentId: 0, lastIssueCommentId: 0, lastReviewId: 0, lastHeadSha: 'h1', lastCheckStatus: 'success', createdAt: 2, wakeOn: ['green', 'close'], greenWokenSha: 'h1' })
    retargetWatches({ sessionId: 's-parent', threadId: 'th-parent' }, { sessionId: 's-builder', threadId: 'th-builder' })
    expect(listWatches()[0].greenWokenSha).toBe('h1')
  })
})

describe('review findings 2–6', () => {
  test('finding 2: late feedback watcher is not woken for old issue comments when GitHub ignores sort/direction', async () => {
    const T0 = Date.parse('2026-12-25T00:00:00Z')
    const ic = [
      { id: 101, user: { login: 'rev' }, body: 'ancient', html_url: 'u1', created_at: '2026-12-24T21:00:00Z', updated_at: '2026-12-24T21:00:00Z' },
    ]
    prWatchDeps.api = async (endpoint: string) => {
      if (endpoint.endsWith('pulls/42')) return { state: 'open', merged: false, title: 'PR 42', head: { sha: 'h1' }, mergeable: true }
      if (endpoint.includes('issues/42/comments')) {
        const pp = Number(endpoint.match(/per_page=(\d+)/)?.[1] ?? 100)
        const since = endpoint.match(/since=([^&]*)/)?.[1]
        // GitHub ignores sort/direction on issue comments and returns oldest-first.
        return ic.filter(c => !since || Date.parse(c.updated_at) >= Math.floor(Date.parse(since) / 1000) * 1000).slice(0, pp)
      }
      if (endpoint.includes('check-runs')) return { check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success', html_url: '' }] }
      if (endpoint.endsWith('/status')) return { statuses: [] }
      return []
    }
    try {
      setSystemTime(new Date(T0))
      await watchPr(URL, 's-builder', 'th-builder')
      // New comment at T0 + 100s delivered to builder (moves builder's issueCommentsSince to T0 + 100s).
      ic.push({ id: 102, user: { login: 'rev' }, body: 'old-for-joiner', html_url: 'u2', created_at: new Date(T0 + 100_000).toISOString(), updated_at: new Date(T0 + 100_000).toISOString() })
      setSystemTime(new Date(T0 + 180_000))
      await _pollAllForTesting()
      expect(delivered.filter(d => d.to === 'th-builder')).toHaveLength(1)

      // 90 minutes later, parent joins with feedback; per_page=1 seeds id 101 (oldest), not 102.
      delivered = []
      setSystemTime(new Date(T0 + 5_400_000))
      await watchPr(URL, 's-parent', 'th-parent')
      setSystemTime(new Date(T0 + 5_580_000))
      await _pollAllForTesting()
      // Parent must NOT receive the 88-minute-old ic102.
      expect(delivered.filter(d => d.to === 'th-parent')).toEqual([])
    } finally { setSystemTime() }
  })

  test('finding 3: unlanded greenWokenSha and greenAnnouncedSha never leak to disk via sibling persist()', async () => {
    const origIsThread = gateway.isThreadId
    ;(gateway as any).isThreadId = () => true
    try {
      await watchPr(URL, 's-parent', 'th-parent', { wakeOn: ['green'], notifyGreen: true })
      await watchPr(URL, 's-builder', 'th-builder')
      // Both already know h1 (pending -> success on h1): parent's send fails and wake returns busy (exit 5),
      // while builder finishes fast and persists. Then restart from disk: parent must still announce and wake.
      const parentEntry = listWatches().find(w => w.to === 'th-parent')!
      parentEntry.lastCheckStatus = 'success' // prevSha === 'h1' && prevStatus === 'success', so parent won't persist after rollback
      let allowSend = false
      const posted: string[] = []
      ;(gateway as any).send = async (ch: string, text: string) => {
        if (ch === 'th-parent' && text.includes('CI green')) {
          await Bun.sleep(10)
          if (!allowSend) throw new Error('send failed')
          posted.push(text)
        }
        return { id: 'm1' }
      }
      deliverFn = async (t) => {
        if (t.to === 'th-parent') { await Bun.sleep(10); return { ok: false, failure: { kind: 'deferred', reason: 'busy' } } }
        return landed(t.to)
      }
      await _pollAllForTesting()

      const onDisk = parsePersistedWatches(readFileSync(join(STATE_DIR, 'pr-watches.json'), 'utf8'))
      const parentDisk = onDisk.find(w => w.to === 'th-parent')!
      expect(parentDisk.greenWokenSha).toBeUndefined()
      expect(parentDisk.greenAnnouncedSha).toBeUndefined()

      // Simulate restart from disk: parent is now free and must receive both the green wake and the green notice.
      unwatchPr(URL)
      for (const e of onDisk) _setWatchForTesting(e)
      delivered = []; allowSend = true
      deliverFn = async (t) => landed(t.to)
      await _pollAllForTesting()
      expect(delivered.filter(d => d.to === 'th-parent' && d.text.includes('CI is green'))).toHaveLength(1)
      expect(posted).toHaveLength(1)
    } finally { ;(gateway as any).isThreadId = origIsThread }
  })

  test('finding 4: handleUnwatchIntercept in a dead thread removes the thread\'s watch and leaves main\'s intact', async () => {
    await watchPr(URL, 's-builder', 'th-builder')
    await watchPr(URL, 'main', 'chan-main', { wakeOn: ['close'] })
    registry.deleteThread('th-builder')

    const replies: string[] = []
    ;(gateway as any).react = async () => {}
    ;(gateway as any).send = async (_ch: string, text: string) => { replies.push(text); return { id: 'm' } }

    await handleUnwatchIntercept({ channelId: 'th-builder', effectiveThreadId: 'th-builder', id: '1', isThread: true } as any, URL)
    expect(replies[0]).toBe(`stopped watching ${URL}`)
    expect(listWatches().map(w => w.to)).toEqual(['main'])

    // Second unwatch in the same dead thread must refuse, never remove main's watch.
    await handleUnwatchIntercept({ channelId: 'th-builder', effectiveThreadId: 'th-builder', id: '2', isThread: true } as any, URL)
    expect(replies[1]).toContain('cannot unwatch')
    expect(listWatches().map(w => w.to)).toEqual(['main'])
  })

  test('finding 5: onWatchRemoved fires only when the last watch on the PR goes', async () => {
    const removed: string[] = []
    _setPortsForTesting({
      deliver: async (t, text, opts) => { delivered.push({ to: t.to, text, opts }); return deliverFn(t, text, opts) },
      onWatchRemoved: e => { removed.push(e.prUrl) },
    })
    await watchPr(URL, 's-builder', 'th-builder')
    await watchPr(URL, 's-parent', 'th-parent', { wakeOn: ['close'] })

    prState = { state: 'closed', merged: true, headSha: 'h1' }
    deliverFn = async (t) => t.to === 'th-builder' ? { ok: false, failure: { kind: 'deferred', reason: 'busy' } } : landed(t.to)
    await _pollAllForTesting()
    expect(listWatches().map(w => w.to)).toEqual(['th-builder'])
    expect(removed).toEqual([])

    deliverFn = async (t) => landed(t.to)
    await _pollAllForTesting()
    expect(listWatches()).toEqual([])
    expect(removed).toEqual([URL])
  })

  test('finding 6: a stuck watcher\'s old cursor + 100-item page cap never starves a healthy sibling', async () => {
    const T0 = Date.parse('2026-12-25T00:00:00Z')
    const ic: any[] = []
    let nextId = 100
    prWatchDeps.api = async (endpoint: string) => {
      if (endpoint.endsWith('pulls/42')) return { state: 'open', merged: false, title: 'PR 42', head: { sha: 'h1' }, mergeable: true }
      if (endpoint.includes('issues/42/comments')) {
        const pp = Number(endpoint.match(/per_page=(\d+)/)?.[1] ?? 100)
        const since = endpoint.match(/since=([^&]*)/)?.[1]
        return ic.filter(c => !since || Date.parse(c.updated_at) >= Math.floor(Date.parse(since) / 1000) * 1000).slice(0, pp)
      }
      if (endpoint.includes('check-runs')) return { check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success', html_url: '' }] }
      if (endpoint.endsWith('/status')) return { statuses: [] }
      return []
    }
    try {
      setSystemTime(new Date(T0))
      await watchPr(URL, 's-builder', 'th-builder')
      await watchPr(URL, 's-parent', 'th-parent')
      deliverFn = async (t) => t.to === 'th-builder' ? { ok: false, failure: { kind: 'deferred', reason: 'busy' } } : landed(t.to)

      for (let poll = 1; poll <= 12; poll++) {
        const ts = new Date(T0 + poll * 180_000 - 60_000).toISOString()
        for (let k = 0; k < 10; k++) {
          const id = ++nextId
          ic.push({ id, user: { login: 'rev' }, body: `c${id}`, html_url: `u${id}`, created_at: ts, updated_at: ts })
        }
        setSystemTime(new Date(T0 + poll * 180_000))
        await _pollAllForTesting()
      }

      const parentBatches = delivered
        .filter(d => d.to === 'th-parent' && d.text.startsWith('[PR Feedback]'))
        .map(d => Number(d.text.match(/— (\d+) new/)?.[1] ?? 0))
      expect(parentBatches).toEqual(Array(12).fill(10))
    } finally { setSystemTime() }
  })

  test('finding 6b: stuck watcher recovers with zero gap across >100 comments, and a capped watcher resumes without skipping', async () => {
    const T0 = Date.parse('2026-12-25T00:00:00Z')
    const makePagedApi = (ic: any[]) => async (endpoint: string) => {
      if (endpoint.endsWith('pulls/42')) return { state: 'open', merged: false, title: 'PR 42', head: { sha: 'h1' }, mergeable: true }
      if (endpoint.includes('issues/42/comments')) {
        const pp = Number(endpoint.match(/[?&]per_page=(\d+)/)?.[1] ?? 100)
        const pg = Number(endpoint.match(/[?&]page=(\d+)/)?.[1] ?? 1)
        const since = endpoint.match(/[?&]since=([^&]*)/)?.[1]
        const filtered = ic.filter(c => !since || Date.parse(c.updated_at) >= Math.floor(Date.parse(since) / 1000) * 1000)
        return filtered.slice((pg - 1) * pp, pg * pp)
      }
      if (endpoint.includes('check-runs')) return { check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success', html_url: '' }] }
      if (endpoint.endsWith('/status')) return { statuses: [] }
      return []
    }

    try {
      // Part A: 150 comments while builder is stuck; builder recovers and must see all 150 both alone and alongside parent.
      for (const who of [['builder'], ['builder', 'parent']] as ReadonlyArray<readonly string[]>) {
        unwatchPr(URL)
        const ic: any[] = []
        let nextId = 100
        let stuck = true
        const got: Record<string, number> = { 'th-builder': 0, 'th-parent': 0 }
        prWatchDeps.api = makePagedApi(ic)
        deliverFn = async (t, text) => {
          if (stuck && t.to === 'th-builder') return { ok: false, failure: { kind: 'deferred', reason: 'busy' } }
          const m = text.match(/— (\d+) new/)
          if (m) got[t.to] = (got[t.to] ?? 0) + Number(m[1])
          return landed(t.to)
        }
        setSystemTime(new Date(T0))
        for (const w of who) await watchPr(URL, `s-${w}`, `th-${w}`)
        for (let i = 1; i <= 20; i++) {
          if (i <= 15) {
            const ts = new Date(T0 + i * 180_000 - 60_000).toISOString()
            for (let k = 0; k < 10; k++) {
              const id = ++nextId
              ic.push({ id, user: { login: 'rev' }, body: `c${id}`, html_url: `u${id}`, created_at: ts, updated_at: ts })
            }
          }
          if (i === 16) stuck = false
          setSystemTime(new Date(T0 + i * 180_000))
          await _pollAllForTesting()
        }
        expect(got['th-builder']).toBe(150)
        if (who.includes('parent')) expect(got['th-parent']).toBe(150)
      }

      // Part B: 560 comments (exceeds 5-page cap) with an earlier comment edited late — capped watcher resumes with zero skipped.
      unwatchPr(URL)
      const ic: any[] = []
      let totalDelivered = 0
      prWatchDeps.api = makePagedApi(ic)
      deliverFn = async (t, text) => {
        const m = text.match(/— (\d+) new/)
        if (m) totalDelivered += Number(m[1])
        return landed(t.to)
      }
      setSystemTime(new Date(T0))
      await watchPr(URL, 's-builder', 'th-builder')
      for (let i = 1; i <= 560; i++) {
        const ts = new Date(T0 + i * 1000).toISOString()
        ic.push({ id: 100 + i, user: { login: 'rev' }, body: `c${i}`, html_url: `u${i}`, created_at: ts, updated_at: ts })
      }
      // Edit an early comment to a timestamp AFTER comment 560: resuming a capped list must still not skip 501..560.
      ic[0].updated_at = new Date(T0 + 700_000).toISOString()

      setSystemTime(new Date(T0 + 800_000))
      await _pollAllForTesting()
      expect(totalDelivered).toBe(500)
      setSystemTime(new Date(T0 + 980_000))
      await _pollAllForTesting()
      expect(totalDelivered).toBe(560)
    } finally { setSystemTime() }
  })
})

describe('revert walk against the old loader', () => {
  /** Exact persistence loader from the pre-multi-watch build (Map keyed by prUrl, last-write-wins). */
  function loadAsOldBuild(raw: string): Map<string, WatchEntry> {
    const oldMap = new Map<string, WatchEntry>()
    for (const entry of parsePersistedWatches(raw)) oldMap.set(entry.prUrl, entry)
    return oldMap
  }

  test('pr-watches.json writes feedback watches last for each PR so the old build keeps the builder\'s watch on revert', async () => {
    // Insert builder FIRST and parent SECOND (and also reverse order) — serialized output must put feedback watch last either way.
    await watchPr(URL, 's-builder', 'th-builder')
    await watchPr(URL, 's-parent', 'th-parent', { wakeOn: ['close'] })
    const raw1 = serializeWatches(listWatches())
    const old1 = loadAsOldBuild(raw1)
    expect(old1.size).toBe(1)
    expect(old1.get(URL)?.to).toBe('th-builder')
    expect(old1.get(URL)?.wakeOn).toBeUndefined()

    // Reverse insertion order: parent first, auto-watch second, builder third (or parent + auto only).
    unwatchPr(URL)
    _setWatchForTesting({ prUrl: URL, owner: 'o', repo: 'r', prNumber: 42, to: 'th-builder', revive: true, threadId: 'th-builder', lastCheckedAt: '', lastReviewCommentId: 0, lastIssueCommentId: 0, lastReviewId: 0, lastHeadSha: 'h1', lastCheckStatus: 'success', createdAt: 1 })
    _setWatchForTesting({ prUrl: URL, owner: 'o', repo: 'r', prNumber: 42, to: 'th-board', revive: true, threadId: 'th-board', lastCheckedAt: '', lastReviewCommentId: 0, lastIssueCommentId: 0, lastReviewId: 0, lastHeadSha: 'h1', lastCheckStatus: 'success', createdAt: 2, auto: true })
    _setWatchForTesting({ prUrl: URL, owner: 'o', repo: 'r', prNumber: 42, to: 'th-parent', revive: true, threadId: 'th-parent', lastCheckedAt: '', lastReviewCommentId: 0, lastIssueCommentId: 0, lastReviewId: 0, lastHeadSha: 'h1', lastCheckStatus: 'success', createdAt: 3, wakeOn: ['close'] })
    const raw2 = serializeWatches(listWatches())
    expect(loadAsOldBuild(raw2).get(URL)?.to).toBe('th-builder')

    // New build restores ALL entries from the same file without losing any watcher.
    const reloaded = parsePersistedWatches(raw2)
    expect(reloaded.map(e => e.to).sort()).toEqual(['th-board', 'th-builder', 'th-parent'])
  })

  test('a PR with only a close watch loads cleanly in the old build (accepted revert cost: receives default events until upgraded)', async () => {
    await watchPr(URL, 's-parent', 'th-parent', { wakeOn: ['close'] })
    const raw = serializeWatches(listWatches())
    const old = loadAsOldBuild(raw)
    expect(old.get(URL)?.to).toBe('th-parent')
  })
})
