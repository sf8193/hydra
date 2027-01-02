// Comment/review selection and feedback message formatting for GitHub PR watches.
// Pure helpers kept separate from connectors/github/pr-watch.ts's poll orchestration and persistence.

import type { DeliverFailure } from '../../shared/exit-codes.js'
import { DELIVER_MAX_MESSAGE_BYTES } from '../../shared/constants.js'
import { storedWakeOn, WAKE_ON_VALUES, wakesOn, type CheckResult, type WakeEvent } from './pr-checks.js'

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
  // once per head commit. greenAnnouncedSha is the head that was posted, so a
  // restart never re-posts and a new push that goes green posts again.
  notifyGreen?: boolean
  greenAnnouncedSha?: string
  // Events that wake the watching session for a turn. Omitted means ['feedback', 'close']
  // (today's default, and how an older build reads every watch). greenWokenSha tracks the
  // head that already woke the session when 'green' is enabled.
  wakeOn?: WakeEvent[]
  greenWokenSha?: string
  // Last seen merge-conflict state (GitHub mergeable === false). Alert only on the flip to true.
  lastConflict?: boolean
  // Started by a link in a reply (autoWatch), not asked for: the first session to name a PR is not always the one
  // working on it, so an explicit feedback watch from another target takes this watch over (never one made by asking for the merge: isCloseOnlyAuto).
  auto?: true
}

/** Made when its session asked for the PR's merge (pr-watch.ts ensureMergeCloseWatch), only to hear it end: no other session takes it over. */
export const isCloseOnlyAuto = (e: WatchEntry): boolean => !!e.auto && e.wakeOn?.length === 1 && e.wakeOn[0] === 'close'

/** Whether it has read no comment or review, so hearing them now would send every old one. */
export const isUnseeded = (e: WatchEntry): boolean => e.lastReviewCommentId === 0 && e.lastIssueCommentId === 0 && e.lastReviewId === 0

/** Whether a notice that failed this way is owed at the next poll. */
export function retryWatchFailure(kind: DeliverFailure['kind']): boolean {
  switch (kind) {
    case 'orphaned': case 'wait': case 'deferred': case 'stuck': case 'failed': case 'unknown': case 'in-flight': return true
    case 'permanent': case 'gone': case 'uncertain-gone': case 'no-specialist': case 'malformed': return false
  }
}

/** Order for pr-watches.json: for each PR, watches WITH feedback come last (explicit feedback last of all),
 *  so an older build that loads into Map<prUrl, WatchEntry> keeps the builder's feedback watch on revert. */
const persistRank = (e: WatchEntry): number => (wakesOn(e, 'feedback') ? 2 : 0) + (e.auto ? 0 : 1)

export function serializeWatches(entries: readonly WatchEntry[]): string {
  const ordered = [...entries].sort((a, b) => persistRank(a) - persistRank(b))
  return JSON.stringify(ordered, null, 2) + '\n'
}

/** Merge a colliding retargeted watch into the winner: union wakeOn + notifyGreen, keeping the feedback side's cursors. */
export function mergeWatchCollision(winner: WatchEntry, loser: WatchEntry): void {
  const winnerFb = wakesOn(winner, 'feedback')
  const loserFb = wakesOn(loser, 'feedback')
  const winnerGreen = wakesOn(winner, 'green')
  const winnerWasAuto = !!winner.auto
  const mergedWake = storedWakeOn(WAKE_ON_VALUES.filter(v => wakesOn(winner, v) || wakesOn(loser, v)))
  if (mergedWake) winner.wakeOn = mergedWake
  else delete winner.wakeOn
  if (!loser.auto) delete winner.auto
  if (loser.notifyGreen && !winner.notifyGreen) {
    winner.notifyGreen = true
    if (loser.greenAnnouncedSha && !winner.greenAnnouncedSha) winner.greenAnnouncedSha = loser.greenAnnouncedSha
  }
  if (!winnerGreen && loser.greenWokenSha && !winner.greenWokenSha) winner.greenWokenSha = loser.greenWokenSha
  if ((!winnerFb && loserFb) || (winnerWasAuto && !loser.auto && loserFb)) {
    Object.assign(winner, {
      lastCheckedAt: loser.lastCheckedAt, reviewCommentsSince: loser.reviewCommentsSince,
      issueCommentsSince: loser.issueCommentsSince, lastReviewCommentId: loser.lastReviewCommentId,
      lastIssueCommentId: loser.lastIssueCommentId, lastReviewId: loser.lastReviewId,
      lastHeadSha: loser.lastHeadSha, lastCheckStatus: loser.lastCheckStatus, lastConflict: loser.lastConflict,
    })
  }
}

export type GhUser = { login?: string }

export type GhReviewComment = {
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

export type GhReview = {
  id: number
  user?: GhUser | null
  state: string
  body?: string | null
  submitted_at: string
}

export type GhIssueComment = {
  id: number
  user?: GhUser | null
  body?: string | null
  created_at: string
  updated_at: string
  html_url: string
}

export type PRComment = {
  id: number
  user: string
  body: string
  path?: string
  line?: number
  createdAt: string
  url: string
  anchors: string[] // the anchors of the links GitHub gives it: its own, and its review's for an inline comment
}

export type PRReview = {
  id: number
  user: string
  state: string // APPROVED, CHANGES_REQUESTED, COMMENTED
  body: string
  createdAt: string
  anchors: string[]
}

export function maxId(items: ReadonlyArray<{ id?: number; [key: string]: unknown }> | null): number {
  if (!items || !Array.isArray(items) || items.length === 0) return 0
  return Math.max(...items.map(i => i.id ?? 0))
}

export const newestUpdate = (data: ReadonlyArray<{ updated_at: string }>): string | undefined =>
  data.reduce<string | undefined>((max, c) => max === undefined || c.updated_at > max ? c.updated_at : max, undefined)

/** Earliest cursor across watchers; returns '' (unbounded) if any watcher has an empty cursor. */
export function earliestSince(cursors: ReadonlyArray<string>): string {
  let min: string | undefined
  for (const s of cursors) {
    if (!s) return ''
    if (min === undefined || s < min) min = s
  }
  return min ?? ''
}

/**
 * Advance a comments-since cursor monotonically so a sibling watcher's older fetch never rewinds it.
 * When a paginated fetch hit the page cap, advance only to the last fetched item's created_at so an
 * earlier edited comment cannot push the cursor past unfetched items.
 */
export function advanceSince(
  current: string | undefined,
  fetched: ReadonlyArray<{ updated_at: string; created_at?: string }>,
  fallback: string,
  capped = false,
): string {
  const cur = current ?? fallback
  const candidate = capped ? fetched[fetched.length - 1]?.created_at : newestUpdate(fetched)
  return candidate && (!cur || candidate > cur) ? candidate : cur
}

/** Filter fetched comments to a watcher's own cursor (matching GitHub's whole-second ?since= semantics). */
export function filterSince<T extends { updated_at?: string; created_at?: string }>(items: readonly T[], since: string): T[] {
  if (!since) return [...items]
  const ms = Date.parse(since)
  if (Number.isNaN(ms)) return [...items]
  const floor = Math.floor(ms / 1000) * 1000
  return items.filter(c => {
    const t = Date.parse(c.updated_at ?? c.created_at ?? '')
    return Number.isNaN(t) || t >= floor
  })
}

/** Merge items into an id-keyed map and return how many new IDs were added. */
export function mergeById<T extends { id: number }>(into: Map<number, T>, items: readonly T[]): number {
  let added = 0
  for (const item of items) {
    if (!into.has(item.id)) added++
    into.set(item.id, item)
  }
  return added
}

export function selectNewReviewComments(data: ReadonlyArray<GhReviewComment>, lastId: number): PRComment[] {
  return data
    .filter(c => c.id > lastId)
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
}

// GitHub's /reviews endpoint ignores sort/direction and returns oldest-first, so take the
// whole page (max 100) and filter; never stop at the first old review.
export function selectNewReviews(data: ReadonlyArray<GhReview>, entry: { lastReviewId: number; lastCheckedAt: string }): PRReview[] {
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

export function selectNewIssueComments(data: ReadonlyArray<GhIssueComment>, lastId: number): PRComment[] {
  return data
    .filter(c => c.id > lastId)
    .map(c => ({
      id: c.id,
      user: c.user?.login ?? 'unknown',
      body: c.body ?? '',
      createdAt: c.created_at,
      url: c.html_url,
      anchors: [`issuecomment-${c.id}`],
    }))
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

export function formatFeedbackMessage(
  entry: { owner: string; repo: string; prNumber: number; prUrl: string },
  opts: { reviews: PRReview[]; comments: PRComment[]; ciChanged: boolean; checkResult: CheckResult | null; newConflict: boolean },
): string {
  const { reviews, comments, ciChanged, checkResult, newConflict } = opts
  const totalItems = comments.length + reviews.length + (ciChanged ? 1 : 0) + (newConflict ? 1 : 0)
  const parts: string[] = []
  parts.push(`[PR Feedback] **${entry.owner}/${entry.repo}#${entry.prNumber}** — ${totalItems} new item(s)`)
  parts.push('')

  for (const r of reviews) {
    const icon = r.state === 'APPROVED' ? '✅' : r.state === 'CHANGES_REQUESTED' ? '🔴' : '💬'
    parts.push(`${icon} **Review from @${r.user}** — ${r.state}`)
    if (r.body) parts.push(`> ${r.body.slice(0, 500)}`)
    parts.push('')
  }

  for (const c of comments) {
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
  const hasReviewFeedback = comments.length > 0 || reviews.length > 0
  if (hasReviewFeedback && ciChanged && checkResult?.status === 'failure') {
    parts.push('CI is failing. Categorize the review feedback into: **real bugs to fix**, **valid suggestions**, **false positives/noise**, **nits**. Then investigate and fix the CI failures. Lead with a TL;DR of what needs action.')
  } else if (ciChanged && checkResult?.status === 'failure') {
    parts.push('CI is failing. Investigate the failed checks, identify the root cause, and fix the issue.')
  } else if (hasReviewFeedback) {
    parts.push('Categorize the above into: **real bugs to fix**, **valid suggestions**, **false positives/noise**, **nits**. Lead with a TL;DR of what actually needs action.')
  }

  return fitToCap(parts, entry.prUrl)
}
