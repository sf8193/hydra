// Bounded in-memory log of recently merged PRs so Home's "Since you left" can surface them.
import { nowMs } from '../../shared/clock.js'
import { DAY_MS } from '../../shared/day-files.js'

export type MergedPrOutcome = { prNumber: number; repo: string; title?: string; prUrl: string; threadId?: string; at: number }

const MERGED_MAX = 50
const MERGED_KEEP_MS = DAY_MS
const recentMerged: MergedPrOutcome[] = []

function prune(now: number): void {
  const cutoff = now - MERGED_KEEP_MS
  for (let i = recentMerged.length - 1; i >= 0; i--) {
    if (recentMerged[i]!.at < cutoff) recentMerged.splice(i, 1)
  }
  if (recentMerged.length > MERGED_MAX) {
    recentMerged.sort((a, b) => a.at - b.at)
    recentMerged.splice(0, recentMerged.length - MERGED_MAX)
  }
}

/** Records a merged PR idempotently by `prUrl`, keeping the earliest merge time and filling missing metadata. */
export function recordMergedPr(pr: MergedPrOutcome): void {
  const existing = recentMerged.find(m => m.prUrl === pr.prUrl)
  if (existing) {
    if (pr.at < existing.at) existing.at = pr.at
    if (!existing.title && pr.title) existing.title = pr.title
    if (!existing.threadId && pr.threadId) existing.threadId = pr.threadId
  } else {
    recentMerged.push({ ...pr })
  }
  prune(nowMs())
}

export function listRecentMergedPrs(start: number, end: number): MergedPrOutcome[] {
  prune(nowMs())
  return recentMerged.filter(m => m.at > start && m.at <= end)
}

export function _resetMergedPrsForTesting(): void {
  recentMerged.length = 0
}
