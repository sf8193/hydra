import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { ghApiFetch, _clearGhCacheForTesting, _resetGhLoginForTesting, _setGhTokenForTesting } from '../gh-api.js'
import { prWatchDeps, listWatches, unwatchPr, _pollForTesting, _setPortsForTesting, _setWatchForTesting, type WatchEntry } from '../pr-watch.js'
import { recordOwnPost, _resetOwnPostsForTesting } from '../own-posts.js'
import type { DeliverOutcome } from '../../../app/targets.js'
import { gateway } from '../../../infra/config.js'
import { registry } from '../../../sessions/registry.js'

process.stderr.write = (() => true) as any

describe('ghApiFetch conditional requests', () => {
  const realFetch = globalThis.fetch
  let sent: Array<Record<string, string>> = []
  let replies: Response[] = []

  beforeEach(() => {
    sent = []; replies = []
    _setGhTokenForTesting('t')
    _clearGhCacheForTesting()
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      sent.push(init.headers as Record<string, string>)
      return replies.shift()!
    }) as typeof fetch
  })
  afterEach(() => {
    globalThis.fetch = realFetch
    _setGhTokenForTesting(null)
    _clearGhCacheForTesting()
  })

  const ok = (body: unknown, etag?: string, remaining = '4000') =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'X-RateLimit-Remaining': remaining, ...etag && { ETag: etag } } })
  const notModified = (remaining = '4000') => new Response(null, { status: 304, headers: { 'X-RateLimit-Remaining': remaining } })

  test('a 304 answers with the body of the 200 that set the ETag', async () => {
    replies = [ok({ n: 1 }, '"e1"'), notModified()]
    expect(await ghApiFetch('repos/o/r/pulls/1')).toEqual({ n: 1 })
    expect(await ghApiFetch('repos/o/r/pulls/1')).toEqual({ n: 1 })
    expect(sent[0]['If-None-Match']).toBeUndefined()
    expect(sent[1]['If-None-Match']).toBe('"e1"')
  })

  test('a new 200 replaces the cached ETag and body', async () => {
    replies = [ok({ n: 1 }, '"e1"'), ok({ n: 2 }, '"e2"'), notModified()]
    await ghApiFetch('x')
    expect(await ghApiFetch('x')).toEqual({ n: 2 })
    expect(await ghApiFetch('x')).toEqual({ n: 2 })
    expect(sent[2]['If-None-Match']).toBe('"e2"')
  })

  test('each endpoint has its own ETag', async () => {
    replies = [ok({ a: 1 }, '"a"'), ok({ b: 1 }, '"b"'), notModified()]
    await ghApiFetch('a')
    await ghApiFetch('b')
    expect(await ghApiFetch('a')).toEqual({ a: 1 })
    expect(sent[2]['If-None-Match']).toBe('"a"')
  })

  test('a 200 without an ETag is not cached: the next request is unconditional', async () => {
    replies = [ok({ n: 1 }), ok({ n: 2 })]
    await ghApiFetch('x')
    expect(await ghApiFetch('x')).toEqual({ n: 2 })
    expect(sent[1]['If-None-Match']).toBeUndefined()
  })

  test('an entry idle for 15 minutes is dropped when another response is cached', async () => {
    replies = [ok({ n: 1 }, '"old"'), ok({ m: 1 }, '"other"'), ok({ n: 2 }, '"new"')]
    await ghApiFetch('x')
    setSystemTime(new Date(Date.now() + 15 * 60 * 1000 + 1))
    try {
      await ghApiFetch('y')
      await ghApiFetch('x')
    } finally { setSystemTime() }
    expect(sent[2]['If-None-Match']).toBeUndefined()
  })

  test('a 304 keeps its entry alive: one answered only by 304s for 15 minutes is still sent conditionally', async () => {
    replies = [ok({ n: 1 }, '"e1"'), notModified(), ok({ m: 1 }, '"other"'), notModified()]
    await ghApiFetch('x')
    setSystemTime(new Date(Date.now() + 10 * 60 * 1000))
    try {
      await ghApiFetch('x')
      setSystemTime(new Date(Date.now() + 10 * 60 * 1000))
      await ghApiFetch('y')
      expect(await ghApiFetch('x')).toEqual({ n: 1 })
    } finally { setSystemTime() }
    expect(sent[3]['If-None-Match']).toBe('"e1"')
  })

  test('a spent rate limit still skips the cycle, 304 or not', async () => {
    replies = [ok({ n: 1 }, '"e1"'), notModified('0')]
    await ghApiFetch('x')
    expect(await ghApiFetch('x')).toBeNull()
  })

  test('a failed request returns null and keeps the cached entry for the next one', async () => {
    replies = [ok({ n: 1 }, '"e1"'), new Response('boom', { status: 502 }), notModified()]
    await ghApiFetch('x')
    expect(await ghApiFetch('x')).toBeNull()
    expect(await ghApiFetch('x')).toEqual({ n: 1 })
    expect(sent[2]['If-None-Match']).toBe('"e1"')
  })
})

describe('comment cursors', () => {
  const URL = 'https://github.com/o/r/pull/11'
  const real = { api: prWatchDeps.api, send: gateway.send, persist: registry.persist }
  let requested: string[] = []
  let reviewComments: any[] = []
  let issueComments: any[] = []
  let answer: DeliverOutcome
  let deliveries = 0
  const landed = (): DeliverOutcome => ({ ok: true, status: 'queued', sessionId: 's', sessionName: 'n', threadId: 'thread-w', revived: false })
  const entry = () => listWatches().find(w => w.prUrl === URL)!
  const commentUrls = () => requested.filter(e => e.includes('/comments'))

  function seed(extra: Partial<WatchEntry> = {}): void {
    _setWatchForTesting({
      prUrl: URL, owner: 'o', repo: 'r', prNumber: 11, to: 'thread-w', revive: true, threadId: 'thread-w',
      lastCheckedAt: '2026-11-08T00:00:00Z', lastReviewCommentId: 10, lastIssueCommentId: 20, lastReviewId: 0,
      lastHeadSha: 'h1', lastCheckStatus: 'success', createdAt: 1, ...extra,
    })
  }
  const comment = (id: number, updated: string, user = 'rev') =>
    ({ id, user: { login: user }, body: `c${id}`, html_url: 'u', created_at: updated, updated_at: updated })

  beforeEach(() => {
    requested = []; reviewComments = []; issueComments = []; deliveries = 0
    answer = landed()
    prWatchDeps.api = async (endpoint: string) => {
      requested.push(endpoint)
      if (endpoint === 'user') return { login: 'me' }
      if (endpoint.endsWith('pulls/11')) return { state: 'open', head: { sha: 'h1' }, mergeable: true }
      if (endpoint.includes('pulls/11/comments')) return reviewComments
      if (endpoint.includes('/reviews')) return []
      if (endpoint.includes('issues/11/comments')) return issueComments
      if (endpoint.includes('check-runs')) return { check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success', html_url: '' }] }
      if (endpoint.endsWith('/status')) return { statuses: [] }
      return null
    }
    _setPortsForTesting({ deliver: async () => { deliveries++; return answer }, onWatchRemoved: () => {} })
    ;(gateway as any).send = async () => ({ id: 'm' })
    ;(registry as any).persist = () => {}
  })
  afterEach(() => {
    unwatchPr(URL)
    Object.assign(prWatchDeps, { api: real.api })
    ;(gateway as any).send = real.send
    ;(registry as any).persist = real.persist
    _resetOwnPostsForTesting()
    _resetGhLoginForTesting()
  })

  test('a watch saved before the cursors reads both lists since lastCheckedAt', async () => {
    seed()
    await _pollForTesting(entry())
    expect(commentUrls()).toEqual([
      'repos/o/r/pulls/11/comments?since=2026-11-08T00:00:00Z&per_page=100',
      'repos/o/r/issues/11/comments?since=2026-11-08T00:00:00Z&per_page=100',
    ])
  })

  test('a quiet PR asks the same comment URLs every poll, so they can be answered with a 304', async () => {
    seed({ reviewCommentsSince: '2026-11-08T05:00:00Z', issueCommentsSince: '2026-11-08T06:00:00Z' })
    reviewComments = [comment(10, '2026-11-08T05:00:00Z')]
    issueComments = [comment(20, '2026-11-08T06:00:00Z')]
    await _pollForTesting(entry())
    const first = commentUrls()
    requested = []
    setSystemTime(new Date(Date.now() + 180_000))
    try { await _pollForTesting(entry()) } finally { setSystemTime() }
    expect(commentUrls()).toEqual(first)
    expect(first[0]).toContain('since=2026-11-08T05:00:00Z')
    expect(deliveries).toBe(0)
  })

  test('a PR with no comments keeps asking the same URLs, from the first poll on', async () => {
    seed()
    await _pollForTesting(entry())
    const first = commentUrls()
    requested = []
    setSystemTime(new Date(Date.now() + 180_000))
    try { await _pollForTesting(entry()) } finally { setSystemTime() }
    expect(commentUrls()).toEqual(first)
    expect(entry().reviewCommentsSince).toBe('2026-11-08T00:00:00Z')
    expect(entry().issueCommentsSince).toBe('2026-11-08T00:00:00Z')
  })

  test('a new issue comment moves the issue cursor only', async () => {
    seed({ reviewCommentsSince: '2026-11-08T05:00:00Z', issueCommentsSince: '2026-11-08T06:00:00Z' })
    issueComments = [comment(21, '2026-11-08T07:30:00Z')]
    await _pollForTesting(entry())
    expect(deliveries).toBe(1)
    expect(entry().issueCommentsSince).toBe('2026-11-08T07:30:00Z')
    expect(entry().reviewCommentsSince).toBe('2026-11-08T05:00:00Z')
  })

  test('a new comment moves only its own list\'s cursor, to the newest update GitHub returned', async () => {
    seed({ reviewCommentsSince: '2026-11-08T05:00:00Z', issueCommentsSince: '2026-11-08T06:00:00Z' })
    reviewComments = [comment(10, '2026-11-08T05:00:00Z'), comment(12, '2026-11-08T07:00:00Z')]
    await _pollForTesting(entry())
    expect(deliveries).toBe(1)
    expect(entry().reviewCommentsSince).toBe('2026-11-08T07:00:00Z')
    expect(entry().issueCommentsSince).toBe('2026-11-08T06:00:00Z')
  })

  test('an edit to an old comment moves the cursor but is not delivered', async () => {
    seed({ reviewCommentsSince: '2026-11-08T05:00:00Z' })
    reviewComments = [{ ...comment(9, '2026-11-08T01:00:00Z'), updated_at: '2026-11-08T08:00:00Z' }]
    await _pollForTesting(entry())
    expect(deliveries).toBe(0)
    expect(entry().reviewCommentsSince).toBe('2026-11-08T08:00:00Z')
  })

  test('an update that does not land restores the cursors with the rest of the read position', async () => {
    seed({ reviewCommentsSince: '2026-11-08T05:00:00Z', issueCommentsSince: '2026-11-08T06:00:00Z' })
    reviewComments = [comment(12, '2026-11-08T07:00:00Z')]
    issueComments = [comment(21, '2026-11-08T07:30:00Z')]
    answer = { ok: false, failure: { kind: 'failed', reason: 'backing off' } }
    await _pollForTesting(entry())
    expect(entry().reviewCommentsSince).toBe('2026-11-08T05:00:00Z')
    expect(entry().issueCommentsSince).toBe('2026-11-08T06:00:00Z')
  })

  test('a failed list holds both cursors', async () => {
    seed({ reviewCommentsSince: '2026-11-08T05:00:00Z', issueCommentsSince: '2026-11-08T06:00:00Z' })
    reviewComments = [comment(12, '2026-11-08T07:00:00Z')]
    issueComments = null as any
    await _pollForTesting(entry())
    expect(entry().reviewCommentsSince).toBe('2026-11-08T05:00:00Z')
    expect(entry().issueCommentsSince).toBe('2026-11-08T06:00:00Z')
  })

  test('while the session\'s own post is still running, the cursors hold so the next poll reads the item again', async () => {
    seed({ reviewCommentsSince: '2026-11-08T05:00:00Z' })
    const at = Date.parse('2026-11-08T06:59:00Z')
    recordOwnPost('thread-w', at, { done: false, prs: [{ owner: 'o', repo: 'r', prNumber: 11 }], numbers: [], anchors: [], unlinked: false })
    reviewComments = [comment(12, '2026-11-08T07:00:00Z', 'me')]
    setSystemTime(new Date('2026-11-08T07:01:00Z'))
    try { await _pollForTesting(entry()) } finally { setSystemTime() }
    expect(deliveries).toBe(0)
    expect(entry().reviewCommentsSince).toBe('2026-11-08T05:00:00Z')
    expect(entry().lastReviewCommentId).toBe(10)
  })
})
