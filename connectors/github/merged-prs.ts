// Bounded, persisted log of recently merged PRs so Home's "Since you left" survives restarts.
import { readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from '../../infra/config.js'
import { atomicWriteFileSync } from '../../infra/util.js'
import { nowMs } from '../../shared/clock.js'
import { DAY_MS, KEEP_DAYS_DEFAULT } from '../../shared/day-files.js'
import { parsePrUrl, PR } from '../../shared/pr-url.js'

export type MergedPrOutcome = { prNumber: number; title?: string; prUrl: string; threadIds: string[]; at: number }
export type MergedPrInput = { prUrl: string; title?: string; threadId?: string; at: number }

const MERGED_MAX = 50
const MERGED_KEEP_MS = KEEP_DAYS_DEFAULT * DAY_MS
const PERSIST_FILE = join(STATE_DIR, 'merged-prs.json')
const recentMerged: MergedPrOutcome[] = []
let loaded = false

function ensureLoaded(): void {
  if (!loaded) loadMergedPrs()
}

function canonicalPr(raw: string): { prUrl: string; prNumber: number } | null {
  const normalized = raw.replace(/^http:\/\//i, 'https://').replace(/^https:\/\/github\.com\//i, 'https://github.com/')
  if (!PR.test(normalized)) return null
  const parsed = parsePrUrl(normalized)
  if (!parsed) return null
  return { prUrl: `https://github.com/${parsed.owner.toLowerCase()}/${parsed.repo.toLowerCase()}/pull/${parsed.prNumber}`, prNumber: parsed.prNumber }
}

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

function persist(): void {
  try {
    atomicWriteFileSync(PERSIST_FILE, JSON.stringify(recentMerged))
  } catch (err) {
    process.stderr.write(`daemon: merged-prs: persist failed: ${err}\n`)
  }
}

/** Loads persisted merged PRs from disk (ignores ENOENT and malformed entries). */
export function loadMergedPrs(): void {
  loaded = true
  recentMerged.length = 0
  try {
    const raw = JSON.parse(readFileSync(PERSIST_FILE, 'utf8'))
    if (!Array.isArray(raw)) return
    for (const item of raw) {
      if (!item || typeof item.prUrl !== 'string' || !Number.isFinite(item.at)) continue
      const pr = canonicalPr(item.prUrl)
      if (!pr) continue
      const threadIds = Array.isArray(item.threadIds) ? [...new Set<string>(item.threadIds.filter((t: unknown): t is string => typeof t === 'string' && t.length > 0))] : []
      mergeInto(pr, typeof item.title === 'string' && item.title ? item.title : undefined, threadIds, item.at)
    }
    prune(nowMs())
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      process.stderr.write(`daemon: merged-prs: load failed: ${err}\n`)
    }
  }
}

function mergeInto(pr: { prUrl: string; prNumber: number }, title: string | undefined, threadIds: readonly string[], at: number): void {
  const existing = recentMerged.find(m => m.prUrl === pr.prUrl)
  if (existing) {
    if (at < existing.at) existing.at = at
    if (!existing.title && title) existing.title = title
    for (const tid of threadIds) if (tid && !existing.threadIds.includes(tid)) existing.threadIds.push(tid)
  } else {
    recentMerged.push({ prUrl: pr.prUrl, prNumber: pr.prNumber, ...(title && { title }), threadIds: [...new Set(threadIds.filter(Boolean))], at })
  }
}

/** Records a merged PR idempotently by canonical `prUrl`, keeping the earliest merge time and unioning watching threads. */
export function recordMergedPr(input: MergedPrInput): void {
  if (!Number.isFinite(input.at)) return
  const pr = canonicalPr(input.prUrl)
  if (!pr) return
  ensureLoaded()
  mergeInto(pr, input.title || undefined, input.threadId ? [input.threadId] : [], input.at)
  prune(nowMs())
  persist()
}

/** Pure read of retained merged PRs in `(start, end]`, deduped by canonical `prUrl`. */
export function listRecentMergedPrs(start: number, end: number): MergedPrOutcome[] {
  ensureLoaded()
  const cutoff = nowMs() - MERGED_KEEP_MS
  return recentMerged.filter(m => m.at >= cutoff && m.at > start && m.at <= end)
}

export function _resetMergedPrsForTesting(unload = false): void {
  recentMerged.length = 0
  loaded = !unload
  if (!unload) rmSync(PERSIST_FILE, { force: true })
}
