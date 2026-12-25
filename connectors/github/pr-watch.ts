import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import { STATE_DIR, gateway } from '../../infra/config.js'
import { registry, type SessionInfo } from '../../sessions/registry.js'
import { atomicWriteFileSync, formatDuration, safeSend } from '../../infra/util.js'
import { getSpecialist, specialistForThread } from '../../sessions/specialists.js'
import { DELIVER_MAX_MESSAGE_BYTES } from '../../shared/constants.js'
import type { DeliverOpts, DeliverOutcome } from '../../app/targets.js'
import { timed } from '../../shared/loop-watch.js'
import { ghApiFetch, ghLogin, loadGhToken, type PrRef } from './gh-api.js'
import { carryOwnPosts, forgetOwnPosts, ownPostsOn, recordOwnPost, type PostReport } from './own-posts.js'
import { spelledBare, spelledTo } from '../../shared/target-kind.js'
import { parsePrUrl } from '../../shared/pr-url.js'
import { nowDate, nowMs } from '../../shared/clock.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type PRComment = {
  id: number
  user: string
  body: string
  path?: string
  line?: number
  createdAt: string
  url: string
  anchors: string[] // the anchors of the links GitHub gives it: its own, and its review's for an inline comment
}

type PRReview = {
  id: number
  user: string
  state: string // APPROVED, CHANGES_REQUESTED, COMMENTED
  body: string
  createdAt: string
  anchors: string[]
}

export type WatchEntry = {
  prUrl: string
  owner: string
  repo: string
  prNumber: number
  title?: string
  // Where updates go: `main`, a specialist, or a thread id with `revive`, resolved at each delivery (targets.ts), so
  // a dead owner heals instead of stranding the watch. Derived once from the watcher; the target outlives its sessions.
  to: string
  revive?: true
  threadId: string  // where the pin and the green notice are posted
  lastCheckedAt: string
  reviewCommentsSince?: string
  issueCommentsSince?: string
  lastReviewCommentId: number
  lastIssueCommentId: number
  lastReviewId: number
  lastHeadSha: string
  lastCheckStatus: 'pending' | 'success' | 'failure' | 'unknown'
  createdAt: number
  pinMessageId?: string
  // Opt-in: post a visible "CI green" message in the thread (not a session turn)
  // once per head commit. greenAnnouncedSha is the head that was announced, so a
  // restart never re-announces and a new push that goes green announces again.
  notifyGreen?: boolean
  greenAnnouncedSha?: string
  // Last seen merge-conflict state (GitHub mergeable === false). Alert only on the flip to true.
  lastConflict?: boolean
  // Started by a link in a reply (autoWatch), not asked for: the first session to name a PR is not always the one
  // working on it, so an explicit watch from another target takes this watch over (rewatch).
  auto?: true
}

// GitHub computes `mergeable` lazily: null right after a push, so keep the last value then.
export function conflictChange(last: boolean | undefined, mergeable: boolean | null | undefined) {
  const conflict = typeof mergeable === 'boolean' ? !mergeable : !!last
  return { conflict, newConflict: conflict && !last }
}

export type CheckStatusType = WatchEntry['lastCheckStatus']

/** What pr-watch needs from the daemon above it, handed in once by startPrWatcher (this file imports `deliverToTarget` and the dashboard from neither). */
export type PrWatchPorts = {
  /** Deliver a watch's text to its target (app/targets.ts `deliverToTarget`). */
  deliver(t: { to: string; revive?: true }, text: string, opts: DeliverOpts): Promise<DeliverOutcome>
  /** A watch ended by itself (its PR merged or closed), after it was dropped and saved: the daemon drops the PR from its own views. Must not throw: nothing retries it. */
  onWatchRemoved(entry: WatchEntry): void
}

// Set by startPrWatcher before the first poll (the poll timer is started there), or by a test through _setPortsForTesting.
let ports!: PrWatchPorts

type GhUser = { login?: string }

type GhPullRequest = {
  title?: string
  merged?: boolean
  state?: string
  mergeable?: boolean | null
  head?: { sha?: string }
}

type GhReviewComment = {
  id: number
  user?: GhUser | null
  body?: string | null
  path?: string
  original_line?: number
  line?: number
  pull_request_review_id?: number | null
  created_at: string
  updated_at: string
  html_url: string
}

type GhReview = {
  id: number
  user?: GhUser | null
  state: string
  body?: string | null
  submitted_at: string
}

type GhIssueComment = {
  id: number
  user?: GhUser | null
  body?: string | null
  created_at: string
  updated_at: string
  html_url: string
}

type GhCheckRun = {
  name: string
  status: string
  conclusion: string | null
  html_url: string
}

type GhCheckRunsResponse = { check_runs?: GhCheckRun[] }

type GhCommitStatus = {
  context: string
  state: string
  target_url?: string | null
}

type GhCombinedStatusResponse = { statuses?: GhCommitStatus[] }

/** Test seam: GitHub. */
export const prWatchDeps = {
  api: (endpoint: string): Promise<unknown> => ghApiFetch(endpoint),
}

/** The target a session's watches deliver to: `main`, its thread's specialist, or its thread, revived when dead. */
export function targetOf(sessionId: string, threadId: string): { to: string; revive?: true } {
  if (sessionId === 'main') return { to: 'main' }
  const specialist = specialistForThread(threadId)
  return specialist ? { to: specialist } : { to: threadId, revive: true }
}

type Watcher = Pick<SessionInfo, 'sessionId' | 'threadId'>

/** A session's watches: those whose target is its thread (or its thread's specialist), or `main`'s. */
function watchedBy(e: WatchEntry, who: Watcher | undefined): boolean {
  if (!who) return false
  if (who.sessionId === 'main') return e.to === 'main'
  return e.to === who.threadId || e.to === specialistForThread(who.threadId)
}

const watcher = (sessionId: string): Watcher | undefined => sessionId === 'main' ? { sessionId, threadId: '' } : registry.get(sessionId)

/** report_github_post: a call of this session that posts on GitHub started at `since`, or (`done`) ended. */
export function reportGithubPost(sessionId: string, since: string, args: { done?: boolean; urls?: string[]; pr_numbers?: unknown; unlinked?: boolean }): string {
  const who = watcher(sessionId)
  if (!who) throw new Error('report_github_post needs a session of its own')
  const at = Date.parse(since)
  if (Number.isNaN(at)) throw new Error(`report_github_post: since is not a time: ${since}`)
  const numbers = args.pr_numbers ?? []
  if (!Array.isArray(numbers) || !numbers.every(n => Number.isInteger(n) && n > 0)) throw new Error('report_github_post: pr_numbers must be PR numbers')
  const report: PostReport = { done: args.done === true, prs: [], numbers, anchors: [], unlinked: args.unlinked === true }
  for (const url of args.urls ?? []) {
    const pr = parsePrUrl(url.replace('/issues/', '/pull/'))
    if (!pr) throw new Error(`report_github_post: not a link to a GitHub PR: ${url}`)
    // A link to an item names that item, not its PR: the call may only have printed it.
    const anchor = url.match(/#((?:issuecomment-|discussion_r|pullrequestreview-)\d+)$/)?.[1]
    if (anchor) report.anchors.push(anchor)
    else report.prs.push(pr)
  }
  recordOwnPost(targetOf(who.sessionId, who.threadId).to, at, report)
  return report.done ? 'recorded your post' : 'recorded your post as started'
}

export function shouldNotifyCiChange(
  lastStatus: CheckStatusType, lastSha: string,
  newStatus: CheckStatusType, newSha: string,
): boolean {
  // Failures only — a success/pending flip is not worth a codex turn (each
  // delivery is a full context-window turn for codex; success is silent).
  if (newStatus !== 'failure') return false
  return newStatus !== lastStatus || newSha !== lastSha
}

// Edge trigger for the opt-in green post. Level-checked against the announced
// head rather than edge-checked against lastCheckStatus, so opting in while the
// PR is already green announces once on the next poll. null = the CI fetch
// failed (or was partial): hold, never announce from missing data.
export function shouldNotifyGreen(
  entry: Pick<WatchEntry, 'notifyGreen' | 'greenAnnouncedSha'>,
  check: { status: CheckStatusType; headSha: string } | null,
): boolean {
  if (!entry.notifyGreen || !check) return false
  if (check.status !== 'success' || !check.headSha) return false
  return entry.greenAnnouncedSha !== check.headSha
}

export function formatGreenNotice(entry: WatchEntry, check: { headSha: string; total: number }): string {
  const title = entry.title ? ` ${entry.title.replace(/[[\]\\]/g, '')}` : ''
  return `✅ CI green · [#${entry.prNumber}${title}](${entry.prUrl}) · \`${check.headSha.slice(0, 7)}\` · ${check.total} check${check.total !== 1 ? 's' : ''} passed`
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const watches = new Map<string, WatchEntry>()
const toldUnreadable = new WeakSet<WatchEntry>()
const PERSIST_FILE = join(STATE_DIR, 'pr-watches.json')
const POLL_INTERVAL_MS = 3 * 60 * 1000
let pollTimer: ReturnType<typeof setInterval> | undefined

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

function persist(): void {
  try {
    atomicWriteFileSync(PERSIST_FILE, JSON.stringify([...watches.values()], null, 2) + '\n')
  } catch (err) {
    process.stderr.write(`daemon: pr-watch: persist failed: ${err}\n`)
  }
}

// Best-effort: a pin is a convenience, never worth failing a watch over.
async function pinWatch(entry: WatchEntry): Promise<void> {
  if (!gateway?.pin) return
  try {
    // The thread is read once. A watch that moves while its pin is posted (moveWatch) is pinned again in its new
    // thread, and one that ended meanwhile (unwatched, merged) has nothing left to pin: either way this pin comes off.
    const thread = entry.threadId
    const [id] = await safeSend(thread, `[#${entry.prNumber}](${entry.prUrl})${entry.title ? ` ${entry.title}` : ''}`)
    if (!id) {
      process.stderr.write(`daemon: pr-watch: pin failed for ${entry.prUrl}: post did not land\n`)
      return
    }
    await gateway.pin(thread, id)
    if (entry.threadId !== thread || watches.get(entry.prUrl) !== entry) {
      gateway.unpin?.(thread, id).catch(err => process.stderr.write(`daemon: pr-watch: unpin failed for ${entry.prUrl}: ${err}\n`))
      return
    }
    entry.pinMessageId = id
    persist()
  } catch (err) {
    process.stderr.write(`daemon: pr-watch: pin failed for ${entry.prUrl}: ${err}\n`)
  }
}

function unpinWatch(entry: WatchEntry): void {
  if (!entry.pinMessageId || !gateway?.unpin) return
  gateway.unpin(entry.threadId, entry.pinMessageId).catch(err =>
    process.stderr.write(`daemon: pr-watch: unpin failed for ${entry.prUrl}: ${err}\n`))
}

// Backfill fields older persisted data lacks. notifyGreen/greenAnnouncedSha are
// optional: absent reads as opted out / nothing announced.
// A watch persisted before targets names its owner session instead: its target is that session's. One whose
// owner record is gone was ended with it (the old rule), so it is dropped rather than revived.
export function parsePersistedWatches(raw: string): WatchEntry[] {
  const data = JSON.parse(raw) as Array<WatchEntry & { sessionId?: string }>
  const kept: WatchEntry[] = []
  for (const entry of data) {
    if (!entry.lastHeadSha) entry.lastHeadSha = ''
    if (!entry.lastCheckStatus) entry.lastCheckStatus = 'unknown'
    if (!entry.to) {
      const owner = entry.sessionId === 'main' ? { sessionId: 'main', threadId: '' } : entry.sessionId ? registry.get(entry.sessionId) : undefined
      if (!owner) continue
      Object.assign(entry, targetOf(owner.sessionId, owner.threadId))
    }
    delete entry.sessionId
    kept.push(entry)
  }
  return kept
}

function loadPersisted(): void {
  try {
    const raw = readFileSync(PERSIST_FILE, 'utf8')
    for (const entry of parsePersistedWatches(raw)) watches.set(entry.prUrl, entry)
    if (watches.size > 0) {
      process.stderr.write(`daemon: pr-watch: restored ${watches.size} watch(es)\n`)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      process.stderr.write(`daemon: pr-watch: load failed: ${err}\n`)
    }
  }
}

// ---------------------------------------------------------------------------
// Parse PR URL → owner/repo/number
// ---------------------------------------------------------------------------

export async function fetchPrTitle(url: string): Promise<string | null> {
  const parsed = parsePrUrl(url)
  if (!parsed) return null
  const data = await fetchPr(parsed)
  return data?.title ?? null
}

const ghApi = <T = unknown>(endpoint: string): Promise<T | null> => prWatchDeps.api(endpoint) as Promise<T | null>

const prPath = (r: PrRef) => `repos/${r.owner}/${r.repo}/pulls/${r.prNumber}`
const fetchPr = (r: PrRef) => ghApi<GhPullRequest>(prPath(r))

export function maxId(items: ReadonlyArray<{ id?: number; [key: string]: unknown }> | null): number {
  if (!items || !Array.isArray(items) || items.length === 0) return 0
  return Math.max(...items.map(i => i.id ?? 0))
}

// ---------------------------------------------------------------------------
// Fetch helpers
// ---------------------------------------------------------------------------

type CommentPage = { items: PRComment[]; newest: string }

const newestUpdate = (data: ReadonlyArray<{ updated_at: string }>): string | undefined =>
  data.reduce<string | undefined>((max, c) => max === undefined || c.updated_at > max ? c.updated_at : max, undefined)

async function fetchNewReviewComments(entry: WatchEntry): Promise<CommentPage | null> {
  const since = entry.reviewCommentsSince ?? entry.lastCheckedAt
  const data = await ghApi<GhReviewComment[]>(`${prPath(entry)}/comments?since=${since}&per_page=100`)
  if (!data || !Array.isArray(data)) return null

  if (data.length >= 100) {
    process.stderr.write(`daemon: pr-watch: ${entry.prUrl} hit 100 review comments in one poll — some may be missed\n`)
  }

  const items = data
    .filter(c => c.id > entry.lastReviewCommentId)
    .map(c => ({
      id: c.id,
      user: c.user?.login ?? 'unknown',
      body: c.body ?? '',
      path: c.path,
      line: c.original_line ?? c.line,
      createdAt: c.created_at,
      url: c.html_url,
      anchors: [`discussion_r${c.id}`, ...c.pull_request_review_id ? [`pullrequestreview-${c.pull_request_review_id}`] : []],
    }))
  return { items, newest: newestUpdate(data) ?? since }
}

// GitHub's /reviews endpoint ignores sort/direction and returns oldest-first, so take the
// whole page (max 100) and filter; never stop at the first old review.
export function selectNewReviews(data: ReadonlyArray<GhReview>, entry: Pick<WatchEntry, 'lastReviewId' | 'lastCheckedAt'>): PRReview[] {
  return data
    .filter(r => r.id > entry.lastReviewId && new Date(r.submitted_at) > new Date(entry.lastCheckedAt))
    .map(r => ({
      id: r.id,
      user: r.user?.login ?? 'unknown',
      state: r.state,
      body: r.body ?? '',
      createdAt: r.submitted_at,
      anchors: [`pullrequestreview-${r.id}`],
    }))
}

async function fetchNewReviews(entry: WatchEntry): Promise<PRReview[] | null> {
  const data = await ghApi<GhReview[]>(`${prPath(entry)}/reviews?per_page=100`)
  if (!data || !Array.isArray(data)) return null
  return selectNewReviews(data, entry)
}

async function fetchNewIssueComments(entry: WatchEntry): Promise<CommentPage | null> {
  const since = entry.issueCommentsSince ?? entry.lastCheckedAt
  const data = await ghApi<GhIssueComment[]>(`repos/${entry.owner}/${entry.repo}/issues/${entry.prNumber}/comments?since=${since}&per_page=100`)
  if (!data || !Array.isArray(data)) return null

  if (data.length >= 100) {
    process.stderr.write(`daemon: pr-watch: ${entry.prUrl} hit 100 issue comments in one poll — some may be missed\n`)
  }

  const items = data
    .filter(c => c.id > entry.lastIssueCommentId)
    .map(c => ({
      id: c.id,
      user: c.user?.login ?? 'unknown',
      body: c.body ?? '',
      createdAt: c.created_at,
      url: c.html_url,
      anchors: [`issuecomment-${c.id}`],
    }))
  return { items, newest: newestUpdate(data) ?? since }
}

// ---------------------------------------------------------------------------
// CI status
// ---------------------------------------------------------------------------

export type CheckResult = {
  headSha: string
  status: 'pending' | 'success' | 'failure' | 'unknown'
  failed: Array<{ name: string; conclusion: string; url: string }>
  total: number // check runs + commit statuses on headSha
}

async function fetchCheckStatus(entry: WatchEntry, prData?: GhPullRequest | null): Promise<CheckResult | null> {
  const pr = prData ?? await fetchPr(entry)
  if (!pr?.head?.sha) return null

  const headSha = pr.head.sha

  const [checks, combinedStatus] = await Promise.all([
    ghApi<GhCheckRunsResponse>(`repos/${entry.owner}/${entry.repo}/commits/${headSha}/check-runs?per_page=100`),
    ghApi<GhCombinedStatusResponse>(`repos/${entry.owner}/${entry.repo}/commits/${headSha}/status`),
  ])

  // null = API failure. If either endpoint failed, return null so pollPr
  // holds lastCheckStatus — computing status from partial data causes
  // false greens (same pattern as the comment-fetch null-vs-empty guard).
  if (checks === null || combinedStatus === null) {
    process.stderr.write(`daemon: pr-watch: partial CI fetch failure (check-runs: ${checks !== null}, statuses: ${combinedStatus !== null}) — holding state\n`)
    return null
  }

  const failed: Array<{ name: string; conclusion: string; url: string }> = []
  let hasPending = false
  let hasAnyCheck = false
  let total = 0

  if (checks?.check_runs) {
    const runs = checks.check_runs
    hasAnyCheck = hasAnyCheck || runs.length > 0
    total += runs.length
    hasPending = hasPending || runs.some(r => r.status !== 'completed')
    for (const r of runs) {
      if (r.conclusion === 'failure' || r.conclusion === 'cancelled' || r.conclusion === 'timed_out' || r.conclusion === 'startup_failure' || r.conclusion === 'action_required') {
        failed.push({ name: r.name, conclusion: r.conclusion, url: r.html_url })
      }
    }
  }

  if (combinedStatus?.statuses) {
    const statuses = combinedStatus.statuses
    if (statuses.length >= 100) {
      process.stderr.write(`daemon: pr-watch: ${entry.prUrl} hit 100 commit statuses — some may be missed\n`)
    }
    hasAnyCheck = hasAnyCheck || statuses.length > 0
    total += statuses.length
    hasPending = hasPending || statuses.some(s => s.state === 'pending')
    for (const s of statuses) {
      if (s.state === 'failure' || s.state === 'error') {
        failed.push({ name: s.context, conclusion: s.state, url: s.target_url ?? '' })
      }
    }
  }

  if (!hasAnyCheck) return { headSha, status: 'unknown', failed: [], total }
  if (hasPending && failed.length === 0) return { headSha, status: 'pending', failed: [], total }
  if (failed.length > 0) return { headSha, status: 'failure', failed, total }
  return { headSha, status: 'success', failed: [], total }
}

// Fold one poll's CI result into the entry. Returns whether the failure path
// should notify the session (unchanged behavior). The opt-in green notice is a
// visible thread post, never a session delivery: no model turn, no Codex cost.
// greenAnnouncedSha is claimed before the send and released if it fails, so a
// failed send retries on the next poll.
export async function applyCheckResult(entry: WatchEntry, check: CheckResult | null): Promise<boolean> {
  if (!check) return false
  const ciChanged = shouldNotifyCiChange(entry.lastCheckStatus, entry.lastHeadSha, check.status, check.headSha)
  const announceGreen = shouldNotifyGreen(entry, check)
  entry.lastHeadSha = check.headSha
  entry.lastCheckStatus = check.status
  if (announceGreen) {
    // Claim the SHA before the await: poll cycles can overlap, and the second must not post too.
    entry.greenAnnouncedSha = check.headSha
    const sent = await safeSend(entry.threadId, formatGreenNotice(entry, check), { unfurl: false })
    if (sent.length === 0 && entry.greenAnnouncedSha === check.headSha) entry.greenAnnouncedSha = undefined
  }
  return ciChanged
}

// ---------------------------------------------------------------------------
// Poll a single PR
// ---------------------------------------------------------------------------

async function pollPr(entry: WatchEntry): Promise<void> {
  const pollTime = nowDate().toISOString()

  // Nothing counts as seen until the update lands: an update that does not land is owed, and the next poll
  // fetches it again from the same read position.
  const held = readPosition(entry)

  // Fetch PR state once — reused for merge check and check status
  let prData: GhPullRequest | null = null
  try {
    prData = await fetchPr(entry)
    const reason = endedAs(prData)
    if (reason) {
      // The session is told, so an ask about this PR does not outlive it. To the thread, not `entry.to`: a specialist's name would start one.
      const toBefore = entry.to
      const to = toBefore === 'main' ? toBefore : getSpecialist(toBefore)?.threadId ?? entry.threadId
      const note = `[PR Watch] ${entry.owner}/${entry.repo}#${entry.prNumber} was ${reason === 'merged' ? 'merged' : 'closed without merging'} (${entry.prUrl}), and is no longer watched. Clear any ask about it from your progress, then do what comes next.`
      const told = await ports.deliver({ to }, note, { initiator: 'pr-watch', source: 'pr-watch', idempotencyKey: `prwatch:${entry.prUrl}:${reason}:${to}`, queue: true })
      // Exits 4-7 are transient: the watch stays, and the next poll tells it again. Unwatched or moved while this waited: not ours to end.
      if ((!told.ok && told.exit >= 4 && told.exit <= 7) || watches.get(entry.prUrl) !== entry || entry.to !== toBefore) return
      process.stderr.write(`daemon: pr-watch: #${entry.prNumber} ${reason}, auto-unwatching\n`)
      watches.delete(entry.prUrl)
      persist()
      unpinWatch(entry)
      ports.onWatchRemoved(entry)
      return
    }
  } catch (err) {
    process.stderr.write(`daemon: pr-watch: pollPr #${entry.prNumber} fetch failed: ${err}\n`)
  }

  const [reviewCommentPage, reviewsRaw, issueCommentPage, checkResult] = await Promise.all([
    fetchNewReviewComments(entry),
    fetchNewReviews(entry),
    fetchNewIssueComments(entry),
    fetchCheckStatus(entry, prData),
  ])
  const reviewCommentsRaw = reviewCommentPage?.items ?? null
  const issueCommentsRaw = issueCommentPage?.items ?? null

  // Advance the read position only when all comment fetches succeeded (null = API failure, [] = nothing new):
  // advancing on a failure would skip what the failed fetch missed.
  const commentFetchesOk = reviewCommentPage !== null && reviewsRaw !== null && issueCommentPage !== null
  if (commentFetchesOk) {
    entry.lastCheckedAt = pollTime
  } else {
    process.stderr.write(`daemon: pr-watch: ${entry.prUrl} — one or more fetches failed, holding the read position\n`)
  }

  // What the session posted itself is not sent back to it (own-posts.ts). While one of its posts is still running, this
  // poll delivers no feedback and keeps its read position, so the next poll reads the same items again and judges them.
  const whose = await ownPostsOn(entry.to, entry, () => ghLogin(prWatchDeps.api))
  const pending = [...reviewCommentsRaw ?? [], ...reviewsRaw ?? [], ...issueCommentsRaw ?? []].some(i => whose(i) === 'pending')
  if (pending) entry.lastCheckedAt = held.lastCheckedAt
  else {
    // Read past everything fetched, the session's own posts too.
    for (const c of reviewCommentsRaw ?? []) if (c.id > entry.lastReviewCommentId) entry.lastReviewCommentId = c.id
    for (const c of issueCommentsRaw ?? []) if (c.id > entry.lastIssueCommentId) entry.lastIssueCommentId = c.id
    for (const r of reviewsRaw ?? []) if (r.id > entry.lastReviewId) entry.lastReviewId = r.id
    if (commentFetchesOk) {
      entry.reviewCommentsSince = reviewCommentPage.newest
      entry.issueCommentsSince = issueCommentPage.newest
    }
  }
  const others = <T extends PRComment | PRReview>(items: T[] | null): T[] => pending ? [] : (items ?? []).filter(i => whose(i) === 'other')
  const reviewComments = others(reviewCommentsRaw)
  const reviews = others(reviewsRaw)
  const issueComments = others(issueCommentsRaw)

  // Detect CI status changes (and post the opt-in green notice)
  const ciChanged = await applyCheckResult(entry, checkResult)

  const { conflict, newConflict } = conflictChange(entry.lastConflict, prData?.mergeable)
  entry.lastConflict = conflict

  if (reviewComments.length === 0 && issueComments.length === 0 && reviews.length === 0 && !ciChanged && !newConflict) {
    if (watches.get(entry.prUrl) === entry) persist()
    return
  }

  const allComments = [...reviewComments, ...issueComments]
  const totalItems = allComments.length + reviews.length + (ciChanged ? 1 : 0) + (newConflict ? 1 : 0)

  const parts: string[] = []
  parts.push(`[PR Feedback] **${entry.owner}/${entry.repo}#${entry.prNumber}** — ${totalItems} new item(s)`)
  parts.push('')

  for (const r of reviews) {
    const icon = r.state === 'APPROVED' ? '✅' : r.state === 'CHANGES_REQUESTED' ? '🔴' : '💬'
    parts.push(`${icon} **Review from @${r.user}** — ${r.state}`)
    if (r.body) parts.push(`> ${r.body.slice(0, 500)}`)
    parts.push('')
  }

  for (const c of allComments) {
    const location = c.path ? `\`${c.path}${c.line ? `:${c.line}` : ''}\`` : '(general)'
    parts.push(`💬 **@${c.user}** ${location}`)
    parts.push(`> ${c.body.slice(0, 500)}`)
    if (c.url) parts.push(`> ${c.url}`)
    parts.push('')
  }

  if (ciChanged && checkResult?.status === 'failure') {
    parts.push(`🔴 **CI Failed** (${checkResult.failed.length} check${checkResult.failed.length !== 1 ? 's' : ''})`)
    for (const f of checkResult.failed) {
      parts.push(`  • \`${f.name}\` — ${f.conclusion}${f.url ? ` — ${f.url}` : ''}`)
    }
    parts.push('')
  }

  if (newConflict) {
    parts.push('⚠️ **Merge conflict** — this PR no longer merges cleanly into its base. Rebase it and resolve the conflicts.')
    parts.push('')
  }

  parts.push('---')
  const hasReviewFeedback = allComments.length > 0 || reviews.length > 0
  if (hasReviewFeedback && ciChanged && checkResult?.status === 'failure') {
    parts.push('CI is failing. Categorize the review feedback into: **real bugs to fix**, **valid suggestions**, **false positives/noise**, **nits**. Then investigate and fix the CI failures. Lead with a TL;DR of what needs action.')
  } else if (ciChanged && checkResult?.status === 'failure') {
    parts.push('CI is failing. Investigate the failed checks, identify the root cause, and fix the issue.')
  } else if (hasReviewFeedback) {
    parts.push('Categorize the above into: **real bugs to fix**, **valid suggestions**, **false positives/noise**, **nits**. Lead with a TL;DR of what actually needs action.')
  }

  const content = fitToCap(parts, entry.prUrl)
  // Keyed by what it says: resent after a lost answer, it lands once; a new failure of the same head carries new job URLs.
  const key = `prwatch:${entry.prUrl}:${createHash('sha256').update(content).digest('hex').slice(0, 32)}`
  // Killed or unwatched while this poll fetched: the thread was ended on purpose, so nothing may revive it.
  if (watches.get(entry.prUrl) !== entry) { Object.assign(entry, held); return }
  // Low priority: an engine where every delivery is a priced turn (Codex) may hold it for the next turn.
  const r = await ports.deliver({ to: entry.to, ...(entry.revive && { revive: true }) }, content, {
    initiator: 'pr-watch', source: 'pr-watch', idempotencyKey: key, queue: true, lowPriority: true,
    wanted: () => watches.get(entry.prUrl) === entry,
  })
  if (!r.ok) {
    Object.assign(entry, held)
    if (r.exit === 8 && !r.malformed) {
      process.stderr.write(`daemon: pr-watch: ${entry.prUrl} → ${spelledBare(entry.to)}: ${r.reason} — unwatching\n`)
      dropWatch(entry)
      void safeSend(entry.threadId, `⚠️ Stopped watching [#${entry.prNumber}](${entry.prUrl}): ${r.reason}`, { unfurl: false })
      return
    }
    if (r.malformed && !toldUnreadable.has(entry)) {
      toldUnreadable.add(entry)
      void safeSend(entry.threadId, `⚠️ Can't deliver updates for [#${entry.prNumber}](${entry.prUrl}): ${r.reason}. Still watching; they stay owed until hydra can read the target.`, { unfurl: false })
    }
    process.stderr.write(`daemon: pr-watch: ${entry.prUrl} → ${spelledTo(entry.to)} not delivered (exit ${r.exit}: ${r.reason}) — owed, retried next poll\n`)
    return
  }
  if (watches.get(entry.prUrl) === entry) persist()
  process.stderr.write(`daemon: pr-watch: delivered ${allComments.length} comment(s) + ${reviews.length} review(s) for ${entry.prUrl} → ${r.sessionName}${r.revived ? ' (revived)' : ''}\n`)
}

/** A burst of feedback can outgrow one delivery: keep the lines that fit, and the closing instruction, and point at the PR. */
function fitToCap(parts: string[], prUrl: string): string {
  const text = parts.join('\n')
  if (Buffer.byteLength(text) <= DELIVER_MAX_MESSAGE_BYTES) return text
  const cut = parts.lastIndexOf('---')
  const tail = [`_…more on the PR: ${prUrl}_`, '', ...parts.slice(cut)].join('\n')
  let budget = DELIVER_MAX_MESSAGE_BYTES - Buffer.byteLength(tail) - 1
  const head: string[] = []
  for (const line of parts.slice(0, cut)) {
    budget -= Buffer.byteLength(line) + 1
    if (budget < 0) break
    head.push(line)
  }
  return [...head, tail].join('\n')
}

type ReadPosition = Pick<WatchEntry, 'lastCheckedAt' | 'reviewCommentsSince' | 'issueCommentsSince' | 'lastReviewCommentId' | 'lastIssueCommentId' | 'lastReviewId' | 'lastHeadSha' | 'lastCheckStatus' | 'lastConflict'>

function readPosition(e: WatchEntry): ReadPosition {
  const { lastCheckedAt, reviewCommentsSince, issueCommentsSince, lastReviewCommentId, lastIssueCommentId, lastReviewId, lastHeadSha, lastCheckStatus, lastConflict } = e
  return { lastCheckedAt, reviewCommentsSince, issueCommentsSince, lastReviewCommentId, lastIssueCommentId, lastReviewId, lastHeadSha, lastCheckStatus, lastConflict }
}

function dropWatch(entry: WatchEntry): void {
  if (watches.get(entry.prUrl) !== entry) return
  watches.delete(entry.prUrl)
  unpinWatch(entry)
  persist()
}

// ---------------------------------------------------------------------------
// Poll loop
// ---------------------------------------------------------------------------

let polling = false

// One cycle at a time: a delivery may revive its target, which can outlast the poll interval.
async function pollAll(): Promise<void> {
  if (watches.size === 0 || polling) return
  polling = true
  try {
    for (const entry of [...watches.values()]) {
      try {
        await pollPr(entry)
      } catch (err) {
        process.stderr.write(`daemon: pr-watch: poll failed for ${entry.prUrl}: ${err}\n`)
      }
    }
  } finally { polling = false }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export type WatchOpts = { notifyGreen?: boolean }

export async function watchPr(prUrl: string, sessionId: string, threadId: string, opts: WatchOpts = {}): Promise<string> {
  return (await startWatch(prUrl, sessionId, threadId, opts)).text
}

const PR_URL_RE = /https?:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/g

/**
 * A reply that links a PR watches it for the replying session, announced in its thread once: when the watch starts.
 * A PR already watched (by anyone) or already ended posts nothing, so a board that links the same PRs every hour is quiet.
 */
export function autoWatch(sessionId: string, text: string): void {
  const info = registry.get(sessionId)
  const urls = text?.match(PR_URL_RE)
  if (!info || !urls) return
  for (const url of new Set(urls)) {
    startWatch(url, sessionId, info.threadId, { auto: true }).then(({ started, text }) => {
      process.stderr.write(`daemon: auto-watch: ${text}\n`)
      if (started) void safeSend(info.threadId, `_Auto-watching_ ${url}`)
    }).catch(err => {
      process.stderr.write(`daemon: auto-watch failed for ${url}: ${err instanceof Error ? err.message : err}\n`)
    })
  }
}

/** Why a PR has nothing left to watch, or undefined while it is open. */
function endedAs(pr: GhPullRequest | null): 'merged' | 'closed' | undefined {
  return pr?.merged ? 'merged' : pr?.state === 'closed' ? 'closed' : undefined
}

async function startWatch(prUrl: string, sessionId: string, threadId: string, opts: WatchOpts & { auto?: true }): Promise<{ started: boolean; text: string }> {
  const watched = (e: WatchEntry) => ({ started: false, text: opts.auto ? `already watching ${prUrl} (→ ${targetName(e)})` : rewatch(e, { sessionId, threadId }, opts) })
  const existing = watches.get(prUrl)
  if (existing) return watched(existing)

  const parsed = parsePrUrl(prUrl)
  if (!parsed) {
    throw new Error(`invalid PR URL: ${prUrl} — expected https://github.com/owner/repo/pull/123`)
  }

  const entry: WatchEntry = {
    prUrl,
    owner: parsed.owner,
    repo: parsed.repo,
    prNumber: parsed.prNumber,
    ...targetOf(sessionId, threadId),
    threadId,
    lastCheckedAt: nowDate().toISOString(),
    lastReviewCommentId: 0,
    lastIssueCommentId: 0,
    lastReviewId: 0,
    lastHeadSha: '',
    lastCheckStatus: 'unknown',
    createdAt: nowMs(),
    ...(opts.notifyGreen ? { notifyGreen: true } : {}),
    ...(opts.auto ? { auto: true as const } : {}),
  }

  // Seed watermarks with max IDs so we only report NEW comments/status
  try {
    // Nothing more will happen on an ended PR: a watch would pin it, announce it, and end at its first poll.
    const prData = await fetchPr(parsed)
    const ended = endedAs(prData)
    if (ended) return { started: false, text: `not watching ${prUrl} — it is ${ended}` }
    const [reviewComments, issueComments, reviews, checkResult] = await Promise.all([
      ghApi<GhReviewComment[]>(`${prPath(parsed)}/comments?per_page=1&sort=created&direction=desc`),
      ghApi<GhIssueComment[]>(`repos/${parsed.owner}/${parsed.repo}/issues/${parsed.prNumber}/comments?per_page=1&sort=created_at&direction=desc`),
      ghApi<GhReview[]>(`${prPath(parsed)}/reviews?per_page=100`),
      fetchCheckStatus(entry, prData),
    ])
    entry.lastReviewCommentId = maxId(reviewComments)
    entry.lastIssueCommentId = maxId(issueComments)
    entry.lastReviewId = maxId(reviews)
    if (prData?.title) entry.title = prData.title
    if (checkResult) {
      entry.lastHeadSha = checkResult.headSha
      entry.lastCheckStatus = checkResult.status
    }
  } catch (err) {
    process.stderr.write(`daemon: pr-watch: failed to seed watermarks for ${prUrl}: ${err}\n`)
  }

  // Another call for this PR may have started its watch while this one read GitHub: that one stands.
  const raced = watches.get(prUrl)
  if (raced) return watched(raced)

  watches.set(prUrl, entry)
  persist()
  void pinWatch(entry)
  process.stderr.write(`daemon: pr-watch: watching ${prUrl} → ${spelledBare(entry.to)}, thread ${threadId}${entry.notifyGreen ? ' (notify-green)' : ''}\n`)
  return { started: true, text: `watching ${prUrl} — will poll every ${POLL_INTERVAL_MS / 60000} minutes${entry.notifyGreen ? ' and post when CI goes green' : ''}` }
}

/**
 * An explicit watch of a PR already watched. A watch a link started belongs to whoever asks for it: it moves to the
 * caller (pin, updates, CI lines) and is no longer a guess. Opting in to green notices upgrades it in place; nothing
 * downgrades. Any other re-watch changes nothing.
 */
function rewatch(entry: WatchEntry, who: Watcher, opts: WatchOpts): string {
  const from = targetName(entry)
  const moves = !!entry.auto && entry.to !== targetOf(who.sessionId, who.threadId).to
  const greens = !!opts.notifyGreen && !entry.notifyGreen
  if (!entry.auto && !greens) return `already watching ${entry.prUrl} (→ ${from})`
  delete entry.auto
  if (moves) moveWatch(entry, who)
  if (greens) entry.notifyGreen = true
  persist()
  process.stderr.write(`daemon: pr-watch: ${entry.prUrl} claimed by ${spelledBare(entry.to)}${moves ? ` from ${from}` : ''}${greens ? ', notify-green' : ''}\n`)
  const green = greens ? ' — will now post when CI goes green' : ''
  return moves ? `watching ${entry.prUrl} — moved here from ${from}${green}` : `already watching ${entry.prUrl} (→ ${from})${green}`
}

/** A watch delivers to `who` from now on, its read position kept (a poll in flight holds this object); the pin moves. */
function moveWatch(entry: WatchEntry, who: Watcher): void {
  unpinWatch(entry)
  delete entry.revive
  Object.assign(entry, targetOf(who.sessionId, who.threadId), { threadId: who.threadId, pinMessageId: undefined })
  toldUnreadable.delete(entry)
  void pinWatch(entry)
}

export function unwatchPr(prUrl: string, callerSessionId?: string): string {
  const entry = watches.get(prUrl)
  if (!entry) {
    return `not watching ${prUrl}`
  }
  if (callerSessionId && callerSessionId !== 'main' && !watchedBy(entry, watcher(callerSessionId))) {
    return `cannot unwatch — it delivers to ${targetName(entry)}`
  }
  watches.delete(prUrl)
  persist()
  unpinWatch(entry)
  process.stderr.write(`daemon: pr-watch: unwatched ${prUrl}\n`)
  return `stopped watching ${prUrl}`
}

/**
 * A deliberate end of the session (kill, `[done]`, a deleted thread): its thread's watches end with it. A
 * specialist's watches do not: the specialist outlives its sessions, and ends with `specialist rm` (exit 8).
 */
export function unwatchBySession(who: Watcher): number {
  if (who.sessionId !== 'main') return unwatchThread(who.threadId)
  forgetOwnPosts('main')
  let removed = 0
  for (const [url, entry] of watches) {
    if (entry.to === 'main') {
      watches.delete(url)
      unpinWatch(entry)
      removed++
    }
  }
  if (removed > 0) persist()
  return removed
}

/** The watches that deliver to this thread, ended: for a thread that is gone, with or without a session in it. */
export function unwatchThread(threadId: string): number {
  forgetOwnPosts(threadId)
  let removed = 0
  for (const [url, entry] of watches) {
    if (entry.to === threadId) {
      watches.delete(url)
      unpinWatch(entry)
      removed++
    }
  }
  if (removed > 0) persist()
  return removed
}

/**
 * Recovery dedup: a skipped session's watches deliver to the session that does the same work. The read position
 * moves with them, so nothing is re-sent or missed; the pin moves to the new thread.
 */
export function retargetWatches(from: Watcher, to: Watcher): number {
  carryOwnPosts(targetOf(from.sessionId, from.threadId).to, targetOf(to.sessionId, to.threadId).to)
  let moved = 0
  for (const entry of [...watches.values()].filter(e => watchedBy(e, from))) {
    moveWatch(entry, to)
    moved++
  }
  if (moved > 0) persist()
  return moved
}

export const watchedThread = (threadId: string): boolean => [...watches.values()].some(e => e.to === threadId)   // a watched PR holds its thread: boot recovery revives its session, however idle
export function listWatches(): WatchEntry[] {
  return [...watches.values()]
}

export function getWatchesBySession(sessionId: string): WatchEntry[] {
  const who = watcher(sessionId)
  return [...watches.values()].filter(e => watchedBy(e, who))
}

/** Who a watch delivers to now: a specialist's name, `main`, or its thread's session name. */
function targetName(e: WatchEntry): string {
  if (e.to === 'main' || !e.revive) return e.to
  const id = registry.getByThread(e.to)
  return (id && registry.get(id)?.tmuxName) || `thread ${e.to}`
}

export function formatWatchEntry(e: WatchEntry): string {
  const age = formatDuration(nowMs() - e.createdAt)
  return `[#${e.prNumber}](${e.prUrl})${e.notifyGreen ? ' 🟢' : ''} → **${targetName(e)}** (${age})`
}

export async function backfillTitles(): Promise<number> {
  const missing = [...watches.values()].filter(e => !e.title)
  let filled = 0
  for (const entry of missing) {
    try {
      const pr = await fetchPr(entry)
      if (pr?.title) {
        entry.title = pr.title
        filled++
      }
    } catch (err) {
      process.stderr.write(`daemon: pr-watch: backfill title failed for #${entry.prNumber}: ${err}\n`)
    }
  }
  if (filled > 0) persist()
  return filled
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

export function startPrWatcher(wired: PrWatchPorts): void {
  ports = wired
  loadPersisted()
  loadGhToken()
  pollTimer = setInterval(() => timed('pr-watch', () => {
    void pollAll().catch(err => {
      process.stderr.write(`daemon: pr-watch: poll cycle failed: ${err}\n`)
    })
  }), POLL_INTERVAL_MS)
  process.stderr.write(`daemon: pr-watch: started (interval: ${POLL_INTERVAL_MS / 1000}s)\n`)
}

export function stopPrWatcher(): void {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = undefined }
}

export const _setPortsForTesting = (wired: PrWatchPorts): void => { ports = wired }
export const _pollForTesting = (entry: WatchEntry): Promise<void> => pollPr(entry)
export const _pollAllForTesting = (): Promise<void> => pollAll()
export function _setWatchForTesting(entry: WatchEntry): void { watches.set(entry.prUrl, entry) }
