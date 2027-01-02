// Bounded, persisted log of recently merged PRs so Home's "Since you left" survives restarts.
import { readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from '../../infra/config.js'
import { atomicWriteFileSync } from '../../infra/util.js'
import { nowMs } from '../../shared/clock.js'
import { DAY_MS, KEEP_DAYS_DEFAULT } from '../../shared/day-files.js'
import { canonicalPr } from '../../shared/pr-url.js'
import { oneLine } from '../../shared/untrusted-text.js'

/** `threadIds` holds delivery targets (`'main'`, specialist name) or concrete chat thread IDs. */
export type MergedPrOutcome = { prNumber: number; title?: string; prUrl: string; threadIds: string[]; at: number }
/** `threadId` is a delivery target (`'main'`, specialist name) or concrete chat thread ID. */
export type MergedPrInput = { prUrl: string; title?: string; threadId?: string; at: number }

const MERGED_MAX = 50
const MERGED_KEEP_MS = KEEP_DAYS_DEFAULT * DAY_MS
const PERSIST_FILE = join(STATE_DIR, 'merged-prs.json')
const recentMerged: MergedPrOutcome[] = []
let loaded = false

function ensureLoaded(): boolean {
  if (!loaded) loadMergedPrs()
  return loaded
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

/** Loads persisted merged PRs from disk (ignores ENOENT and malformed entries; leaves `loaded` false on transient read errors). */
function loadMergedPrs(): void {
  recentMerged.length = 0
  const now = nowMs()
  const cutoff = now - MERGED_KEEP_MS
  try {
    const text = readFileSync(PERSIST_FILE, 'utf8')
    loaded = true
    const raw = JSON.parse(text)
    if (!Array.isArray(raw)) return
    for (const item of raw) {
      if (!item || typeof item.prUrl !== 'string' || !Number.isFinite(item.at) || item.at < cutoff) continue
      const pr = canonicalPr(item.prUrl)
      if (!pr) continue
      const threadIds = Array.isArray(item.threadIds) ? item.threadIds.filter((t: unknown): t is string => typeof t === 'string' && t.length > 0) : []
      const title = typeof item.title === 'string' ? oneLine(item.title, 160) || undefined : undefined
      mergeInto(pr, title, threadIds, item.at)
    }
    prune(now)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') loaded = true
    else process.stderr.write(`daemon: merged-prs: load failed: ${err}\n`)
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

/** Records a merged PR idempotently by canonical `prUrl`, keeping the earliest merge time and unioning watching targets. */
export function recordMergedPr(input: MergedPrInput): void {
  const now = nowMs()
  if (!Number.isFinite(input.at) || input.at < now - MERGED_KEEP_MS) return
  const pr = canonicalPr(input.prUrl)
  if (!pr) return
  const diskLoaded = ensureLoaded()
  const title = oneLine(input.title, 160) || undefined
  mergeInto(pr, title, input.threadId ? [input.threadId] : [], input.at)
  prune(now)
  if (diskLoaded) persist()
}

/** Returns cloned retained merged PRs in `(start, end]`, deduped by canonical `prUrl` (lazy-loads from disk on first access). */
export function listRecentMergedPrs(start: number, end: number, now: number = nowMs()): MergedPrOutcome[] {
  ensureLoaded()
  const cutoff = now - MERGED_KEEP_MS
  return recentMerged.filter(m => m.at >= cutoff && m.at > start && m.at <= end).map(m => ({ ...m, threadIds: [...m.threadIds] }))
}

/** Whether the PR at this canonical address is known to have merged. */
export function isMergedPr(prUrl: string): boolean {
  ensureLoaded()
  const cutoff = nowMs() - MERGED_KEEP_MS
  return recentMerged.some(m => m.prUrl === prUrl && m.at >= cutoff)
}

export function _resetMergedPrsForTesting(unload = false): void {
  recentMerged.length = 0
  loaded = !unload
  if (!unload) rmSync(PERSIST_FILE, { force: true })
}
