// Which dead sessions boot recovery and `recover all` revive when several point at the same work: one per PR or ticket.
import { registry, type SessionInfo } from '../sessions/registry.js'
import { occupancy } from '../sessions/session-reachability.js'
import { occupied } from '../sessions/occupancy.js'
import { retargetWatches } from '../connectors/github/pr-watch.js'
import { moveKept } from './thread-kept.js'
import { parsePrUrl } from '../shared/pr-url.js'
import { hosts } from '../infra/host/pool.js'

// A PR URL the session posted into its own thread. extractArtifactLinks matches ANY github
// pull URL in a reply (authored or merely referenced), so this is a shared-PR signal, not
// proof of authorship — see workKey's coarseness note.
function prKeyFromArtifacts(info: Partial<Pick<SessionInfo, 'artifacts'>>): string | null {
  for (const url of info.artifacts ?? []) {
    const pr = parsePrUrl(url)
    if (pr) return `pr:${pr.owner}/${pr.repo}#${pr.prNumber}`
  }
  return null
}

// Ticket key only when the token LEADS the topic/description — the house convention
// ("BANK-1750 fix …"). Anchoring to the start (vs a loose \b…\b anywhere) stops the
// common case: a standards token buried mid-text ("fix the UTF-8 bug") no longer keys.
// It does NOT catch a topic that *leads* with such a token ("SHA-256 checksum work" →
// ticket:SHA-256) — that remains the accepted ticket-dedup coarseness documented on
// workKey (bounded, surfaced in the recovery summary, manually recoverable).
// Tradeoff (accepted): the leading anchor also FALSE-NEGATIVES a mid-text ticket
// ("Fix login — BANK-1750" → no key), so it won't dedup against a sibling that DOES lead
// with it — both survive. That's the safe direction (fail toward keeping both sessions,
// which are lossless anyway) vs. the false-positive collapse a loose match would cause.
function ticketKey(info: Partial<Pick<SessionInfo, 'topic' | 'description'>>): string | null {
  for (const field of [info.topic, info.description]) {
    const m = field?.trim().match(/^[A-Z]{2,}-\d+\b/)
    if (m) return `ticket:${m[0]}`
  }
  return null
}

// Dedup dead sessions by shared work, not per-thread: two dead threads can point at the same
// PR/ticket, and a naive per-thread respawn puts two live sessions on one PR (has bitten
// before). Key precedence: a PR URL the session posted → its leading ticket; null = unique.
// Both keys are coarse heuristics, NOT ownership proofs — a posted PR URL may be one the
// session only referenced (a reviewer posting the author's PR), and a ticket token can be
// shared by stacked PRs — so two distinct sessions can collapse and one won't auto-revive.
// Acceptable because the collapse is LOSSLESS: the loser is never killed — its record,
// worktree/branch, and watches are preserved and surfaced in the summary for manual recovery.
// PR WATCHES are excluded as a key for the same reason writ larger (an even broader,
// non-owning signal: a session watches PRs it never touched). Exported for unit testing.
export function workKey(info: Partial<Pick<SessionInfo, 'artifacts' | 'topic' | 'description'>>): string | null {
  return prKeyFromArtifacts(info) ?? ticketKey(info)
}

// A deduped-away session is never revived and never killed — its worktree/branch just
// lingers. If it holds unpushed commits, fold the count into the skip reason so the
// operator doesn't `kill` it and discard unmerged work unaware.
async function skipReason(info: SessionInfo, base: string): Promise<string> {
  if (info.worktree) {
    const { branch } = info.worktree
    try {
      const n = await hosts.of(info).worktree({ kind: 'unpushed', repo: info.worktree.repo, branch })
      if (n > 0) return `${base} — ⚠️ ${n} unpushed commit(s) on ${branch}, inspect before kill`
      if (n < 0) return `${base} — ⚠️ couldn't verify unpushed commits on ${branch} (transient git error), inspect before kill`
    } catch (err) {
      // the unpushed check already maps expected git failures to -1 (handled above), so a throw
      // here is truly unexpected (OOM, TypeError, …) — log it rather than swallow, but keep the
      // fall-through to the base reason (an unpushed-commit annotation is best-effort).
      process.stderr.write(`daemon: recover: skipReason unpushed-commit check errored for ${branch}: ${err instanceof Error ? err.message : err}\n`)
    }
  }
  return base
}

// Shared dedup for BOTH auto-recovery and manual `recover all`: collapse candidates to
// one session per real work-key (PR/ticket), so a batch never puts two sessions on one
// PR. Reserves keys owned by ALREADY-LIVE sessions (tmux-alive). Watches
// of a skipped session are retargeted to the surviving owner's thread, live or not, so PR
// feedback never revives a thread whose work another session does. Null work-key → always
// unique (no shared identity to collapse).
export async function dedupForRecovery(candidates: SessionInfo[]): Promise<{
  unique: SessionInfo[]
  skipped: Array<{ info: SessionInfo; reason: string }>
}> {
  // Reserve keys owned by occupied sessions that are NOT themselves being recovered,
  // or a candidate would reserve its own key and skip itself ("already live as <its own name>").
  const candidateIds = new Set(candidates.map(c => c.sessionId))
  const liveKeys = new Map<string, SessionInfo>()  // workKey → live owner (a real competitor, not a candidate)
  for (const info of registry.values()) {
    if (info.sessionType === 'thread_guest' || !occupied(occupancy(info))) continue
    if (candidateIds.has(info.sessionId)) continue
    const key = workKey(info)
    if (key && !liveKeys.has(key)) liveKeys.set(key, info)
  }

  // No permanent "duplicate" marking needed: work-keys (posted PR / leading ticket) are
  // stable per record, so a loser skipped this boot re-collapses against the same winner
  // next boot (byKey if the winner is also dead, liveKeys if it's alive), and correctly
  // becomes recoverable once no competitor remains.
  const byKey = new Map<string, SessionInfo>()
  const unique: SessionInfo[] = []
  const skipped: Array<{ info: SessionInfo; reason: string }> = []
  for (const info of [...candidates].sort((a, b) => b.lastActive - a.lastActive)) {
    const key = workKey(info)
    if (!key) { unique.push(info); continue }
    const liveOwner = liveKeys.get(key)
    if (liveOwner) {
      retargetWatches(info, liveOwner)
      moveKept(info.threadId, liveOwner.threadId, info.tmuxName)
      skipped.push({ info, reason: await skipReason(info, `already live as ${liveOwner.tmuxName} (${key})`) })
      continue
    }
    const winner = byKey.get(key)
    if (winner) {
      retargetWatches(info, winner)
      moveKept(info.threadId, winner.threadId, info.tmuxName)
      skipped.push({ info, reason: await skipReason(info, `same work as ${winner.tmuxName} (${key})`) })
      continue
    }
    byKey.set(key, info)
    unique.push(info)
  }
  return { unique, skipped }
}
