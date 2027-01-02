import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import { STATE_DIR, gateway } from '../../infra/config.js'
import { registry, type SessionInfo } from '../../sessions/registry.js'
import { atomicWriteFileSync, formatDuration, safeSend } from '../../infra/util.js'
import { getSpecialist, specialistForThread } from '../../sessions/specialists.js'
import type { DeliverOpts, DeliverOutcome } from '../../app/targets.js'
import { deliverFailureExit } from '../../shared/exit-codes.js'
import { timed } from '../../shared/loop-watch.js'
import { ghApiFetch, ghLogin, loadGhToken, type PrRef } from './gh-api.js'
import { carryOwnPosts, forgetOwnPosts, ownPostsOn, recordOwnPost, type PostReport } from './own-posts.js'
import {
  conflictChange, DEFAULT_WAKE_ON, effectiveWakeOn, formatGreenNotice, formatGreenWake, formatWakeSummary, parseWakeOn,
  shouldNotifyCiChange, shouldNotifyGreen, shouldWakeGreen, storedWakeOn, summarizeCheckStatus, WAKE_ON_VALUES, wakesOn,
  type CheckResult, type CheckStatusType, type GhCheckRunsResponse, type GhCombinedStatusResponse, type WakeEvent,
} from './pr-checks.js'
import {
  advanceSince, formatFeedbackMessage, isCloseOnlyAuto, isUnseeded, maxId, mergeWatchCollision, retryWatchFailure,
  selectNewIssueComments, selectNewReviewComments, selectNewReviews, serializeWatches,
  type GhIssueComment, type GhReview, type GhReviewComment, type PRComment, type PRReview, type WatchEntry,
} from './pr-feedback.js'
import { spelledBare, spelledTo } from '../../shared/target-kind.js'
import { canonicalPr, parsePrUrl, prKey } from '../../shared/pr-url.js'
import { emit } from '../../infra/event-bus.js'
import { openMergeAsks } from '../../sessions/items.js'
import { isThreadAbove } from '../../sessions/lineage.js'
import { fetchCommentsForGroup, type CommentLookup } from './pr-comments.js'
import { recordMergedPr } from './merged-prs.js'
import { forgetPrClosed, reopenedSince, tellPrEndedOnce } from './pr-end.js'
import { nowDate, nowMs } from '../../shared/clock.js'

export {
  conflictChange, DEFAULT_WAKE_ON, effectiveWakeOn, formatGreenNotice, formatGreenWake, formatWakeSummary, maxId, parseWakeOn,
  selectNewReviews, serializeWatches, shouldNotifyCiChange, shouldNotifyGreen, shouldWakeGreen, summarizeCheckStatus, WAKE_ON_VALUES, wakesOn,
  type CheckResult, type CheckStatusType, type WakeEvent, type WatchEntry,
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** What pr-watch needs from the daemon above it, handed in once by startPrWatcher (this file imports `deliverToTarget` and the dashboard from neither). */
export type PrWatchPorts = {
  /** Deliver a watch's text to its target (app/targets.ts `deliverToTarget`). */
  deliver(t: { to: string; revive?: true }, text: string, opts: DeliverOpts): Promise<DeliverOutcome>
  /** A watch ended by itself (its PR merged or closed), after it was dropped and saved: the daemon drops the PR from its own views. Must not throw: nothing retries it. */
  onWatchRemoved(entry: WatchEntry): void
}

// Set by startPrWatcher before the first poll (the poll timer is started there), or by a test through _setPortsForTesting.
let ports!: PrWatchPorts

type GhPullRequest = {
  title?: string
  merged?: boolean
  state?: string
  mergeable?: boolean | null
  head?: { sha?: string }
}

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
export function watchedBy(e: WatchEntry, who: Watcher | undefined): boolean {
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

// ---------------------------------------------------------------------------
// State — keyed by (prUrl, to) so several sessions can watch one PR
// ---------------------------------------------------------------------------

const watchKey = (prUrl: string, to: string): string => `${prKey(prUrl)}\0${to}`
const watches = new Map<string, WatchEntry>()
const hasWatch = (entry: WatchEntry): boolean => watches.get(watchKey(entry.prUrl, entry.to)) === entry
const watchesForPr = (prUrl: string): WatchEntry[] => [...watches.values()].filter(e => prKey(e.prUrl) === prKey(prUrl))
/** The auto-watches of other targets that `own` takes over once it hears reviews. */
const replacedAutos = (own: WatchEntry): WatchEntry[] => watchesForPr(own.prUrl).filter(e => e !== own && e.auto && !isCloseOnlyAuto(e))

const toldUnreadable = new WeakSet<WatchEntry>()
// In-flight green claims stay out of WatchEntry so a sibling's persist() never writes an unlanded claim to disk.
const inFlightGreenAnnounce = new WeakMap<WatchEntry, Set<string>>()
const inFlightGreenWake = new WeakMap<WatchEntry, Set<string>>()
const tryClaimSha = (map: WeakMap<WatchEntry, Set<string>>, entry: WatchEntry, sha: string): boolean => {
  let set = map.get(entry)
  if (set?.has(sha)) return false
  if (!set) { set = new Set(); map.set(entry, set) }
  set.add(sha)
  return true
}
const PERSIST_FILE = join(STATE_DIR, 'pr-watches.json')
const POLL_INTERVAL_MS = 3 * 60 * 1000
let pollTimer: ReturnType<typeof setInterval> | undefined

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

function persist(): void {
  try {
    atomicWriteFileSync(PERSIST_FILE, serializeWatches([...watches.values()]))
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
    if (entry.threadId !== thread || !hasWatch(entry)) {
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

// Backfill fields older persisted data lacks. notifyGreen/greenAnnouncedSha and
// wakeOn/greenWokenSha are optional: absent reads as opted out / ['feedback', 'close'].
// A watch persisted before targets names its owner session instead: its target is that session's. One whose
// owner record is gone was ended with it (the old rule), so it is dropped rather than revived.
export function parsePersistedWatches(raw: string): WatchEntry[] {
  const data = JSON.parse(raw) as Array<WatchEntry & { sessionId?: string }>
  const kept: WatchEntry[] = []
  for (const entry of data) {
    if (!entry.lastHeadSha) entry.lastHeadSha = ''
    if (!entry.lastCheckStatus) entry.lastCheckStatus = 'unknown'
    if (entry.wakeOn !== undefined) {
      const valid = Array.isArray(entry.wakeOn) ? WAKE_ON_VALUES.filter(v => entry.wakeOn!.includes(v)) : []
      const stored = valid.length > 0 ? storedWakeOn(valid) : undefined
      if (stored) entry.wakeOn = stored
      else delete entry.wakeOn
    }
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
    for (const entry of parsePersistedWatches(raw)) {
      const key = watchKey(entry.prUrl, entry.to), other = watches.get(key)   // the same PR, spelled another way
      if (other) { mergeWatchCollision(entry, other); entry.pinMessageId ??= other.pinMessageId }
      watches.set(key, entry)
    }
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
// GitHub fetches — one fetch per PR per poll cycle, shared across all watchers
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

async function fetchCheckStatus(ref: PrRef & { prUrl: string }, prData?: GhPullRequest | null): Promise<CheckResult | null> {
  const pr = prData ?? await fetchPr(ref)
  if (!pr?.head?.sha) return null
  const headSha = pr.head.sha
  const [checks, combinedStatus] = await Promise.all([
    ghApi<GhCheckRunsResponse>(`repos/${ref.owner}/${ref.repo}/commits/${headSha}/check-runs?per_page=100`),
    ghApi<GhCombinedStatusResponse>(`repos/${ref.owner}/${ref.repo}/commits/${headSha}/status`),
  ])
  return summarizeCheckStatus(headSha, checks, combinedStatus, ref.prUrl)
}

type SharedPrFetch = {
  prData: GhPullRequest | null
  reviewComments: CommentLookup<GhReviewComment> | null
  reviews: GhReview[] | null
  issueComments: CommentLookup<GhIssueComment> | null
  checkResult: CheckResult | null
}

async function fetchSharedFeedback(ref: PrRef & { prUrl: string }, feedbackEntries: readonly WatchEntry[], wantsChecks: boolean, prData: GhPullRequest | null): Promise<SharedPrFetch> {
  const wantFb = feedbackEntries.length > 0
  const [reviewComments, reviews, issueComments, checkResult] = await Promise.all([
    wantFb ? fetchCommentsForGroup<GhReviewComment>(ghApi, `${prPath(ref)}/comments`, feedbackEntries.map(e => e.reviewCommentsSince ?? e.lastCheckedAt), ref.prUrl, 'review comments') : Promise.resolve(null),
    wantFb ? ghApi<GhReview[]>(`${prPath(ref)}/reviews?per_page=100`) : Promise.resolve(null),
    wantFb ? fetchCommentsForGroup<GhIssueComment>(ghApi, `repos/${ref.owner}/${ref.repo}/issues/${ref.prNumber}/comments`, feedbackEntries.map(e => e.issueCommentsSince ?? e.lastCheckedAt), ref.prUrl, 'issue comments') : Promise.resolve(null),
    wantsChecks ? fetchCheckStatus(ref, prData) : Promise.resolve(null),
  ])
  return { prData, reviewComments, reviews: Array.isArray(reviews) ? reviews : null, issueComments, checkResult }
}

/** Resolve the live thread for a watch without reviving a dead session or starting a stopped specialist. */
function watchThreadTarget(entry: WatchEntry): string {
  return entry.to === 'main' ? 'main' : getSpecialist(entry.to)?.threadId ?? entry.threadId
}

/** Queued delivery to the watching session's live thread (reused by merged/closed and wake-on-green; no revive, no lowPriority). `eventKey`: absent where the caller keeps its own record of who was told (pr-end.ts). */
async function deliverToWatchThread(entry: WatchEntry, eventKey: string | undefined, note: string): Promise<{ outcome: DeliverOutcome; transient: boolean; changed: boolean }> {
  const wasTracked = hasWatch(entry)
  const toBefore = entry.to
  const to = watchThreadTarget(entry)
  const outcome = await ports.deliver({ to }, note, {
    initiator: 'pr-watch', source: 'pr-watch', ...(eventKey && { idempotencyKey: `prwatch:${prKey(entry.prUrl)}:${eventKey}:${to}` }), queue: true,
  })
  // Retry next poll under the same key (keeps `stuck` retryable, matching legacy exits 4-7).
  const transient = !outcome.ok && retryWatchFailure(outcome.failure.kind)
  const changed = (wasTracked && !hasWatch(entry)) || entry.to !== toBefore
  return { outcome, transient, changed }
}

// Fold one poll's CI result into the entry. Returns whether the failure path
// should notify the session (only when wake_on includes 'feedback').
// Independent opt-ins on green: notifyGreen posts a visible line in chat (no turn;
// greenAnnouncedSha), while wake_on including 'green' wakes the watching session via
// the merged/closed delivery path (greenWokenSha). Both SHAs are claimed synchronously
// before any await and released on transient failure so overlapping polls never double-fire.
export async function applyCheckResult(entry: WatchEntry, check: CheckResult | null): Promise<boolean> {
  if (!check) return false
  const ciChanged = wakesOn(entry, 'feedback') && shouldNotifyCiChange(entry.lastCheckStatus, entry.lastHeadSha, check.status, check.headSha)
  const postGreen = shouldNotifyGreen(entry, check) && tryClaimSha(inFlightGreenAnnounce, entry, check.headSha)
  const wakeGreen = shouldWakeGreen(entry, check) && tryClaimSha(inFlightGreenWake, entry, check.headSha)
  const wasTracked = hasWatch(entry)
  // Leave lastHeadSha/lastCheckStatus untouched when ciChanged is true: deliverPollToWatch commits them only after
  // the failure notice lands, so a concurrent sibling persist() cannot leak unlanded failure state to disk.
  let dirty = false
  if (!ciChanged && (entry.lastHeadSha !== check.headSha || entry.lastCheckStatus !== check.status)) {
    entry.lastHeadSha = check.headSha
    entry.lastCheckStatus = check.status
    dirty = true
  }
  try {
    if (postGreen) {
      const sent = await safeSend(entry.threadId, formatGreenNotice(entry, check), { unfurl: false })
      if (sent.length > 0) { entry.greenAnnouncedSha = check.headSha; dirty = true }
    }
    if (wakeGreen && (!wasTracked || hasWatch(entry)) && wakesOn(entry, 'green')) {
      const { transient, changed } = await deliverToWatchThread(entry, `green:${check.headSha}`, formatGreenWake(entry, check))
      if (!transient && !changed) { entry.greenWokenSha = check.headSha; dirty = true }
    }
  } finally {
    if (postGreen) inFlightGreenAnnounce.get(entry)?.delete(check.headSha)
    if (wakeGreen) inFlightGreenWake.get(entry)?.delete(check.headSha)
    if (dirty && hasWatch(entry)) persist()
  }
  return ciChanged
}

// ---------------------------------------------------------------------------
// Poll a PR (shared fetch, isolated per-watcher delivery)
// ---------------------------------------------------------------------------

/** Merged from Home: the thread that asked is told, so an auto-watch of a thread above it ends here, untold, whether or not a session is in it now. */
export function endWatchesAbove(prUrl: string, askerThreadId: string): void {
  for (const entry of watchesForPr(prUrl)) if (entry.auto && isThreadAbove(watchThreadTarget(entry), askerThreadId)) endWatch(entry, 'merged')
}

/** `at`: when GitHub was asked. */
async function handlePrEnded(entry: WatchEntry, reason: 'merged' | 'closed', at: number): Promise<void> {
  // Asked again after each wait: the watch may have ended, or the PR been opened again, which leaves the watch to the next poll.
  const stands = (): boolean => hasWatch(entry) && !(reason === 'closed' && reopenedSince(entry.prUrl, at))
  let owed: boolean | undefined
  if (wakesOn(entry, 'close')) {
    const note = `[PR Watch] ${entry.owner}/${entry.repo}#${entry.prNumber} was ${reason === 'merged' ? 'merged' : 'closed without merging'} (${entry.prUrl}), and is no longer watched. Clear any ask about it from your progress, then do what comes next.`
    // Keyed by the thread it lands in: a specialist's watch names the specialist, the ask that closed names the thread.
    const end = { prUrl: entry.prUrl, how: reason, to: watchThreadTarget(entry) }
    const came = await tellPrEndedOnce(end, async () => {
      if (!stands()) return false
      const { outcome, transient, changed } = await deliverToWatchThread(entry, undefined, note)
      owed = transient || changed
      return outcome.ok || (!transient && 'drop')   // a moved watch is owed in its new thread; one waiting on this in the old thread is not
    }, at, 'leave')   // one try a poll: the ask it closed may be telling the same thread
    owed ??= came === 'retry'
  }
  if (owed || !stands()) return
  endWatch(entry, reason)
  if (reason === 'merged') recordMergedPr({ prUrl: entry.prUrl, ...(entry.title && { title: entry.title }), threadId: entry.to, at: nowMs() })
}

function endWatch(entry: WatchEntry, reason: 'merged' | 'closed'): void {
  process.stderr.write(`daemon: pr-watch: #${entry.prNumber} ${reason} (→ ${spelledBare(entry.to)}), auto-unwatching\n`)
  dropWatch(entry)
  if (watchesForPr(entry.prUrl).length === 0) ports.onWatchRemoved(entry)
}

async function deliverPollToWatch(entry: WatchEntry, shared: SharedPrFetch, pollTime: string): Promise<void> {
  const toBefore = entry.to
  const stillSame = () => hasWatch(entry) && entry.to === toBefore
  if (!stillSame()) return
  // Run check handling BEFORE computing feedback watermarks: applyCheckResult persists greenWokenSha/greenAnnouncedSha
  // immediately, so comment watermarks stay unadvanced until feedback delivery actually lands.
  const checkForEntry = wakesOn(entry, 'feedback') || !!entry.notifyGreen || wakesOn(entry, 'green') ? shared.checkResult : null
  const ciChanged = await applyCheckResult(entry, checkForEntry)
  if (!stillSame() || !wakesOn(entry, 'feedback')) return

  const ownRC = shared.reviewComments ? shared.reviewComments(entry.reviewCommentsSince ?? entry.lastCheckedAt) : null
  const ownIC = shared.issueComments ? shared.issueComments(entry.issueCommentsSince ?? entry.lastCheckedAt) : null
  const reviewCommentsRaw = ownRC ? selectNewReviewComments(ownRC.items, entry.lastReviewCommentId) : null
  const reviewsRaw = shared.reviews ? selectNewReviews(shared.reviews, entry) : null
  const issueCommentsRaw = ownIC ? selectNewIssueComments(ownIC.items, entry.lastIssueCommentId) : null
  const commentFetchesOk = ownRC !== null && shared.reviews !== null && ownIC !== null
  if (!commentFetchesOk) {
    process.stderr.write(`daemon: pr-watch: ${entry.prUrl} — one or more fetches failed, holding the read position\n`)
  }

  // What the session posted itself is not sent back to it (own-posts.ts). While one of its posts is still running, this
  // poll delivers no feedback and keeps its read position, so the next poll reads the same items again and judges them.
  const whose = await ownPostsOn(entry.to, entry, () => ghLogin(prWatchDeps.api))
  const stillFeedback = () => stillSame() && wakesOn(entry, 'feedback')
  if (!stillFeedback()) return
  const pending = [...reviewCommentsRaw ?? [], ...reviewsRaw ?? [], ...issueCommentsRaw ?? []].some(i => whose(i) === 'pending')
  const next: Partial<WatchEntry> = {}
  if (ciChanged && checkForEntry) {
    next.lastHeadSha = checkForEntry.headSha
    next.lastCheckStatus = checkForEntry.status
  }
  if (!pending) {
    if (commentFetchesOk) {
      next.lastCheckedAt = pollTime
      next.reviewCommentsSince = advanceSince(entry.reviewCommentsSince, ownRC.items, entry.lastCheckedAt, ownRC.capped)
      next.issueCommentsSince = advanceSince(entry.issueCommentsSince, ownIC.items, entry.lastCheckedAt, ownIC.capped)
    }
    next.lastReviewCommentId = Math.max(entry.lastReviewCommentId, maxId(reviewCommentsRaw))
    next.lastIssueCommentId = Math.max(entry.lastIssueCommentId, maxId(issueCommentsRaw))
    next.lastReviewId = Math.max(entry.lastReviewId, maxId(reviewsRaw))
  }
  const others = <T extends PRComment | PRReview>(items: T[] | null): T[] => pending ? [] : (items ?? []).filter(i => whose(i) === 'other')
  const reviewComments = others(reviewCommentsRaw)
  const reviews = others(reviewsRaw)
  const issueComments = others(issueCommentsRaw)

  const { conflict, newConflict } = conflictChange(entry.lastConflict, shared.prData?.mergeable)
  next.lastConflict = conflict

  if (reviewComments.length === 0 && issueComments.length === 0 && reviews.length === 0 && !ciChanged && !newConflict) {
    if (stillFeedback()) {
      Object.assign(entry, next)
      persist()
    }
    return
  }

  const allComments = [...reviewComments, ...issueComments]
  const content = formatFeedbackMessage(entry, { reviews, comments: allComments, ciChanged, checkResult: shared.checkResult, newConflict })
  // Scoped per target and content: two feedback watchers on one PR never collide on idempotency.
  const key = `prwatch:${prKey(entry.prUrl)}:${toBefore}:${createHash('sha256').update(content).digest('hex').slice(0, 32)}`
  if (!stillFeedback()) return
  // Low priority: an engine where every delivery is a priced turn (Codex) may hold it for the next turn.
  const r = await ports.deliver({ to: toBefore, ...(entry.revive && { revive: true }) }, content, {
    initiator: 'pr-watch', source: 'pr-watch', idempotencyKey: key, queue: true, lowPriority: true,
    wanted: stillFeedback,
  })
  if (!stillFeedback()) return
  if (!r.ok) {
    const f = r.failure
    if (f.kind === 'no-specialist') {
      process.stderr.write(`daemon: pr-watch: ${entry.prUrl} → ${spelledBare(toBefore)}: ${f.reason} — unwatching\n`)
      dropWatch(entry)
      void safeSend(entry.threadId, `⚠️ Stopped watching [#${entry.prNumber}](${entry.prUrl}): ${f.reason}`, { unfurl: false })
      return
    }
    if (f.kind === 'malformed' && !toldUnreadable.has(entry)) {
      toldUnreadable.add(entry)
      void safeSend(entry.threadId, `⚠️ Can't deliver updates for [#${entry.prNumber}](${entry.prUrl}): ${f.reason}. Still watching; they stay owed until hydra can read the target.`, { unfurl: false })
    }
    process.stderr.write(`daemon: pr-watch: ${entry.prUrl} → ${spelledTo(toBefore)} not delivered (exit ${deliverFailureExit(f)}: ${f.reason}) — owed, retried next poll\n`)
    return
  }
  Object.assign(entry, next)
  persist()
  process.stderr.write(`daemon: pr-watch: delivered ${allComments.length} comment(s) + ${reviews.length} review(s) for ${entry.prUrl} → ${r.sessionName}${r.revived ? ' (revived)' : ''}\n`)
}

/** Poll one PR once on GitHub and fan out independently to every watcher in `group` so one watcher's failure or delay never affects another. With no watcher, only an open ask to merge it is polled for (`prUrl` is its prKey). */
async function pollPrGroup(prUrl: string, group: WatchEntry[]): Promise<void> {
  const live = group.filter(hasWatch)
  const ref = live[0] ?? (openMergeAsks().some(a => a.prUrl === prUrl) ? parsePrUrl(prUrl) : null)
  if (!ref) return
  const at = nowMs(), pollTime = new Date(at).toISOString()

  let prData: GhPullRequest | null = null
  try {
    prData = await fetchPr(ref)
    const reason = endedAs(prData), sha = prData?.head?.sha
    if (reason === 'closed' && reopenedSince(prUrl, at)) return
    if (reason || sha) emit('pr:observed', { prUrl, state: reason === 'merged' ? 'MERGED' : reason ? 'CLOSED' : 'OPEN', ...(sha && { sha }), ...(prData?.title && { title: prData.title }), at })
    if (reason) {
      // Not waited for: a notice can take minutes, and every other PR is polled after this one.
      for (const entry of live) if (!ending.has(entry)) ending.set(entry, handlePrEnded(entry, reason, at).catch(err => {
        process.stderr.write(`daemon: pr-watch: end delivery failed for ${prUrl} → ${spelledBare(entry.to)}: ${err}\n`)
      }).finally(() => ending.delete(entry)))
      return
    }
  } catch (err) {
    process.stderr.write(`daemon: pr-watch: pollPr #${ref.prNumber} fetch failed: ${err}\n`)
  }

  const active = live.filter(hasWatch)
  if (active.length === 0) return
  const feedbackEntries = active.filter(e => wakesOn(e, 'feedback'))
  const wantsChecks = feedbackEntries.length > 0 || active.some(e => !!e.notifyGreen || wakesOn(e, 'green'))
  const shared = await fetchSharedFeedback({ ...ref, prUrl }, feedbackEntries, wantsChecks, prData)

  await Promise.allSettled(active.map(entry => deliverPollToWatch(entry, shared, pollTime).catch(err => {
    process.stderr.write(`daemon: pr-watch: poll failed for ${prUrl} → ${spelledBare(entry.to)}: ${err}\n`)
  })))
}

function removeEntry(entry: WatchEntry): void {
  watches.delete(watchKey(entry.prUrl, entry.to))
  unpinWatch(entry)
}

function dropWatch(entry: WatchEntry): void {
  if (!hasWatch(entry)) return
  removeEntry(entry)
  persist()
}

function groupByPr(entries: Iterable<WatchEntry>): Map<string, WatchEntry[]> {
  const byPr = new Map<string, WatchEntry[]>()
  for (const entry of entries) {
    const key = prKey(entry.prUrl)
    byPr.set(key, [...byPr.get(key) ?? [], entry])
  }
  return byPr
}

// ---------------------------------------------------------------------------
// Poll loop
// ---------------------------------------------------------------------------

let polling = false
const ending = new Map<WatchEntry, Promise<void>>()   // the watches whose end is being told: one telling each, however many polls it takes

// One cycle at a time: a delivery may revive its target, which can outlast the poll interval.
async function pollAll(): Promise<void> {
  if (polling) return
  polling = true
  try {
    const groups = groupByPr(watches.values())
    // An ask to merge ends with its PR, whether or not its session still watches it.
    for (const { prUrl } of openMergeAsks()) if (!groups.has(prUrl)) groups.set(prUrl, [])
    for (const [prUrl, group] of groups) {
      try {
        await pollPrGroup(prUrl, group)
      } catch (err) {
        process.stderr.write(`daemon: pr-watch: poll failed for ${prUrl}: ${err}\n`)
      }
    }
  } finally { polling = false }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export type WatchOpts = { notifyGreen?: boolean; wakeOn?: readonly unknown[] }

export async function watchPr(prUrl: string, sessionId: string, threadId: string, opts: WatchOpts = {}): Promise<string> {
  return (await startWatch(prUrl, sessionId, threadId, opts)).text
}

/** A session asked for this PR's merge: its thread hears when the PR ends. A watch it has keeps what it wakes on. */
export function ensureMergeCloseWatch(prUrl: string, sessionId: string, threadId: string): void {
  const pr = canonicalPr(prUrl), parsed = pr && parsePrUrl(pr.prUrl)
  if (!parsed) return
  const target = targetOf(sessionId, threadId)
  const own = watches.get(watchKey(pr.prUrl, target.to))
  if (own && wakesOn(own, 'close')) return
  if (own) own.wakeOn = [...effectiveWakeOn(own), 'close']
  else watches.set(watchKey(pr.prUrl, target.to), {
    prUrl: pr.prUrl, ...parsed, ...target, threadId, lastCheckedAt: nowDate().toISOString(), lastReviewCommentId: 0, lastIssueCommentId: 0, lastReviewId: 0,
    lastHeadSha: '', lastCheckStatus: 'unknown', createdAt: nowMs(), wakeOn: ['close'], auto: true,
  })
  persist()
}

const PR_URL_RE = /https?:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/g

/**
 * A reply that links a PR watches it for the replying session, announced in its thread once: when the watch starts.
 * A PR that already has a feedback watch (by anyone), already has a watch for this session, or has ended posts nothing,
 * so a board that links the same PRs every hour is quiet, while a parent's close-only watch never blocks a builder's auto-watch.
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
  const wakeList = parseWakeOn(opts.wakeOn)
  const target = targetOf(sessionId, threadId)
  const key = watchKey(prUrl, target.to)
  const wantsFeedback = !wakeList || wakeList.includes('feedback')
  const wakeListFor = (own: WatchEntry) => wakeList ?? (isCloseOnlyAuto(own) ? [...DEFAULT_WAKE_ON] : undefined)

  // Check existing watches before fetching GitHub.
  const existingCheck = (): { started: false; text: string } | undefined => {
    const own = watches.get(key)
    // A link in a reply starts the full watch in place of one made only to hear the PR end (ensureMergeCloseWatch).
    if (own && !(opts.auto && isCloseOnlyAuto(own))) {
      if (opts.auto) return { started: false, text: `already watching ${prUrl} (→ ${targetName(own)})` }
      // Made by a merge ask, not chosen: asked for by name, it becomes the watch it would have been.
      return { started: false, text: rewatchOwn(own, { notifyGreen: opts.notifyGreen, wakeList: wakeListFor(own) }) }
    }
    if (opts.auto) {
      // An explicit watch without 'feedback' (e.g. a parent's ['close']) does not block an auto-watch.
      const feedbackWatcher = watchesForPr(prUrl).find(e => wakesOn(e, 'feedback'))
      if (feedbackWatcher) return { started: false, text: `already watching ${prUrl} (→ ${targetName(feedbackWatcher)})` }
      return undefined
    }
    // An explicit watch WITH 'feedback' claims an auto-watch from another thread; one WITHOUT 'feedback' leaves it alone.
    if (wantsFeedback) {
      const strayAuto = watchesForPr(prUrl).find(e => e.auto && !isCloseOnlyAuto(e))
      if (strayAuto) return { started: false, text: claimAutoWatch(strayAuto, { sessionId, threadId }, { notifyGreen: opts.notifyGreen, wakeList }) }
    }
    return undefined
  }

  /** A watch existingCheck will widen to hear reviews starts at the newest, read before it hears any, or where an auto-watch it replaces had read to. */
  const seedWidened = async (): Promise<void> => {
    const unread = (own: WatchEntry): boolean => !opts.auto && !wakesOn(own, 'feedback') && !!wakeListFor(own)?.includes('feedback') && isUnseeded(own) && !replacedAutos(own).length
    for (let was: WatchEntry | undefined, own = watches.get(key); own && own !== was && unread(own); was = own, own = watches.get(key)) await seedFeedbackWatermarks(own)   // once each: a PR with no comments leaves it at zero
  }
  const early = await seedWidened().then(existingCheck)
  if (early) return early

  const parsed = parsePrUrl(prUrl)
  if (!parsed) {
    throw new Error(`invalid PR URL: ${prUrl} — expected https://github.com/owner/repo/pull/123`)
  }

  const wakeStored = wakeList ? storedWakeOn(wakeList) : undefined
  const entry: WatchEntry = {
    prUrl,
    owner: parsed.owner,
    repo: parsed.repo,
    prNumber: parsed.prNumber,
    ...target,
    threadId,
    lastCheckedAt: nowDate().toISOString(),
    lastReviewCommentId: 0,
    lastIssueCommentId: 0,
    lastReviewId: 0,
    lastHeadSha: '',
    lastCheckStatus: 'unknown',
    createdAt: nowMs(),
    ...(opts.notifyGreen ? { notifyGreen: true } : {}),
    ...(wakeStored ? { wakeOn: wakeStored } : {}),
    ...(opts.auto ? { auto: true as const } : {}),
  }

  // Seed watermarks with max IDs so we only report NEW comments/status
  try {
    // Nothing more will happen on an ended PR: a watch would pin it, announce it, and end at its first poll.
    const prData = await fetchPr(parsed)
    const ended = endedAs(prData)
    if (ended) return { started: false, text: `not watching ${prUrl} — it is ${ended}` }
    if (prData) forgetPrClosed(prUrl, entry.createdAt)
    const wantsChecks = wantsFeedback || !!opts.notifyGreen || (wakeList?.includes('green') ?? false)
    const [ids, checkResult] = await Promise.all([
      wantsFeedback ? fetchSeedIds(parsed) : Promise.resolve(null),
      wantsChecks ? fetchCheckStatus(entry, prData) : Promise.resolve(null),
    ])
    if (ids) Object.assign(entry, ids)
    if (prData?.title) entry.title = prData.title
    if (checkResult) {
      entry.lastHeadSha = checkResult.headSha
      entry.lastCheckStatus = checkResult.status
    }
  } catch (err) {
    process.stderr.write(`daemon: pr-watch: failed to seed watermarks for ${prUrl}: ${err}\n`)
  }

  // Re-check after awaiting GitHub in case a concurrent call started or claimed a watch.
  await seedWidened()
  const raced = existingCheck()   // nothing is awaited from here to the set
  if (raced) return raced

  watches.set(key, entry)
  persist()
  void pinWatch(entry)
  const wakeSay = opts.auto ? '' : ` — ${formatWakeSummary(effectiveWakeOn(entry))}`
  process.stderr.write(`daemon: pr-watch: watching ${prUrl} → ${spelledBare(entry.to)}, thread ${threadId}${entry.notifyGreen ? ' (notify-green)' : ''}${entry.wakeOn ? ` (wake-on: ${entry.wakeOn.join(',')})` : ''}\n`)
  return { started: true, text: `watching ${prUrl} — will poll every ${POLL_INTERVAL_MS / 60000} minutes${entry.notifyGreen ? ' and post when CI goes green' : ''}${wakeSay}` }
}

async function fetchSeedIds(ref: PrRef): Promise<Pick<WatchEntry, 'lastReviewCommentId' | 'lastIssueCommentId' | 'lastReviewId'>> {
  const [rc, ic, rv] = await Promise.all([
    ghApi<GhReviewComment[]>(`${prPath(ref)}/comments?per_page=1&sort=created&direction=desc`),
    ghApi<GhIssueComment[]>(`repos/${ref.owner}/${ref.repo}/issues/${ref.prNumber}/comments?per_page=1&sort=created_at&direction=desc`),
    ghApi<GhReview[]>(`${prPath(ref)}/reviews?per_page=100`),
  ])
  return { lastReviewCommentId: maxId(rc), lastIssueCommentId: maxId(ic), lastReviewId: maxId(rv) }
}

/** Seed comment/review watermarks on a watch upgrading from non-feedback to feedback so old items are not replayed. */
async function seedFeedbackWatermarks(entry: WatchEntry): Promise<void> {
  try {
    const ids = await fetchSeedIds(entry)
    if (!hasWatch(entry) || wakesOn(entry, 'feedback')) return   // widened by another call meanwhile: it has its place
    Object.assign(entry, { lastCheckedAt: nowDate().toISOString() }, ids)
    persist()
  } catch (err) {
    process.stderr.write(`daemon: pr-watch: failed to seed watermarks on upgrade for ${entry.prUrl}: ${err}\n`)
  }
}

/** Apply notifyGreen / wakeOn updates onto an existing watch and format the log + reply suffixes. */
function applyWatchUpdates(entry: WatchEntry, opts: { notifyGreen?: boolean; wakeList?: WakeEvent[] }): { logSuffix: string; textSuffix: string } {
  const greens = !!opts.notifyGreen && !entry.notifyGreen
  const updatesWake = opts.wakeList !== undefined
  delete entry.auto
  if (greens) entry.notifyGreen = true
  if (updatesWake && opts.wakeList) {
    const next = storedWakeOn(opts.wakeList)
    if (next) entry.wakeOn = next
    else delete entry.wakeOn
    if (!opts.wakeList.includes('green')) delete entry.greenWokenSha
  }
  return {
    logSuffix: `${greens ? ', notify-green' : ''}${updatesWake ? `, wake-on: ${opts.wakeList!.join(',')}` : ''}`,
    textSuffix: `${greens ? ' — will now post when CI goes green' : ''}${updatesWake ? ` — ${formatWakeSummary(opts.wakeList!)}` : ''}`,
  }
}

/** Update the caller's own watch in place: clears auto, upgrades notifyGreen, replaces wakeOn when provided. */
function rewatchOwn(entry: WatchEntry, opts: { notifyGreen?: boolean; wakeList?: WakeEvent[] }): string {
  const from = targetName(entry)
  const greens = !!opts.notifyGreen && !entry.notifyGreen
  const updatesWake = opts.wakeList !== undefined
  const addsFeedback = !wakesOn(entry, 'feedback') && !!opts.wakeList?.includes('feedback')
  if (!entry.auto && !greens && !updatesWake) return `already watching ${entry.prUrl} (→ ${from})`
  const { logSuffix, textSuffix } = applyWatchUpdates(entry, opts)
  if (updatesWake && opts.wakeList!.includes('feedback')) {
    for (const other of replacedAutos(entry)) {
      if (addsFeedback && isUnseeded(entry)) {
        Object.assign(entry, {
          lastCheckedAt: other.lastCheckedAt, lastReviewCommentId: other.lastReviewCommentId,
          lastIssueCommentId: other.lastIssueCommentId, lastReviewId: other.lastReviewId,
          ...(other.reviewCommentsSince ? { reviewCommentsSince: other.reviewCommentsSince } : {}),
          ...(other.issueCommentsSince ? { issueCommentsSince: other.issueCommentsSince } : {}),
        })
      }
      removeEntry(other)
    }
  }
  persist()
  process.stderr.write(`daemon: pr-watch: ${entry.prUrl} updated by ${spelledBare(entry.to)}${logSuffix}\n`)
  return `already watching ${entry.prUrl} (→ ${from})${textSuffix}`
}

/** Claim a link-started auto-watch on another thread for an explicit feedback watcher. */
function claimAutoWatch(entry: WatchEntry, who: Watcher, opts: { notifyGreen?: boolean; wakeList?: WakeEvent[] }): string {
  const from = targetName(entry)
  moveWatch(entry, who)
  const { logSuffix, textSuffix } = applyWatchUpdates(entry, opts)
  persist()
  process.stderr.write(`daemon: pr-watch: ${entry.prUrl} claimed by ${spelledBare(entry.to)} from ${from}${logSuffix}\n`)
  return `watching ${entry.prUrl} — moved here from ${from}${textSuffix}`
}

/** A watch delivers to `who` from now on, its read position kept (a poll in flight holds this object); the key and pin move. */
function moveWatch(entry: WatchEntry, who: Watcher): void {
  const oldKey = watchKey(entry.prUrl, entry.to)
  unpinWatch(entry)
  delete entry.revive
  Object.assign(entry, targetOf(who.sessionId, who.threadId), { threadId: who.threadId, pinMessageId: undefined })
  const newKey = watchKey(entry.prUrl, entry.to)
  if (oldKey !== newKey) {
    watches.delete(oldKey)
    watches.set(newKey, entry)
  }
  toldUnreadable.delete(entry)
  void pinWatch(entry)
}

export function unwatchPr(prUrl: string, callerSessionId?: string, threadId?: string): string {
  const all = watchesForPr(prUrl)
  if (all.length === 0) return `not watching ${prUrl}`

  const removeList = (entries: WatchEntry[], note: string): string => {
    for (const e of entries) removeEntry(e)
    persist()
    process.stderr.write(`daemon: pr-watch: unwatched ${prUrl} ${note}\n`)
    return `stopped watching ${prUrl}`
  }

  if (!callerSessionId && !threadId) return removeList(all, `(${all.length})`)
  const byThread = threadId ? all.filter(e => watchedBy(e, { sessionId: '', threadId })) : []
  if (byThread.length > 0) return removeList(byThread, `(→ ${byThread.map(e => spelledBare(e.to)).join(', ')})`)
  if (callerSessionId) {
    const own = all.filter(e => watchedBy(e, watcher(callerSessionId)))
    if (own.length > 0) return removeList(own, `(→ ${own.map(e => spelledBare(e.to)).join(', ')})`)
    if (callerSessionId === 'main') return removeList(all, `by main (${all.length})`)
  }
  return `cannot unwatch — it delivers to ${all.map(targetName).join(', ')}`
}

/**
 * A deliberate end of the session (kill, `[done]`, a deleted thread): its thread's watches end with it. A
 * specialist's watches do not: the specialist outlives its sessions, and ends with `specialist rm` (exit 8).
 */
export function unwatchBySession(who: Watcher): number {
  return who.sessionId === 'main' ? unwatchTarget('main') : unwatchThread(who.threadId)
}

/** The watches that deliver to this thread, ended: for a thread that is gone, with or without a session in it. */
export const unwatchThread = (threadId: string): number => unwatchTarget(threadId)

function unwatchTarget(target: string): number {
  forgetOwnPosts(target)
  let removed = 0
  for (const entry of [...watches.values()]) {
    if (entry.to === target) {
      removeEntry(entry)
      removed++
    }
  }
  if (removed > 0) persist()
  return removed
}

/** Recovery dedup: move a skipped session's watches to the winner; on collision, merge wakeOn and keep feedback cursors. */
export function retargetWatches(from: Watcher, to: Watcher): number {
  const fromTarget = targetOf(from.sessionId, from.threadId).to
  const toTarget = targetOf(to.sessionId, to.threadId).to
  carryOwnPosts(fromTarget, toTarget)
  let moved = 0
  let dirty = false
  for (const entry of [...watches.values()].filter(e => watchedBy(e, from))) {
    const existing = watches.get(watchKey(entry.prUrl, toTarget))
    if (existing && existing !== entry) {
      mergeWatchCollision(existing, entry)
      removeEntry(entry)
      dirty = true
      continue
    }
    moveWatch(entry, to)
    moved++
    dirty = true
  }
  if (dirty) persist()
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
  const wake = e.wakeOn ? ` [wake: ${e.wakeOn.join(',')}]` : ''
  return `[#${e.prNumber}](${e.prUrl})${e.notifyGreen ? ' 🟢' : ''}${wake} → **${targetName(e)}** (${age})`
}

export async function backfillTitles(): Promise<number> {
  let filled = 0
  for (const [, group] of groupByPr([...watches.values()].filter(e => !e.title))) {
    try {
      const pr = await fetchPr(group[0])
      if (pr?.title) {
        for (const entry of group) {
          if (!hasWatch(entry)) continue
          entry.title = pr.title
          filled++
        }
      }
    } catch (err) {
      process.stderr.write(`daemon: pr-watch: backfill title failed for #${group[0].prNumber}: ${err}\n`)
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
export const _pollForTesting = (entry: WatchEntry): Promise<unknown> => pollPrGroup(prKey(entry.prUrl), [entry]).then(() => Promise.all(ending.values()))
export const _loadForTesting = (): void => loadPersisted()
export const _pollAllForTesting = (): Promise<unknown> => pollAll().then(() => Promise.all(ending.values()))
export function _setWatchForTesting(entry: WatchEntry): void { watches.set(watchKey(entry.prUrl, entry.to), entry) }
