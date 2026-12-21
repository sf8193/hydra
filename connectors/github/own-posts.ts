// A session's own posts on GitHub, so the PR watch that delivers to it does not send them back. Sessions post as the
// account hydra's gh token is logged in as, and so does the operator by hand: the account alone cannot tell them apart.
// The hydra mod reports each tool call that posts (a comment, a review, a reply) twice (report_github_post): as it
// starts, naming the PRs it is on, and as it ends, with what its output says it posted.
// - A link to an item (`…/pull/12#issuecomment-7`) says exactly what the session posted, when GitHub made the item
//   after the call started (a link to an older item is something the call printed, not posted).
// - A call that can post without printing a link (`gh pr review`) is judged by time: what the account wrote, on a PR it
//   named, in the last minute of the call.
// - While a call is still running, a watch of a PR it named (any, if it named none) does not decide: it reads those
//   items again next poll.
// Kept by the target the watches deliver to, so a successor in the same thread or specialist keeps them; in memory only,
// so after a restart an own post the next poll reads is delivered, as before.
import type { PrRef } from './gh-api.js'
import { nowMs } from '../../shared/clock.js'

type OwnPost = {
  since: number
  until?: number              // absent: the call is still running
  prs: PrRef[]                // the PRs it named
  numbers: number[]           // PRs it named by number alone (`gh pr comment 12`: the checkout's repository)
  anchors: Set<string>        // the items its output linked to (issuecomment-7, discussion_r8, pullrequestreview-9)
  unlinked: boolean           // it can post without printing a link: judged by time
}

/** One report of a call, as report_github_post carries it. */
export type PostReport = { done: boolean; prs: PrRef[]; numbers: number[]; anchors: string[]; unlinked: boolean }

/** What a watch makes of an item: the target's own post, one it cannot judge until a running call ends, or neither. */
export type Whose = 'own' | 'pending' | 'other'
export type PostedItem = { user: string; createdAt: string; anchors: readonly string[] }

const posts = new Map<string, OwnPost[]>()
// GitHub stamps whole seconds by its own clock, and the call's end is when its report reached the daemon: five
// seconds each side covers both and a small clock skew.
const SLACK_MS = 5_000
// Judged by time, only the call's last minute counts: a long compound command (`gh pr review … && gh pr checks
// --watch`) must not hide what the operator writes meanwhile.
const UNLINKED_SPAN_MS = 60_000
const RUNNING_MAX_MS = 15 * 60 * 1000    // a start whose end never came (the session died) stops holding items back
const KEEP_MS = 24 * 60 * 60 * 1000

const samePr = (a: PrRef, b: PrRef) =>
  a.prNumber === b.prNumber && a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase()
const names = (p: OwnPost, pr: PrRef) => p.prs.some(q => samePr(q, pr)) || p.numbers.includes(pr.prNumber)
const namesNone = (p: OwnPost) => p.prs.length === 0 && p.numbers.length === 0
const live = (p: OwnPost, now: number) => p.until === undefined ? p.since > now - RUNNING_MAX_MS : p.until > now - KEEP_MS

/** One report of `target`'s call that started at `since`: its start, or (`done`) its end. */
export function recordOwnPost(target: string, since: number, report: PostReport): void {
  const now = nowMs()
  const kept = (posts.get(target) ?? []).filter(p => live(p, now))
  let post = kept.find(p => p.since === since)
  if (!post) kept.push(post = { since: Math.min(since, now), prs: [], numbers: [], anchors: new Set(), unlinked: false })
  for (const pr of report.prs) if (!post.prs.some(p => samePr(p, pr))) post.prs.push({ owner: pr.owner, repo: pr.repo, prNumber: pr.prNumber })
  for (const n of report.numbers) if (!post.numbers.includes(n)) post.numbers.push(n)
  for (const a of report.anchors) post.anchors.add(a)
  post.unlinked ||= report.unlinked
  if (report.done) post.until = now
  posts.set(target, kept)
}

/** The watches a target hands on keep its posts. */
export function carryOwnPosts(from: string, to: string): void {
  const carried = posts.get(from)
  if (!carried || from === to) return
  posts.set(to, [...posts.get(to) ?? [], ...carried])
  posts.delete(from)
}

/** A target whose watches all ended: its posts can no longer hide anything. */
export const forgetOwnPosts = (target: string): void => { posts.delete(target) }

/**
 * Whose each item on a watch of `pr` that delivers to `target` is. With no post that bears on that PR, or no known gh
 * account, every item is another's: delivered, as before.
 */
export async function ownPostsOn(target: string, pr: PrRef, login: () => Promise<string | undefined>): Promise<(item: PostedItem) => Whose> {
  const now = nowMs()
  const mine = (posts.get(target) ?? []).filter(p => live(p, now) &&
    (p.until === undefined ? namesNone(p) || names(p, pr) : p.anchors.size > 0 || (p.unlinked && names(p, pr))))
  if (mine.length === 0) return () => 'other'
  const account = (await login())?.toLowerCase()
  if (!account) return () => 'other'
  return item => {
    if (item.user.toLowerCase() !== account) return 'other'
    const at = Date.parse(item.createdAt)
    let whose: Whose = 'other'
    for (const p of mine) {
      if (at < p.since - SLACK_MS) continue
      if (p.until === undefined) return 'pending'
      const linked = item.anchors.some(a => p.anchors.has(a))
      const timed = p.unlinked && names(p, pr) && at >= p.until - UNLINKED_SPAN_MS - SLACK_MS && at <= p.until + SLACK_MS
      if (linked || timed) whose = 'own'
    }
    return whose
  }
}

export function _resetOwnPostsForTesting(): void { posts.clear() }
