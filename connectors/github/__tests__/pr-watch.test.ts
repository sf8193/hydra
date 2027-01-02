import { describe, test, expect, afterEach, beforeEach } from 'bun:test'
import { gateway } from '../../../infra/config.js'
import { parsePrUrl } from '../../../shared/pr-url.js'
import { maxId, watchPr, unwatchPr, listWatches, parsePersistedWatches, applyCheckResult, formatWatchEntry, selectNewReviews, prWatchDeps, _setPortsForTesting, _setWatchForTesting, type WatchEntry, type CheckResult } from '../pr-watch.js'
import type { DeliverOutcome } from '../../../app/targets.js'
import { setSpecialist, removeSpecialist } from '../../../sessions/specialists.js'
import { WATCH_ERRORS } from '../../../infra/detect-pr.js'
import { parseWatchCommand } from '../../../app/commands/watch.js'
import { UNIVERSAL_TOOLS } from '../../../shared/tool-definitions.js'
import { registry } from '../../../sessions/registry.js'
import { transport } from '../../../sessions/bridge-transport.js'

// Suppress stderr
process.stderr.write = (() => true) as any

// ---------------------------------------------------------------------------
// parsePrUrl
// ---------------------------------------------------------------------------

describe('parsePrUrl', () => {
  test('parses standard GitHub PR URL', () => {
    expect(parsePrUrl('https://github.com/sf8193/hydra/pull/33')).toEqual({
      owner: 'sf8193', repo: 'hydra', prNumber: 33,
    })
  })

  test('parses URL with trailing slash', () => {
    expect(parsePrUrl('https://github.com/owner/repo/pull/123/')).toEqual({
      owner: 'owner', repo: 'repo', prNumber: 123,
    })
  })

  test('parses URL with extra path segments', () => {
    expect(parsePrUrl('https://github.com/owner/repo/pull/42/files')).toEqual({
      owner: 'owner', repo: 'repo', prNumber: 42,
    })
  })

  test('returns null for non-GitHub URL', () => {
    expect(parsePrUrl('https://gitlab.com/owner/repo/pull/1')).toBeNull()
  })

  test('returns null for GitHub URL without pull path', () => {
    expect(parsePrUrl('https://github.com/owner/repo/issues/5')).toBeNull()
  })

  test('returns null for empty string', () => {
    expect(parsePrUrl('')).toBeNull()
  })

  test('returns null for malformed URL', () => {
    expect(parsePrUrl('not a url')).toBeNull()
  })

  test('parses URL with hyphenated owner and repo', () => {
    expect(parsePrUrl('https://github.com/my-org/my-repo/pull/999')).toEqual({
      owner: 'my-org', repo: 'my-repo', prNumber: 999,
    })
  })
})

// ---------------------------------------------------------------------------
// maxId
// ---------------------------------------------------------------------------

describe('maxId', () => {
  test('returns max id from array', () => {
    expect(maxId([{ id: 1 }, { id: 5 }, { id: 3 }])).toBe(5)
  })

  test('returns 0 for empty array', () => {
    expect(maxId([])).toBe(0)
  })

  test('returns 0 for null', () => {
    expect(maxId(null)).toBe(0)
  })

  test('returns 0 for non-array', () => {
    expect(maxId('not an array' as any)).toBe(0)
  })

  test('handles items with missing id', () => {
    expect(maxId([{ id: 10 }, { name: 'no id' }, { id: 3 }])).toBe(10)
  })

  test('single item', () => {
    expect(maxId([{ id: 42 }])).toBe(42)
  })
})

// ---------------------------------------------------------------------------
// WATCH_ERRORS
// ---------------------------------------------------------------------------

describe('WATCH_ERRORS', () => {
  test('PR_CLOSED formats with url and state', () => {
    expect(WATCH_ERRORS.PR_CLOSED('https://github.com/o/r/pull/1', 'merged'))
      .toBe('PR https://github.com/o/r/pull/1 is merged — provide a URL for the current PR')
  })

  test('INVALID_URL formats with url', () => {
    expect(WATCH_ERRORS.INVALID_URL('https://enterprise.git/foo'))
      .toBe('detected URL from current branch but it doesn\'t look like a GitHub PR: https://enterprise.git/foo')
  })

  test('static error messages are strings', () => {
    expect(typeof WATCH_ERRORS.NO_SESSION).toBe('string')
    expect(typeof WATCH_ERRORS.NO_CWD).toBe('string')
    expect(typeof WATCH_ERRORS.NO_PR).toBe('string')
  })
})

// ---------------------------------------------------------------------------
// Watch map operations (real module map; seeded directly, no network)
// ---------------------------------------------------------------------------

// A watch made in thread-1 delivers to thread-1, revived when its session is dead.
function seedWatch(prUrl: string, extra: Partial<WatchEntry> = {}): void {
  _setWatchForTesting({ prUrl, owner: 'o', repo: 'r', prNumber: 1, to: 'thread-1', revive: true, threadId: 'thread-1', lastCheckedAt: '', lastReviewCommentId: 0, lastIssueCommentId: 0, lastReviewId: 0, lastHeadSha: '', lastCheckStatus: 'unknown', createdAt: Date.now(), ...extra })
}

describe('watch map operations', () => {
  const URL1 = 'https://github.com/o/r/pull/1'
  const seed = (prUrl: string) => seedWatch(prUrl)
  const watched = (prUrl: string) => listWatches().some(w => w.prUrl === prUrl)

  beforeEach(() => {
    registry.set('sess-1', { sessionId: 'sess-1', threadId: 'thread-1', tmuxName: 'one' } as any)
    registry.set('sess-2', { sessionId: 'sess-2', threadId: 'thread-2', tmuxName: 'two' } as any)
  })
  afterEach(() => { unwatchPr(URL1); registry.delete('sess-1'); registry.delete('sess-2') })

  test('same-session duplicate watch returns already watching; another session adds its own watch without replacing the first', async () => {
    seed(URL1)
    expect(await watchPr(URL1, 'sess-1', 'thread-1')).toBe(`already watching ${URL1} (→ thread thread-1)`)
    const orig = prWatchDeps.api
    prWatchDeps.api = (async (p: string) => p.endsWith('/pulls/1') ? { state: 'open', merged: false, head: { sha: 's1' } } : []) as typeof prWatchDeps.api
    try {
      expect(await watchPr(URL1, 'sess-2', 'thread-2')).toContain(`watching ${URL1}`)
    } finally { prWatchDeps.api = orig }
    expect(listWatches().filter(w => w.prUrl === URL1).map(w => w.to).sort()).toEqual(['thread-1', 'thread-2'])
  })

  test('invalid URL throws', async () => {
    await expect(watchPr('https://not-github.com/foo', 's', 't')).rejects.toThrow('invalid PR URL')
  })

  test('unwatch removes entry', () => {
    seed(URL1)
    expect(unwatchPr(URL1, 'sess-1')).toBe(`stopped watching ${URL1}`)
    expect(watched(URL1)).toBe(false)
  })

  test('unwatch non-existent returns not watching', () => {
    expect(unwatchPr('https://github.com/o/r/pull/999')).toBe('not watching https://github.com/o/r/pull/999')
  })

  test('unwatch by wrong session is rejected', () => {
    seed(URL1)
    expect(unwatchPr(URL1, 'sess-2')).toBe('cannot unwatch — it delivers to thread thread-1')
    expect(watched(URL1)).toBe(true)
  })

  test('unwatch by main session is allowed', () => {
    seed(URL1)
    expect(unwatchPr(URL1, 'main')).toBe(`stopped watching ${URL1}`)
    expect(watched(URL1)).toBe(false)
  })

  test('unwatch without callerSessionId is allowed', () => {
    seed(URL1)
    expect(unwatchPr(URL1)).toBe(`stopped watching ${URL1}`)
    expect(watched(URL1)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Opt-in green CI notice
// ---------------------------------------------------------------------------

describe('notify-green: persistence', () => {
  const base = { prUrl: 'https://github.com/o/r/pull/7', owner: 'o', repo: 'r', prNumber: 7, to: 't', revive: true, threadId: 't', lastCheckedAt: '', lastReviewCommentId: 0, lastIssueCommentId: 0, lastReviewId: 0, createdAt: 1 }

  test('old JSON without the fields loads as opted out, with backfilled CI fields', () => {
    const [e] = parsePersistedWatches(JSON.stringify([base]))
    expect(e.notifyGreen).toBeUndefined()
    expect(!!e.notifyGreen).toBe(false)
    expect(e.greenAnnouncedSha).toBeUndefined()
    expect(e.lastHeadSha).toBe('')
    expect(e.lastCheckStatus).toBe('unknown')
  })

  test('new fields round-trip (notifyGreen, wakeOn, greenWokenSha) and stay revert-safe for older builds', () => {
    const entry = { ...base, lastHeadSha: 'abc', lastCheckStatus: 'success', notifyGreen: true, greenAnnouncedSha: 'abc', wakeOn: ['feedback', 'green', 'close'], greenWokenSha: 'abc' }
    const json = JSON.stringify([entry], null, 2)
    const [e] = parsePersistedWatches(json)
    expect(e.notifyGreen).toBe(true)
    expect(e.greenAnnouncedSha).toBe('abc')
    expect(e.wakeOn).toEqual(['feedback', 'green', 'close'])
    expect(e.greenWokenSha).toBe('abc')

    // Default wakeOn ['feedback', 'close'] normalizes back to omitted on load, matching older persisted watches.
    const [def] = parsePersistedWatches(JSON.stringify([{ ...base, wakeOn: ['feedback', 'close'] }]))
    expect(def.wakeOn).toBeUndefined()

    // Revert walk: old build's loader ignores wakeOn/greenWokenSha and preserves notifyGreen/greenAnnouncedSha without error.
    const oldLoaded = JSON.parse(json) as Array<Record<string, unknown>>
    expect(oldLoaded[0].to).toBe('t')
    expect(oldLoaded[0].notifyGreen).toBe(true)
    expect(oldLoaded[0].greenAnnouncedSha).toBe('abc')
  })
})

describe('notify-green & wake_on: watch_pr schema + rewatch rules', () => {
  const URL7 = 'https://github.com/o/r/pull/7'
  const entry = () => listWatches().find(w => w.prUrl === URL7)!
  const seed = (extra: Partial<WatchEntry> = {}) => seedWatch(URL7, { prNumber: 7, ...extra })
  afterEach(() => { unwatchPr(URL7) })

  test('watch_pr keeps notify_green as boolean and adds optional wake_on array', () => {
    const def = UNIVERSAL_TOOLS.find(t => t.name === 'watch_pr')! as any
    expect(def.inputSchema.properties.notify_green.type).toBe('boolean')
    expect(def.inputSchema.properties.wake_on).toMatchObject({ type: 'array', items: { type: 'string', enum: ['feedback', 'green', 'close'] } })
    expect(def.inputSchema.required ?? []).not.toContain('notify_green')
    expect(def.inputSchema.required ?? []).not.toContain('wake_on')
  })

  test('watchPr refuses empty or unknown wake_on', async () => {
    await expect(watchPr(URL7, 'sess-1', 'thread-1', { wakeOn: [] })).rejects.toThrow('non-empty list')
    await expect(watchPr(URL7, 'sess-1', 'thread-1', { wakeOn: ['merge'] })).rejects.toThrow('invalid wake_on value')
  })

  test('notify_green on an already-watched PR upgrades the caller\'s own watch in place (owner + thread kept)', async () => {
    seed()
    const res = await watchPr(URL7, 'sess-1', 'thread-1', { notifyGreen: true })
    expect(res).toContain('will now post when CI goes green')
    expect(entry().notifyGreen).toBe(true)
    expect(entry().to).toBe('thread-1')
    expect(entry().threadId).toBe('thread-1')
  })

  test('same-session rewatch with wake_on replaces the list and says what will/will not wake; omitting wake_on keeps it', async () => {
    seed({ lastReviewCommentId: 1 })
    const r1 = await watchPr(URL7, 'sess-1', 'thread-1', { wakeOn: ['green'] })
    expect(r1).toContain('wakes you on: green. Not on: review feedback, merge or close.')
    expect(entry().wakeOn).toEqual(['green'])

    // Omitting wake_on keeps existing list.
    expect(await watchPr(URL7, 'sess-1', 'thread-1')).toBe(`already watching ${URL7} (→ thread thread-1)`)
    expect(entry().wakeOn).toEqual(['green'])

    // Replacing with all three updates the list and clears nothing while green stays on.
    entry().greenWokenSha = 'abc'
    const r2 = await watchPr(URL7, 'sess-1', 'thread-1', { wakeOn: ['feedback', 'green', 'close'] })
    expect(r2).toContain('wakes you on: review feedback, green, merge or close.')
    expect(entry().wakeOn).toEqual(['feedback', 'green', 'close'])
    expect(entry().greenWokenSha).toBe('abc')

    // Replacing back to default ['feedback', 'close'] drops stored wakeOn and clears greenWokenSha.
    const r3 = await watchPr(URL7, 'sess-1', 'thread-1', { wakeOn: ['feedback', 'close'] })
    expect(r3).toContain('wakes you on: review feedback, merge or close. Not on: green.')
    expect(entry().wakeOn).toBeUndefined()
    expect(entry().greenWokenSha).toBeUndefined()
  })

  test('plain duplicate watch keeps the existing message and never downgrades', async () => {
    seed({ notifyGreen: true })
    expect(await watchPr(URL7, 'sess-1', 'thread-1')).toBe(`already watching ${URL7} (→ thread thread-1)`)
    expect(entry().notifyGreen).toBe(true)
  })

  test('upgrade preserves a persisted greenAnnouncedSha (no re-announce)', async () => {
    seed({ notifyGreen: true, greenAnnouncedSha: 'abc' })
    await watchPr(URL7, 'sess-1', 'thread-1', { notifyGreen: true })
    expect(entry().greenAnnouncedSha).toBe('abc')
  })

  test('watches listing marks notify-green and non-default wake_on entries', () => {
    seed({ notifyGreen: true })
    expect(formatWatchEntry(entry())).toContain('🟢')
    expect(formatWatchEntry(entry())).not.toContain('[wake:')
    seed({ wakeOn: ['feedback', 'green', 'close'] })
    expect(formatWatchEntry(entry())).toContain('[wake: feedback,green,close]')
    seed({ notifyGreen: false })
    expect(formatWatchEntry(entry())).not.toContain('🟢')
  })
})

describe('notify-green: chat parse', () => {
  test.each([
    ['watch', { url: undefined, notifyGreen: false }],
    ['watch +green', { url: undefined, notifyGreen: true }],
    ['/watch +GREEN', { url: undefined, notifyGreen: true }],
    ['watch https://github.com/o/r/pull/1', { url: 'https://github.com/o/r/pull/1', notifyGreen: false }],
    ['watch https://github.com/o/r/pull/1 +green', { url: 'https://github.com/o/r/pull/1', notifyGreen: true }],
    ['watch <https://github.com/o/r/pull/1|o/r#1> +green', { url: 'https://github.com/o/r/pull/1', notifyGreen: true }],
  ] as const)('%p', (input, expected) => {
    expect(parseWatchCommand(input)).toEqual(expected as any)
  })

  test.each(['watches', 'watch +blue', 'watch green', 'unwatch https://github.com/o/r/pull/1', 'watch +green https://github.com/o/r/pull/1'])('%p does not match', input => {
    expect(parseWatchCommand(input)).toBeNull()
  })
})

describe('notify-green: delivery is a thread post, never a session turn', () => {
  let sends: Array<{ channelId: string; text: string; opts?: any }>
  let queued: number
  let sendFails = false
  // Captured lazily: config.ts creates the gateway behind a top-level await.
  let origSend: any
  const origQueue = transport.sendOrQueue
  const ok = (headSha: string): CheckResult => ({ headSha, status: 'success', failed: [], total: 4 })

  function mkEntry(extra: Partial<WatchEntry> = {}): WatchEntry {
    return { prUrl: 'https://github.com/o/r/pull/9', owner: 'o', repo: 'r', prNumber: 9, title: 'Add [thing]', to: 'thread-g', revive: true, threadId: 'thread-g', lastCheckedAt: '', lastReviewCommentId: 0, lastIssueCommentId: 0, lastReviewId: 0, lastHeadSha: '', lastCheckStatus: 'pending', createdAt: 1, notifyGreen: true, ...extra }
  }

  afterEach(() => {
    if (origSend) (gateway as any).send = origSend
    ;(transport as any).sendOrQueue = origQueue
  })
  function mock() {
    sends = []; queued = 0; sendFails = false
    origSend ??= gateway.send
    ;(gateway as any).send = async (channelId: string, text: string, opts?: any) => {
      if (sendFails) throw new Error('discord down')
      sends.push({ channelId, text, opts }); return { id: `m${sends.length}` }
    }
    ;(transport as any).sendOrQueue = () => { queued++ }
  }

  test('posts once per head in the watch thread; no transport delivery; no ciChanged', async () => {
    mock()
    const e = mkEntry()
    expect(await applyCheckResult(e, ok('abcdef1234'))).toBe(false)
    expect(sends).toHaveLength(1)
    expect(sends[0].channelId).toBe('thread-g')
    expect(sends[0].text).toBe('✅ CI green · [#9 Add thing](https://github.com/o/r/pull/9) · `abcdef1` · 4 checks passed')
    expect(e.greenAnnouncedSha).toBe('abcdef1234')
    expect(queued).toBe(0)
    await applyCheckResult(e, ok('abcdef1234'))
    expect(sends).toHaveLength(1)
    await applyCheckResult(e, { headSha: 'fff0000', status: 'pending', failed: [], total: 4 })
    await applyCheckResult(e, ok('fff0000'))
    expect(sends).toHaveLength(2)
    expect(queued).toBe(0)
  })

  test('null fetch holds state and posts nothing', async () => {
    mock()
    const e = mkEntry({ lastHeadSha: 'a', lastCheckStatus: 'pending' })
    expect(await applyCheckResult(e, null)).toBe(false)
    expect(sends).toHaveLength(0)
    expect(e.lastCheckStatus).toBe('pending')
  })

  test('a failed send leaves greenAnnouncedSha unset so the next poll retries', async () => {
    mock(); sendFails = true
    const e = mkEntry()
    await applyCheckResult(e, ok('abc'))
    expect(e.greenAnnouncedSha).toBeUndefined()
    sendFails = false
    await applyCheckResult(e, ok('abc'))
    expect(sends).toHaveLength(1)
    expect(e.greenAnnouncedSha).toBe('abc')
  })

  test('overlapping poll cycles post once', async () => {
    mock()
    const e = mkEntry()
    await Promise.all([applyCheckResult(e, ok('abc')), applyCheckResult(e, ok('abc'))])
    expect(sends).toHaveLength(1)
    expect(e.greenAnnouncedSha).toBe('abc')
  })

  test('brackets and backslashes in the title cannot break the link', async () => {
    mock()
    await applyCheckResult(mkEntry({ title: 'Fix [x] path\\' }), ok('abcdef1234'))
    expect(sends[0].text).toContain('[#9 Fix x path](https://github.com/o/r/pull/9)')
  })

  test('failure path unchanged: returns ciChanged, no green post', async () => {
    mock()
    const e = mkEntry()
    expect(await applyCheckResult(e, { headSha: 'abc', status: 'failure', failed: [{ name: 'ci', conclusion: 'failure', url: '' }], total: 1 })).toBe(true)
    expect(sends).toHaveLength(0)
  })

  test('not opted in: success posts nothing', async () => {
    mock()
    await applyCheckResult(mkEntry({ notifyGreen: undefined }), ok('abc'))
    expect(sends).toHaveLength(0)
  })
})

describe('wake_on "green": wakes the watching session via the merged/closed delivery path', () => {
  let delivered: Array<{ t: { to: string; revive?: true }; text: string; opts: any }>
  let posted: string[]
  let answer: DeliverOutcome
  let origSend: any
  const ok = (headSha: string, total = 4): CheckResult => ({ headSha, status: 'success', failed: [], total })
  const landed = (): DeliverOutcome => ({ ok: true, status: 'queued', sessionId: 's', sessionName: 's', threadId: 'thread-g', revived: false })

  function mkEntry(extra: Partial<WatchEntry> = {}): WatchEntry {
    return {
      prUrl: 'https://github.com/o/r/pull/9', owner: 'o', repo: 'r', prNumber: 9, title: 'Add feature',
      to: 'thread-g', revive: true, threadId: 'thread-g', lastCheckedAt: '', lastReviewCommentId: 0,
      lastIssueCommentId: 0, lastReviewId: 0, lastHeadSha: '', lastCheckStatus: 'pending', createdAt: 1,
      wakeOn: ['feedback', 'green', 'close'], ...extra,
    }
  }

  beforeEach(() => {
    delivered = []; posted = []; answer = landed()
    origSend ??= gateway.send
    ;(gateway as any).send = async (_ch: string, text: string) => { posted.push(text); return { id: 'm' } }
    _setPortsForTesting({ deliver: async (t, text, opts) => { delivered.push({ t, text, opts }); return answer }, onWatchRemoved: () => {} })
  })
  afterEach(() => {
    if (origSend) (gateway as any).send = origSend
    removeSpecialist('reviewer')
  })

  test('wakes once per green head with no revive and no lowPriority; re-poll and restart stay silent; new push wakes again', async () => {
    const e = mkEntry()
    expect(await applyCheckResult(e, ok('abcdef1234', 3))).toBe(false)
    expect(posted).toEqual([])
    expect(delivered).toHaveLength(1)
    expect(delivered[0].t).toEqual({ to: 'thread-g' })
    expect(delivered[0].t).not.toHaveProperty('revive')
    expect(delivered[0].opts).toEqual({
      initiator: 'pr-watch', source: 'pr-watch',
      idempotencyKey: 'prwatch:https://github.com/o/r/pull/9:green:abcdef1234:thread-g', queue: true,
    })
    expect(delivered[0].text).toBe('[PR Watch] CI is green on o/r#9 (Add feature) at `abcdef1` (3 checks passed, https://github.com/o/r/pull/9).')
    expect(e.greenWokenSha).toBe('abcdef1234')

    // Re-poll on the same head: silent.
    await applyCheckResult(e, ok('abcdef1234', 3))
    expect(delivered).toHaveLength(1)

    // Simulated daemon restart via persisted JSON: silent for same head, wakes on new head.
    const [reloaded] = parsePersistedWatches(JSON.stringify([e]))
    await applyCheckResult(reloaded, ok('abcdef1234', 3))
    expect(delivered).toHaveLength(1)

    await applyCheckResult(reloaded, ok('9999999abc', 5))
    expect(delivered).toHaveLength(2)
    expect(delivered[1].opts.idempotencyKey).toBe('prwatch:https://github.com/o/r/pull/9:green:9999999abc:thread-g')
    expect(reloaded.greenWokenSha).toBe('9999999abc')
  })

  test('notifyGreen and wake_on green work independently and can both be enabled on one watch', async () => {
    const e = mkEntry({ notifyGreen: true })
    await applyCheckResult(e, ok('abcdef1234', 2))
    expect(posted).toHaveLength(1)
    expect(delivered).toHaveLength(1)
    expect(e.greenAnnouncedSha).toBe('abcdef1234')
    expect(e.greenWokenSha).toBe('abcdef1234')
  })

  test('specialist target delivers to the specialist thread without starting a stopped specialist', async () => {
    setSpecialist('reviewer', { channel: 'c', threadId: 'thread-spec', kickoff: 'k', updatedAt: 1 } as any)
    const e = mkEntry({ to: 'reviewer', revive: undefined })
    await applyCheckResult(e, ok('abc1234'))
    expect(delivered[0].t).toEqual({ to: 'thread-spec' })
    expect(delivered[0].opts.idempotencyKey).toBe('prwatch:https://github.com/o/r/pull/9:green:abc1234:thread-spec')
  })

  test('transient delivery failure (exits 4-7) retries next poll with the same key; dead session (exit 3) does not loop', async () => {
    const e = mkEntry()
    for (const kind of ['orphaned', 'wait', 'deferred', 'stuck', 'failed', 'unknown', 'in-flight'] as const) {
      answer = { ok: false, failure: kind === 'unknown' ? { kind, reason: 'busy', cause: 'timeout' } : { kind, reason: 'busy' } }
      await applyCheckResult(e, ok('abc1234'))
      expect(e.greenWokenSha).toBeUndefined()
    }
    answer = landed()
    await applyCheckResult(e, ok('abc1234'))
    expect(e.greenWokenSha).toBe('abc1234')
    expect(new Set(delivered.map(d => d.opts.idempotencyKey)).size).toBe(1)

    // Non-retryable failures record the SHA so polls don't hammer the target.
    for (const kind of ['gone', 'uncertain-gone', 'permanent', 'no-specialist', 'malformed'] as const) {
      const dead = mkEntry()
      const sha = `def-${kind}`
      answer = { ok: false, failure: kind === 'uncertain-gone' ? { kind, reason: 'session not running', cause: 'rejected' } : { kind, reason: 'session not running' } }
      await applyCheckResult(dead, ok(sha))
      expect(dead.greenWokenSha).toBe(sha)
      await applyCheckResult(dead, ok(sha))
      expect(delivered.filter(d => d.opts.idempotencyKey.includes(sha))).toHaveLength(1)
    }
  })

  test('overlapping poll cycles wake only once, even when both notifyGreen and wake_on green are enabled', async () => {
    const e = mkEntry({ notifyGreen: true })
    await Promise.all([applyCheckResult(e, ok('abc1234')), applyCheckResult(e, ok('abc1234'))])
    expect(posted).toHaveLength(1)
    expect(delivered).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// selectNewReviews
// ---------------------------------------------------------------------------

describe('selectNewReviews', () => {
  // Regression: GitHub returns /reviews oldest-first. An old review at the head of the list
  // used to stop the scan, so a later approval with a body was never delivered.
  test('returns a new approval that follows older reviews, with its body', () => {
    const data = [
      { id: 1, user: { login: 'cursor[bot]' }, state: 'COMMENTED', body: 'x', submitted_at: '2026-11-06T15:31:23Z' },
      { id: 2, user: { login: 'cursor[bot]' }, state: 'COMMENTED', body: 'y', submitted_at: '2026-11-06T15:43:22Z' },
      { id: 3, user: { login: 'dcetlin' }, state: 'APPROVED', body: 'LGTM, nit aside', submitted_at: '2026-11-06T18:03:32Z' },
    ]
    const out = selectNewReviews(data, { lastReviewId: 2, lastCheckedAt: '2026-11-06T17:59:00Z' })
    expect(out.map(r => [r.id, r.user, r.state, r.body])).toEqual([[3, 'dcetlin', 'APPROVED', 'LGTM, nit aside']])
  })
})
