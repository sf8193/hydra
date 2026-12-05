// A session's own GitHub posts are not delivered back to it. Sessions and the operator post as the same gh account, so
// the account alone cannot tell them apart. The mod reports each posting call as it starts and as it ends
// (report_github_post); the watch that delivers to the session skips the new items the call linked to, or, for a call
// that can post without a link (gh pr review), what that account wrote on a PR it named in the call's last minute.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import {
  prWatchDeps, unwatchPr, listWatches, reportGithubPost, retargetWatches, unwatchThread,
  _pollForTesting, _setPortsForTesting, _setWatchForTesting, type WatchEntry,
} from '../pr-watch.js'
import { _resetOwnPostsForTesting } from '../own-posts.js'
import { _resetGhLoginForTesting } from '../gh-api.js'
import { executeTool } from '../../../app/bridge-dispatch.js'
import type { DeliverOutcome } from '../../../app/targets.js'
import { registry, type SessionInfo } from '../../../sessions/registry.js'
import { engines } from '../../../sessions/engine-instances.js'
import '../../../daemon/__tests__/arm-gate.js'

process.stderr.write = (() => true) as any

const URL = 'https://github.com/o/r/pull/11'
const OTHER = 'https://github.com/o/r/pull/12'
const ME = 'operator-account'
const real = { api: prWatchDeps.api, persist: registry.persist }
const T0 = Date.parse('2026-12-05T01:00:00Z')
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString()
let delivered: string[] = []
let reviewComments: any[] = []
let issueComments: any[] = []
let reviews: any[] = []
let loginCalls = 0
let login: string | null = ME

const landed = (): DeliverOutcome => ({ ok: true, status: 'queued', sessionId: 's', sessionName: 'n', threadId: 'thread-a', revived: false })
const watchOf = (url: string) => listWatches().find(w => w.prUrl === url)!

function seed(url: string, to: string): void {
  _setWatchForTesting({
    prUrl: url, owner: 'o', repo: 'r', prNumber: Number(url.split('/').pop()), to, revive: true, threadId: to,
    lastCheckedAt: at(-600), lastReviewCommentId: 0, lastIssueCommentId: 0, lastReviewId: 0,
    lastHeadSha: 'h1', lastCheckStatus: 'success', createdAt: 1,
  } satisfies WatchEntry)
}

function session(id: string, threadId: string): void {
  registry.set(id, {
    sessionId: id, threadId, tmuxName: id, topic: 't', createdAt: Date.now(), lastActive: Date.now(), listening: false,
    engine: 'claude', adapter: engines.claude, sessionType: 'thread_owner',
  } as unknown as SessionInfo)
}

const comment = (id: number, user: string, sec: number, body: string, pr = URL) => ({ id, user: { login: user }, body, created_at: at(sec), html_url: `${pr}#issuecomment-${id}` })

beforeEach(() => {
  delivered = []; reviewComments = []; issueComments = []; reviews = []; loginCalls = 0; login = ME
  _resetOwnPostsForTesting(); _resetGhLoginForTesting()
  session('s-a', 'thread-a')
  session('s-b', 'thread-b')
  seed(URL, 'thread-a')
  prWatchDeps.api = async (endpoint: string) => {
    if (endpoint === 'user') { loginCalls++; return login ? { login } : null }
    if (/pulls\/1[12]$/.test(endpoint)) return { state: 'open', head: { sha: 'h1' }, mergeable: true }
    if (/pulls\/1[12]\/comments/.test(endpoint)) return reviewComments
    if (endpoint.includes('/reviews')) return reviews
    if (/issues\/1[12]\/comments/.test(endpoint)) return issueComments
    if (endpoint.includes('check-runs')) return { check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success', html_url: '' }] }
    if (endpoint.endsWith('/status')) return { statuses: [] }
    return null
  }
  _setPortsForTesting({ deliver: async (_t, text) => { delivered.push(text); return landed() }, onWatchRemoved: () => {} })
  ;(registry as any).persist = () => {}
})

afterEach(() => {
  setSystemTime()
  unwatchPr(URL); unwatchPr(OTHER)
  for (const id of ['s-a', 's-b']) registry.delete(id)
  Object.assign(prWatchDeps, { api: real.api })
  ;(registry as any).persist = real.persist
})

type Call = { named?: string[]; numbers?: number[]; printed?: string[]; unlinked?: boolean }

/** Session `id`'s call ran from `from` to `until` (seconds after T0; none: still running): its reports, as the mod sends them. */
async function report(id: string, from: number, until: number | undefined, call: Call = {}): Promise<void> {
  const base = { since: at(from), urls: call.named ?? [], pr_numbers: call.numbers ?? [], unlinked: call.unlinked === true }
  setSystemTime(new Date(T0 + from * 1000))
  expect((await executeTool('report_github_post', base, id)).isError).toBeUndefined()
  if (until !== undefined) {
    setSystemTime(new Date(T0 + until * 1000))
    expect((await executeTool('report_github_post', { ...base, done: true, urls: [...base.urls, ...call.printed ?? []] }, id)).isError).toBeUndefined()
  }
  setSystemTime(new Date(T0 + 900_000))
}

describe('the session\'s own post', () => {
  test('is not delivered back to it, while the operator\'s hand-written comment on the same PR, by the same account, is', async () => {
    await report('s-a', 10, 12, { printed: [`${URL}#issuecomment-1`] })
    issueComments = [comment(1, ME, 11, 'agent: flagged the race'), comment(2, ME, 11, 'operator: please also check the retry')]
    await _pollForTesting(watchOf(URL))
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).not.toContain('agent: flagged the race')
    expect(delivered[0]).toContain('operator: please also check the retry')
    expect(delivered[0]).toContain('1 new item(s)')
  })

  test('a long call that printed its link hides only that item: the operator\'s comments meanwhile arrive', async () => {
    // `gh pr comment 11 … && gh pr checks 11 --watch`: eight minutes.
    await report('s-a', 10, 490, { named: [URL], printed: [`${URL}#issuecomment-1`] })
    issueComments = [comment(1, ME, 11, 'agent post'), comment(2, ME, 200, 'operator mid-call'), comment(3, ME, 480, 'operator near the end')]
    await _pollForTesting(watchOf(URL))
    expect(delivered[0]).not.toContain('agent post')
    expect(delivered[0]).toContain('operator mid-call')
    expect(delivered[0]).toContain('operator near the end')
  })

  test('a review and its inline comments are the session\'s, by the review\'s link alone', async () => {
    await report('s-a', 10, 13, { named: [URL], printed: [`${URL}#pullrequestreview-7`] })
    reviews = [{ id: 7, user: { login: ME }, state: 'COMMENTED', body: 'agent review', submitted_at: at(12) }]
    reviewComments = [{ id: 8, user: { login: ME }, body: 'agent inline', path: 'a.ts', line: 3, pull_request_review_id: 7, created_at: at(12), html_url: `${URL}#discussion_r8` }]
    await _pollForTesting(watchOf(URL))
    expect(delivered).toEqual([])
    expect(watchOf(URL)).toMatchObject({ lastReviewId: 7, lastReviewCommentId: 8 })   // read past, so an edit to them later is not new
  })

  test('a call that printed no link (gh pr review): what the account wrote on that PR in the call\'s last minute, padded 5 s', async () => {
    await report('s-a', 10, 100, { numbers: [11], printed: [URL], unlinked: true })
    issueComments = [comment(1, ME, 34, 'early in the call'), comment(2, ME, 35, 'last minute, padded'), comment(3, ME, 105, 'end, padded'), comment(4, ME, 106, 'after')]
    await _pollForTesting(watchOf(URL))
    expect(delivered[0]).toContain('early in the call')
    expect(delivered[0]).not.toContain('last minute, padded')
    expect(delivered[0]).not.toContain('end, padded')
    expect(delivered[0]).toContain('after')
  })

  test('another account\'s comment in the same seconds is still delivered', async () => {
    await report('s-a', 10, 12, { named: [URL], unlinked: true })
    issueComments = [comment(1, 'copilot', 11, 'bot: style nit')]
    await _pollForTesting(watchOf(URL))
    expect(delivered[0]).toContain('bot: style nit')
  })
})

describe('what a call can hide, and what it cannot', () => {
  // Blocker: a write that is not a post (resolving a thread, a merge, a label) printed no link and is not judged by time.
  test('a call that printed no link and is not unlinked hides nothing, not even in its own seconds', async () => {
    await report('s-a', 10, 12, { named: [URL] })
    issueComments = [comment(1, ME, 11, 'operator, same seconds')]
    await _pollForTesting(watchOf(URL))
    expect(delivered[0]).toContain('operator, same seconds')
  })

  test('an unlinked call that named no PR is judged on none: a reviewer\'s comment on any watched PR arrives', async () => {
    seed(OTHER, 'thread-a')
    await report('s-a', 10, 12, { unlinked: true })
    issueComments = [comment(1, ME, 11, 'reviewer session, other PR', OTHER)]
    await _pollForTesting(watchOf(OTHER))
    expect(delivered[0]).toContain('reviewer session, other PR')
  })

  // Blocker: a link the output printed to an item made before the call (a thread it listed) is not the call's post.
  test('a link to an item made before the call started does not hide it', async () => {
    await report('s-a', 3600, 3602, { named: [URL], printed: [`${URL}#issuecomment-1`, `${URL}#issuecomment-2`] })
    issueComments = [comment(1, ME, 10, 'operator, an hour ago'), comment(2, ME, 3601, 'agent post')]
    await _pollForTesting(watchOf(URL))
    expect(delivered[0]).toContain('operator, an hour ago')
    expect(delivered[0]).not.toContain('agent post')
  })

  test('a running call that named its PR by number holds that PR only', async () => {
    seed(OTHER, 'thread-a')
    await report('s-a', 10, undefined, { numbers: [11] })
    issueComments = [comment(1, ME, 11, 'operator on 12', OTHER)]
    setSystemTime(new Date(T0 + 20_000))
    await _pollForTesting(watchOf(OTHER))
    expect(delivered[0]).toContain('operator on 12')
  })
})

describe('a poll while the post is still running', () => {
  test('delivers no feedback and reads it again next poll, when the end says what was the session\'s', async () => {
    await report('s-a', 10, undefined, { numbers: [11] })
    issueComments = [comment(1, ME, 11, 'agent post'), comment(2, ME, 12, 'operator, same moment')]
    setSystemTime(new Date(T0 + 20_000))
    await _pollForTesting(watchOf(URL))
    expect(delivered).toEqual([])
    expect(watchOf(URL)).toMatchObject({ lastCheckedAt: at(-600), lastIssueCommentId: 0 })
    setSystemTime(new Date(T0 + 30_000))
    await executeTool('report_github_post', { since: at(10), done: true, pr_numbers: [11], urls: [`${URL}#issuecomment-1`] }, 's-a')
    await _pollForTesting(watchOf(URL))
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).not.toContain('agent post')
    expect(delivered[0]).toContain('operator, same moment')
  })

  test('a start whose end never came stops holding feedback back after 15 minutes', async () => {
    await report('s-a', 10, undefined, { named: [URL] })
    issueComments = [comment(1, ME, 11, 'lost call')]
    setSystemTime(new Date(T0 + 16 * 60_000))
    await _pollForTesting(watchOf(URL))
    expect(delivered[0]).toContain('lost call')
  })
})

describe('whose post it is', () => {
  test('another session\'s post on the same PR is delivered to this one: a reviewer\'s comments reach the builder', async () => {
    await report('s-b', 10, 12, { named: [URL], printed: [`${URL}#issuecomment-1`] })
    issueComments = [comment(1, ME, 11, 'reviewer: this leaks')]
    await _pollForTesting(watchOf(URL))
    expect(delivered[0]).toContain('reviewer: this leaks')
  })

  test('a post on another PR does not hide a comment on this one', async () => {
    await report('s-a', 10, 12, { named: [OTHER], unlinked: true })
    issueComments = [comment(1, ME, 11, 'operator, same seconds, other PR')]
    await _pollForTesting(watchOf(URL))
    expect(delivered[0]).toContain('operator, same seconds, other PR')
    expect(loginCalls).toBe(0)
  })

  test('an unlinked post on another PR that also printed a link is judged here by that link alone', async () => {
    await report('s-a', 10, 12, { named: [OTHER], printed: [`${URL}#issuecomment-1`], unlinked: true })
    issueComments = [comment(1, ME, 11, 'agent post'), comment(2, ME, 11, 'operator, same seconds')]
    await _pollForTesting(watchOf(URL))
    expect(delivered[0]).not.toContain('agent post')
    expect(delivered[0]).toContain('operator, same seconds')
  })

  test('a link the call printed counts on whichever PR it is, named or not', async () => {
    seed(OTHER, 'thread-a')
    await report('s-a', 10, 12, { printed: [`${OTHER}#issuecomment-1`] })
    issueComments = [comment(1, ME, 11, 'unnamed post', OTHER)]
    await _pollForTesting(watchOf(OTHER))
    expect(delivered).toEqual([])
  })

  test('the watches it hands on, in recovery, keep skipping its own posts', async () => {
    await report('s-a', 10, 12, { named: [URL], printed: [`${URL}#issuecomment-1`] })
    retargetWatches({ sessionId: 's-a', threadId: 'thread-a' }, { sessionId: 's-b', threadId: 'thread-b' })
    expect(watchOf(URL).to).toBe('thread-b')
    issueComments = [comment(1, ME, 11, 'a posted this')]
    await _pollForTesting(watchOf(URL))
    expect(delivered).toEqual([])
  })

  test('a thread whose watches ended forgets its posts: a new watch there delivers everything', async () => {
    await report('s-a', 10, 12, { named: [URL], printed: [`${URL}#issuecomment-1`] })
    unwatchThread('thread-a')
    seed(URL, 'thread-a')
    issueComments = [comment(1, ME, 11, 'old own post')]
    await _pollForTesting(watchOf(URL))
    expect(delivered[0]).toContain('old own post')
  })
})

describe('when it cannot tell', () => {
  test('with no own posts, the account is never looked up and everything is delivered', async () => {
    issueComments = [comment(1, ME, 11, 'x')]
    await _pollForTesting(watchOf(URL))
    expect(loginCalls).toBe(0)
    expect(delivered).toHaveLength(1)
  })

  test('an unknown gh account delivers everything, as before, and is asked again next poll', async () => {
    login = null
    await report('s-a', 10, 12, { named: [URL], printed: [`${URL}#issuecomment-1`, `${URL}#issuecomment-2`] })
    issueComments = [comment(1, ME, 11, 'own, but unknowable')]
    await _pollForTesting(watchOf(URL))
    expect(delivered[0]).toContain('own, but unknowable')
    login = ME
    issueComments = [comment(2, ME, 12, 'own, now known')]
    await _pollForTesting(watchOf(URL))
    expect(delivered).toHaveLength(1)
    expect(loginCalls).toBe(2)
  })

  test('the tool refuses a bad time, a link that is not a PR, and a session it does not know', async () => {
    expect((await executeTool('report_github_post', { since: 'soon' }, 's-a')).isError).toBe(true)
    expect((await executeTool('report_github_post', { since: at(0), urls: ['https://example.com/x'] }, 's-a')).isError).toBe(true)
    expect((await executeTool('report_github_post', { since: at(0), pr_numbers: ['x'] }, 's-a')).isError).toBe(true)
    expect(() => reportGithubPost('nobody', at(0), { done: true })).toThrow('needs a session of its own')
  })
})
