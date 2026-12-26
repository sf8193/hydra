import type { CheckStatusType } from '../../shared/board-links.js'
import { DEFAULT_WAKE_ON, WAKE_ON_VALUES, type WakeEvent } from '../../shared/constants.js'

// CI check-status rollup, merge-conflict tracking, and wake/green-CI rules for PR watches.
// Kept separate from connectors/github/pr-watch.ts so state transitions and formatting stay small and directly testable.

export type { CheckStatusType }
export { DEFAULT_WAKE_ON, WAKE_ON_VALUES, type WakeEvent }


const WAKE_LABELS: Record<WakeEvent, string> = {
  feedback: 'review feedback',
  green: 'green',
  close: 'merge or close',
}

export type GhCheckRun = {
  name: string
  status: string
  conclusion: string | null
  html_url: string
}

export type GhCheckRunsResponse = { check_runs?: GhCheckRun[] }

export type GhCommitStatus = {
  context: string
  state: string
  target_url?: string | null
}

export type GhCombinedStatusResponse = { statuses?: GhCommitStatus[] }

export type CheckResult = {
  headSha: string
  status: CheckStatusType
  failed: Array<{ name: string; conclusion: string; url: string }>
  total: number // check runs + commit statuses on headSha
}

/**
 * Validate and normalize `wake_on`: rejects empty arrays and unknown values, deduplicates in canonical order.
 * Returns `undefined` when `raw` is omitted (caller keeps default or existing list).
 */
export function parseWakeOn(raw: readonly unknown[] | undefined): WakeEvent[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`wake_on must be a non-empty list of: ${WAKE_ON_VALUES.join(', ')}`)
  }
  const seen = new Set<WakeEvent>()
  for (const item of raw) {
    if (typeof item !== 'string' || !(WAKE_ON_VALUES as readonly string[]).includes(item)) {
      throw new Error(`invalid wake_on value ${JSON.stringify(item)} — expected one of: ${WAKE_ON_VALUES.join(', ')}`)
    }
    seen.add(item as WakeEvent)
  }
  return WAKE_ON_VALUES.filter(v => seen.has(v))
}

/** Stored form on WatchEntry: omitted when equal to the default ['feedback', 'close'], so default watches stay identical to older builds. */
export function storedWakeOn(list: readonly WakeEvent[]): WakeEvent[] | undefined {
  return list.length === DEFAULT_WAKE_ON.length && DEFAULT_WAKE_ON.every((v, i) => list[i] === v) ? undefined : [...list]
}

export function effectiveWakeOn(entry: { wakeOn?: readonly WakeEvent[] }): readonly WakeEvent[] {
  return entry.wakeOn && entry.wakeOn.length > 0 ? entry.wakeOn : DEFAULT_WAKE_ON
}

export function wakesOn(entry: { wakeOn?: readonly WakeEvent[] }, event: WakeEvent): boolean {
  return effectiveWakeOn(entry).includes(event)
}

/** Human-readable summary of what will and will not wake the session, guarding against accidentally dropping review feedback. */
export function formatWakeSummary(list: readonly WakeEvent[]): string {
  const on = WAKE_ON_VALUES.filter(e => list.includes(e)).map(e => WAKE_LABELS[e])
  const off = WAKE_ON_VALUES.filter(e => !list.includes(e)).map(e => WAKE_LABELS[e])
  return off.length > 0
    ? `wakes you on: ${on.join(', ')}. Not on: ${off.join(', ')}.`
    : `wakes you on: ${on.join(', ')}.`
}

// GitHub computes `mergeable` lazily: null right after a push, so keep the last value then.
export function conflictChange(last: boolean | undefined, mergeable: boolean | null | undefined) {
  const conflict = typeof mergeable === 'boolean' ? !mergeable : !!last
  return { conflict, newConflict: conflict && !last }
}

/** A check run's conclusions that mean it failed. */
export const FAILED_CONCLUSIONS: ReadonlySet<string> = new Set(['failure', 'cancelled', 'timed_out', 'startup_failure', 'action_required'])

/**
 * Roll up GitHub check-runs and combined commit statuses for a single head SHA.
 * Green (`status: 'success'`) means:
 * - both endpoints returned data (null from either holds state to avoid false greens),
 * - at least one check run or commit status exists on the head (0 checks → `'unknown'`, never green),
 * - every check run is `completed` and no commit status is `pending`,
 * - none failed (`failure`, `cancelled`, `timed_out`, `startup_failure`, `action_required` for check runs; `failure`, `error` for commit statuses).
 * Completed `skipped`, `neutral`, and `stale` check runs do not fail, so they count toward green; drafts are evaluated identically to ready PRs.
 */
export function summarizeCheckStatus(
  headSha: string,
  checks: GhCheckRunsResponse | null,
  combinedStatus: GhCombinedStatusResponse | null,
  prUrl: string,
): CheckResult | null {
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
      if (r.conclusion && FAILED_CONCLUSIONS.has(r.conclusion)) {
        failed.push({ name: r.name, conclusion: r.conclusion, url: r.html_url })
      }
    }
  }

  if (combinedStatus?.statuses) {
    const statuses = combinedStatus.statuses
    if (statuses.length >= 100) {
      process.stderr.write(`daemon: pr-watch: ${prUrl} hit 100 commit statuses — some may be missed\n`)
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

export function shouldNotifyCiChange(
  lastStatus: CheckStatusType, lastSha: string,
  newStatus: CheckStatusType, newSha: string,
): boolean {
  // Failures only — a success/pending flip is not worth a codex turn (each
  // delivery is a full context-window turn for codex; success is silent).
  if (newStatus !== 'failure') return false
  return newStatus !== lastStatus || newSha !== lastSha
}

// Level-checked against greenAnnouncedSha rather than edge-checked against
// lastCheckStatus, so opting in while the PR is already green posts once on the
// next poll. null = the CI fetch failed (or was partial): hold, never post from missing data.
export function shouldNotifyGreen(
  entry: { notifyGreen?: boolean; greenAnnouncedSha?: string },
  check: { status: CheckStatusType; headSha: string } | null,
): boolean {
  if (!entry.notifyGreen || !check) return false
  if (check.status !== 'success' || !check.headSha) return false
  return entry.greenAnnouncedSha !== check.headSha
}

// Level-checked against greenWokenSha (independent of notifyGreen's chat post), so a watch
// with `wake_on` including 'green' wakes once per green head (including one already green at opt-in) and survives restarts.
export function shouldWakeGreen(
  entry: { wakeOn?: readonly WakeEvent[]; greenWokenSha?: string },
  check: { status: CheckStatusType; headSha: string } | null,
): boolean {
  if (!wakesOn(entry, 'green') || !check) return false
  if (check.status !== 'success' || !check.headSha) return false
  return entry.greenWokenSha !== check.headSha
}

export function formatGreenNotice(
  entry: { prNumber: number; prUrl: string; title?: string },
  check: { headSha: string; total: number },
): string {
  const title = entry.title ? ` ${entry.title.replace(/[[\]\\]/g, '')}` : ''
  return `✅ CI green · [#${entry.prNumber}${title}](${entry.prUrl}) · \`${check.headSha.slice(0, 7)}\` · ${check.total} check${check.total !== 1 ? 's' : ''} passed`
}

export function formatGreenWake(
  entry: { owner: string; repo: string; prNumber: number; prUrl: string; title?: string },
  check: { headSha: string; total: number },
): string {
  const title = entry.title ? ` (${entry.title})` : ''
  return `[PR Watch] CI is green on ${entry.owner}/${entry.repo}#${entry.prNumber}${title} at \`${check.headSha.slice(0, 7)}\` (${check.total} check${check.total !== 1 ? 's' : ''} passed, ${entry.prUrl}).`
}
