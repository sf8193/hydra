import { existsSync } from 'fs'
import { safeSend } from '../../infra/util.js'
import { hosts } from '../../infra/host/pool.js'
import { hasSession } from '../../infra/host/session-presence.js'
import { occupancy } from '../../sessions/session-reachability.js'
import { markDead, ownerHoldsOf, ownerWaitsOf, registry } from '../../sessions/registry.js'
import { notifyParentOfEnd } from '../parent-notice.js'
import type { SessionConversation, SessionInfo, SessionWorktree, SpawnOpts, SpawnResult } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import type { SessionLabel } from '../../shared/constants.js'
import { refreshSessionVisual } from '../../sessions/anchor-state.js'
import { classifyResumeFailure, type ExitMarker } from '../../sessions/resume-health.js'
import { killSession } from './kill.js'
import { doSpawnSession } from './spawn.js'
import { buildResumedNotice, withDoneNotice } from '../../shared/prompts/session.js'
import { withHoldsNotice } from '../../shared/holds.js'
import { withWaitsNotice } from '../../shared/waits.js'
import { nowDate, nowMs } from '../../shared/clock.js'
export { RECOVERY_REVERIFY_GUARD } from '../../shared/prompts/session.js'

// ---------------------------------------------------------------------------
// Recovery primitives — shared by resume/respawn commands and recover cascade
// ---------------------------------------------------------------------------

export const HEALTH_TIMEOUT_MS = 30_000

export function waitForBridge(sessionId: string, timeoutMs: number): Promise<boolean> {
  return new Promise(resolve => {
    if (transport.has(sessionId)) { resolve(true); return }
    const interval = setInterval(() => {
      if (transport.has(sessionId)) {
        clearInterval(interval)
        clearTimeout(timer)
        resolve(true)
      }
    }, 1_000)
    const timer = setTimeout(() => {
      clearInterval(interval)
      resolve(false)
    }, timeoutMs)
  })
}

/** Whether the session's spawn wrapper wrote its exit file, asked on the disk it is on. */
async function exitMarkerOf(info: SessionInfo): Promise<ExitMarker> {
  if (!info.exitFilePath) return 'unconfigured'
  const host = hosts.of(info)
  if (host === hosts.local) return existsSync(info.exitFilePath) ? 'present' : 'absent'
  const unknown = (why: string): ExitMarker => {
    process.stderr.write(`daemon: resume ${info.tmuxName}: exit-file check failed (${why})\n`)
    return 'unknown'
  }
  try {
    const r = await host.pull({ kind: 'diagnostics', sessionId: info.sessionId, exitFilePath: info.exitFilePath })
    return !r.ok ? unknown(r.reason) : r.exitFileExists ? 'present' : 'absent'
  } catch (err) { return unknown(err instanceof Error ? err.message : String(err)) }
}

/** A resume that started. `bridge`: absent when it connected; 'orphan' when it runs unconnected; 'unknown' when its host could not say whether it runs. */
export type Resumed = SpawnResult & { bridge?: 'orphan' | 'unknown' }

export async function tryResume(dead: {
  reuseName?: string
  /** A specialist's name, claimed rather than picked. */
  name?: string
  /** The specialist it acts for (its id): carried so the resumed session is restricted as it was. */
  specialist?: string
  /** The conversation it is the own session of: carried so the resumed session keeps that identity. */
  conversation?: SessionConversation
  topic: string
  threadId: string
  claudeSessionId?: string
  threadUrl?: string
  model?: string
  label?: SessionLabel
  worktree?: SessionWorktree
  // Set only when the worktree is on disk (reviveThread's resolveWorktree checks, and reattaches a missing one), so
  // adopting the branch is safe.
  preserveWorktree?: boolean
  /** What the resumed session keeps off the one it continues, whose record may already be gone (an orphan torn down). */
  carryOver?: SpawnOpts['carryOver']
  /** The resumed session ends when quiet (a specialist's `idle`): told it may post `[done]`, and recorded so. */
  ephemeral?: boolean
  idleTtlMs?: number
  phaseBudgetMs?: number
  /** A relaunch for the tools: no spawn line or title change, and no restart notice (it is told its new id on its next message). */
  quiet?: boolean
}): Promise<Resumed | null> {
  if (!dead.claudeSessionId) return null
  try {
    const result = await doSpawnSession(dead.topic, undefined, undefined, {
      existingThreadId: dead.threadId,
      reuseName: dead.reuseName,
      ...(dead.name && { name: dead.name }),
      ...(dead.specialist && { specialist: dead.specialist }),
      ...(dead.conversation && { conversation: dead.conversation }),
      resumeFrom: dead.claudeSessionId,
      model: dead.model,
      label: dead.label,
      preserveWorktree: dead.preserveWorktree,
      reuseWorktree: dead.preserveWorktree ? dead.worktree : undefined,
      ...(dead.carryOver && { carryOver: dead.carryOver }),
      ...(dead.ephemeral && { ephemeral: true, idleTtlMs: dead.idleTtlMs }),
      ...(dead.phaseBudgetMs && { phaseBudgetMs: dead.phaseBudgetMs }),
      ...(dead.quiet && { quiet: true }),
    })

    // Queue the recovery notification before checking bridge health — sendOrQueue
    // delivers immediately if connected, queues for later if not. The orphan path
    // needs it most: when the bridge eventually connects, the session learns it
    // was recovered.
    const resumed = registry.get(result.sessionId)
    const resumedHolds = resumed ? ownerHoldsOf(resumed) : undefined
    const resumedWaits = resumed && ownerWaitsOf(resumed)
    if (!dead.quiet) transport.sendOrQueue(result.sessionId, {
      type: 'notification',
      content: withWaitsNotice(withHoldsNotice(withDoneNotice(buildResumedNotice({ sessionId: result.sessionId, threadId: dead.threadId }), dead.ephemeral), resumedHolds), resumedWaits, nowMs()),
      meta: { chat_id: dead.threadId, message_id: '', user: 'system', user_id: 'system', ts: nowDate().toISOString() },
    })
    else if (resumed && (resumedHolds?.length || resumedWaits?.length)) { resumed.holdsUntold = true; registry.persist() }

    const ok = await waitForBridge(result.sessionId, HEALTH_TIMEOUT_MS)
    if (!ok) {
      const info = registry.get(result.sessionId)
      if (!info) return null

      const verdict = classifyResumeFailure({
        exitMarker: await exitMarkerOf(info),
        tmuxAlive: hasSession(info),
      })

      if (verdict === 'kill') {
        if (!info.exitFilePath) process.stderr.write(`daemon: resume ${info.tmuxName}: exit file path not configured (pipe-pane failed at spawn) — cannot distinguish orphan from dead, defaulting to kill\n`)
        // Preserve the reused worktree on failure so the caller's fork/respawn
        // fallback tiers can still adopt it (they pass the same descriptor
        // explicitly, since this kill deletes the record).
        await killSession(info, 'resume health check failed', { ended: 'died from crash', skipWorktreeDestroy: true, keepWatches: true, ...(dead.quiet && { silent: true }) }).catch(() => {})
        return null
      }

      // Its host stopped answering: whether it runs is not known. It is left as it is (a kill could end a live session, and null would have the
      // next tier start a second one); when the host answers again, its death check decides (app/host-fleet.ts reconcileReturned).
      if (verdict === 'unknown') {
        process.stderr.write(`daemon: resume ${info.tmuxName}: bridge timeout and host ${hosts.nameOf(info)} cannot say whether it exited — left as is until the host answers\n`)
        return { ...result, bridge: 'unknown' }
      }

      // Orphan: Claude is running with restored context but the bridge hasn't
      // connected. Preserve the session — killing it discards recovered context,
      // and returning null would cascade to a tier that spawns a duplicate.
      // The periodic orphan detector (app/session-health.ts) will monitor it from here.
      process.stderr.write(`daemon: resume ${info.tmuxName}: bridge timeout but tmux alive — preserving as orphan${info.channelNote ? ` (${info.channelNote})` : ''}\n`)

      // One-shot recheck: the periodic detector runs every 5 minutes, so a
      // session that dies right after this check could go undetected for a full
      // cycle. This closes the gap by re-evaluating 30s later.
      const recheckSessionId = result.sessionId
      setTimeout(() => {
        const s = registry.get(recheckSessionId)
        if (!s || s.deadAt) return
        if (occupancy(s) === 'dead') {
          process.stderr.write(`daemon: resume recheck: ${s.tmuxName} died after orphan classification — marking dead\n`)
          if (markDead(s, 'died from crash')) notifyParentOfEnd(s, 'died from crash', 'died after orphan classification')
          void safeSend(s.threadId, `💀 **${s.tmuxName}** died. Use \`resume\` to restore context or \`respawn\` for a fresh start.`)
          refreshSessionVisual(s.threadId, { state: 'crashed' })
        }
      }, 30_000)

      return { ...result, bridge: 'orphan' }
    }
    return result
  } catch (err) {
    process.stderr.write(`daemon: tryResume: doSpawnSession failed for ${dead.threadId}: ${err}\n`)
    return null
  }
}

export async function tryRespawn(
  threadId: string,
  topic: string,
  resurrectFrom?: string,
  model?: string,
  extraOpts?: Partial<SpawnOpts>,
): Promise<SpawnResult | null> {
  return doSpawnSession(topic, undefined, undefined, {
    ...extraOpts,
    existingThreadId: threadId,
    resurrectFrom,
    // Respawn continuity: keep the dead session's model if we have one,
    // else fall back to the template's model (extraOpts), else the default.
    model: model ?? extraOpts?.model,
  })
}
