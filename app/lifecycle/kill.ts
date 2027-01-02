import { gateway } from '../../infra/config.js'
import { formatSpawnLine, safeSend } from '../../infra/util.js'
import { cleanLaunchFilesOf, hosts } from '../../infra/host/pool.js'
import { hasSession } from '../../infra/host/session-presence.js'
import { occupancy } from '../../sessions/session-reachability.js'
import { nameHeldByAnother } from '../../sessions/occupancy.js'
import { markDead, registry, sessionItemsOf, threadRegistry } from '../../sessions/registry.js'
import type { SessionInfo } from '../../sessions/registry.js'
import { notifyParentOfEnd, type SessionEnd } from '../parent-notice.js'
import { transport } from '../../sessions/bridge-transport.js'
import { clearPhaseBudget } from '../../sessions/phase-budget.js'
import { clearIdleLimit } from '../../sessions/idle-limit.js'
import { emojiOf, refreshSessionVisual } from '../../sessions/anchor-state.js'
import { unwatchBySession } from '../../connectors/github/pr-watch.js'
import { emit } from '../../infra/event-bus.js'
import { clearInterceptsForSession } from '../pane-probe.js'
import { unstoppedPaneAtKill } from '../unstopped-pane.js'
import { sessionsNaming, worktreeSuccession } from '../session-worktrees.js'
import { runKillHook } from '../../infra/hooks.js'
import { nowMs } from '../../shared/clock.js'
import { withdrawItems } from '../../sessions/items.js'
import { killsInProgress } from '../../sessions/kills.js'
import { dropWaits } from '../../sessions/waits.js'
import { formatWithdrawnItemsNote, openItems, type WithdrawnItem } from '../../shared/items.js'

// ---------------------------------------------------------------------------
// Kill guard
// ---------------------------------------------------------------------------

export { killsInProgress }

/**
 * Resolves once the session's kill has finished (true), or false if it is still running after `capMs`. A session being killed
 * still reads as connected until its engine stops, so a caller that must not hand it anything new waits here first.
 */
export async function untilKilled(sessionId: string, capMs = killTiming.untilKilledMs, pollMs = 100): Promise<boolean> {
  const until = nowMs() + capMs
  while (killsInProgress.has(sessionId)) {
    if (nowMs() >= until) return false
    await new Promise(r => setTimeout(r, pollMs))
  }
  return true
}

/** `deliberate`: the operator or a parent ended it (a kill), as opposed to a crash, a handoff, a respawn or a resumable idle end: what ends on purpose takes its watches and subscriptions with it. */
export function emitSessionDeath(info: SessionInfo, deliberate = false): void {
  emit('session:death', {
    deliberate,
    sessionId: info.sessionId,
    threadId: info.threadId,
    wasOwner: info.sessionType !== 'thread_guest',
    tmuxName: info.tmuxName,
    ...(info.conversation && { conversation: info.conversation }),
  })
}

/**
 * The one step that replaces a session whose kill deleted its record (a handoff, a revive): run the start, and if it fails
 * (throws, or returns nothing) put the old record back as dead, so `respawn`, `resume` and boot recovery still find its worktree,
 * launch dir, parent and predecessor. Not when another session has claimed the thread meanwhile. The caller holds the thread's lock.
 */
export async function restoreIfNotStarted<T>(old: SessionInfo | undefined, start: () => Promise<T>, what: string): Promise<T> {
  let started: T | undefined
  try {
    started = await start()
    return started
  } finally {
    const holder = old && registry.getByThread(old.threadId)
    const claimed = holder !== undefined && holder !== old?.sessionId && registry.get(holder ?? '') !== undefined
    if (old && (started === undefined || started === null) && registry.get(old.sessionId) === undefined && !claimed) {
      old.deadAt ??= nowMs()
      registry.set(old.sessionId, old)
      registry.setThread(old.threadId, old.sessionId)
      // Its kill is over: a later kill of the restored record (a `respawn` replacing it) must run, not wait out the deferred kill's guard.
      killsInProgress.delete(old.sessionId)
      registry.persist()
      process.stderr.write(`daemon: ${what} ${old.tmuxName}: the new session did not start — restored the old record\n`)
    }
  }
}



/** Claude session ids whose scratchpads a kill of info cleans: its own, plus a thread owner's handoff chain; never a live session's. */
export function scratchSessionIds(info: SessionInfo, sessions: Iterable<SessionInfo>, history: readonly { claudeSessionId?: string }[]): string[] {
  const ids = new Set<string>()
  if (info.claudeSessionId) ids.add(info.claudeSessionId)
  if (info.sessionType !== 'thread_guest') for (const h of history) if (h.claudeSessionId) ids.add(h.claudeSessionId)
  for (const s of sessions) if (s !== info && occupancy(s) !== 'dead' && s.claudeSessionId) ids.delete(s.claudeSessionId)
  return [...ids]
}

/** Splits scratchSessionIds' output so a force-cleanup opt-in never reaches a predecessor's
 * handoff history — only the id that is genuinely the killed session's own. */
export function splitOwnFromHistory(allIds: readonly string[], ownId: string | undefined): { own: string[]; history: string[] } {
  const own = ownId && allIds.includes(ownId) ? [ownId] : []
  const history = allIds.filter(id => id !== ownId)
  return { own, history }
}

// skipWorktreeDestroy: the conversation continues elsewhere (handoff, reattach) — keep the
// Hydra worktree and scratchpads. keepScratch: only the scratchpads (a resume or fork of
// this conversation still names their paths, and a resume reuses the scratchpad itself). keepMade: only the worktrees the
// session made itself (`git worktree add`): the session that replaces it carries the list (spawn-stages), so they stay.
// keepRecord: end it the way a crash leaves it, so `resume` in the thread continues it in full:
// the record stays, stamped dead, with its worktree, scratchpads, PR watches and launch
// settings, and is left out of automatic boot recovery. ended: the notice to the parent says how it ended: a
// person or agent's kill ('killed', 'killed & destroyed' when the thread goes too), hydra's own doing on purpose
// (a budget, a replaced spawn, a protocol closing: 'killed by hydra', the reason is its cause), a crash; 'finished' for a session that ended itself; 'handed off' when a successor took its thread (the reason would only repeat it);
// left out, no one has classified the end and the notice says 'died'. keepWatches: the thread goes on (a handoff,
// a replacement, a revive's teardown), so its PR watches do too, and a crash nobody has seen stays unseen; any other kill ends the watches.
/** Test seams: the deferred tmux kill delay after killSession, and how long untilKilled waits for a kill by default. */
export const killTiming = { deferredKillMs: 3_000, untilKilledMs: 30_000 }

/**
 * How a kill leaves its thread: `done` (repainted ✅, then archived) for an end on purpose that nothing continues: a kill by a person, a parent or hydra. (`finished` is an
 * ephemeral session's end, which has no thread: it is not here.) Everything else keeps the thread in the list: a crash (💥, it may need the operator), a handoff, a replacement or a revive's teardown (a successor owns the
 * thread), a resumable idle end (`resume` continues it), an end nobody classified, and a destroy (the thread is deleted, not archived). `deliberate` is killSession's own
 * (not a handoff, respawn, revive, resumable end, guest or replaced record). The one place that decides it; killSession carries it out.
 */
export function endMark(deliberate: boolean, ended: SessionEnd | undefined): { state: 'done' | 'killed' | 'crashed'; archive: boolean } {
  if (ended === 'died from crash') return { state: 'crashed', archive: false }
  const done = deliberate && (ended === 'killed' || ended === 'killed by hydra')
  return done ? { state: 'done', archive: true } : { state: 'killed', archive: false }
}

/**
 * Archives an ended session's thread once nothing there needs reading: every cleanup has finished and kept nothing (a kept worktree's warning, or a cleanup that
 * failed, stays visible in the list), and no session lives in the thread now (a replacement or a revive began there meanwhile), and no ask there waits on the operator (an end hydra brought keeps them). A daemon restart before this runs
 * loses the archive; hydra's own later posts into the thread unarchive it.
 */
async function archiveWhenClear(info: SessionInfo, cleanups: Promise<boolean>[]): Promise<void> {
  try {
    if ((await Promise.all(cleanups)).some(Boolean)) return
    const holder = registry.getByThread(info.threadId)
    const there = holder && holder !== info.sessionId ? registry.get(holder) : undefined
    if (there && occupancy(there) !== 'dead') return
    const guests = [...registry.values()].filter(s => s.sessionType === 'thread_guest' && s.threadId === info.threadId && occupancy(s) !== 'dead')
    if ([info, ...guests].some(s => openItems(sessionItemsOf(s)).some(i => i.on.kind === 'operator'))) return   // closing the last ask does not archive it yet
    await gateway.archiveThread?.(info.threadId)
  } catch (err) {
    process.stderr.write(`daemon: archive ${info.tmuxName}: ${err}\n`)
  }
}

type KillOpts = { keepRecord?: boolean; keepWatches?: boolean }
/** Whether a kill with these options is for good: not a handoff, respawn or revive (they keep the record or its watches), not of a record a successor replaced. */
const endsForGood = (info: SessionInfo, opts?: KillOpts): boolean => !opts?.keepRecord && !opts?.keepWatches && !nameHeldByAnother(info)

/** Whether an end takes the open items with it. A guest's own go with it however it ends for good. A thread's go only when someone killed its session or deleted the
 *  thread, and no other session holds it: an end hydra brings by itself (a phase budget, a `[done]`, a failed import) leaves what waits on the operator. */
const endsItems = (info: SessionInfo, opts?: KillOpts & { ended?: SessionEnd }): boolean => endsForGood(info, opts) && (info.sessionType === 'thread_guest'
  || ((opts?.ended === 'killed' || opts?.ended === 'killed & destroyed') && (registry.getByThread(info.threadId) ?? info.sessionId) === info.sessionId))

/** Whether a kill of `info` with these options ends its thread's work on purpose (`session:death`'s `deliberate`): for good, and not a guest
 *  (it speaks for no thread). The one test, so what a kill will withdraw can be known before it runs. */
export const deliberateEnd = (info: SessionInfo, opts?: KillOpts): boolean => endsForGood(info, opts) && info.sessionType !== 'thread_guest'

// `threadGone`: the thread was deleted, so the end says and marks nothing in it (no reason line, visual, archive or announce edit), and a kept-worktree warning goes to the log, not the thread; every other step runs.
// `silent`: the session is started again in its thread at once (a relaunch for the tools), so its end is said nowhere: no reason line or visual in the thread, no notice to its parent.
export async function killSession(info: SessionInfo, reason: string, opts?: { skipWorktreeDestroy?: boolean; keepMade?: boolean; keepScratch?: boolean; keepRecord?: boolean; keepWatches?: boolean; ended?: SessionEnd; threadGone?: boolean; silent?: boolean }): Promise<{ withdrawnItems: WithdrawnItem[] }> {
  if (killsInProgress.has(info.sessionId)) return { withdrawnItems: [] }
  killsInProgress.add(info.sessionId)

  // A successor holding this record's name owns what runs under it, and what it carried over: stop and destroy nothing.
  const replaced = nameHeldByAnother(info)
  // A watch, like a wait, delivers to the thread, not this session. A deliberate end ends it first, before any await, so no poll
  // in flight can revive the thread; a guest, or a record a successor replaced, speaks for no thread's watches.
  const deliberate = deliberateEnd(info, opts)
  if (deliberate) {
    dropWaits(info.threadId, 'its session was ended on purpose')
    const removedWatches = unwatchBySession(info)
    if (removedWatches > 0) process.stderr.write(`daemon: removed ${removedWatches} PR watch(es) for session ${info.sessionId}\n`)
  }

  // Each cleanup below posts its own warning into the thread when it keeps something; it resolves true when it kept anything (or failed: work at risk).
  // A thread with a warning in it is not archived, and the archive waits for every cleanup, so the warning is never hidden.
  const cleanups: Promise<boolean>[] = []
  let archive = false
  const warn = (text: string): void => { if (opts?.threadGone) process.stderr.write(`daemon: ${info.tmuxName}: ${text.replace(/\n/g, ' ')} (its thread is gone: not posted)\n`); else void safeSend(info.threadId, text) }

  try {
    const tmuxName = info.tmuxName
    // Asked before the stop and after it: another session may hold the thread now and leave it, its items kept, while this one stops.
    const takesItems = endsItems(info, opts)
    // Stop learns a missing native id first where the provider can (Claude: pane discovery).
    const stopped = replaced ? undefined : await info.adapter.stop(info)
    if (stopped?.status === 'uncertain') process.stderr.write(`daemon: stop ${tmuxName}: uncertain (${stopped.reason}); the deferred kill will try again\n`)
    const leftRunning = await unstoppedPaneAtKill(info, stopped)   // a pane an earlier revive in this thread left running goes too, or the thread is told
    if (leftRunning) warn(leftRunning)

    // Only from here: a stop that throws leaves the session registered, with its asks open and nothing said of an end.
    // Notify the parent session when a live child ends, gated on authority (parentId) rather than originFrom (#736).
    // Skip records already stamped dead (e.g. a crashed or keepRecord child later replaced by resume/respawn): the parent already heard.
    if (!info.deadAt && !opts?.silent) notifyParentOfEnd(info, opts?.ended, reason)

    // Edit spawn announce to show completion
    if (info.spawnAnnounceId && info.sessionType === 'thread_guest' && !opts?.threadGone) {
      const elapsed = Math.round((nowMs() - info.createdAt) / 60_000)
      const spawnLine = formatSpawnLine({
        roleLabel: undefined,
        emoji: emojiOf(info),
        name: info.tmuxName,
        model: info.sessionMetadata?.model ?? 'unknown',
        trigger: info.originType ?? 'spawn',
        initiator: info.initiator,
      })
      const completionNote = `\n_↳ guest agent in thread_\n_↳ ${reason} after ${elapsed}m_`
      void gateway.edit(info.threadId, info.spawnAnnounceId, spawnLine + completionNote).catch(() => {})
    }

    const withdrawnItems = takesItems && endsItems(info, opts) ? withdrawItems(info, nowMs()) : []
    // Join members and ephemeral sessions don't own a real thread
    if (info.sessionType !== 'thread_guest' && !info.ephemeral && !opts?.threadGone && !opts?.silent) {
      await safeSend(info.threadId, [`_${reason}_`, formatWithdrawnItemsNote(withdrawnItems)].filter(Boolean).join('\n'))

      const mark = endMark(deliberate, opts?.ended)
      await refreshSessionVisual(info.threadId, { state: mark.state })
      archive = mark.archive
    }

    transport.disconnect(info.sessionId)
    clearPhaseBudget(info.sessionId)
    clearIdleLimit(info.sessionId)
    if (!replaced) clearInterceptsForSession(info.tmuxName)

    const keepWorktree = replaced || opts?.skipWorktreeDestroy || opts?.keepRecord
    const wt = info.worktree
    if (wt && !keepWorktree) {
      // Async worktree cleanup — fire-and-forget (killSession is sync, cleanup is best-effort).
      // Work at risk (uncommitted, mid-operation, not on a remote) is kept, never destroyed —
      // unless info.forceWorktreeCleanup (see SpawnOpts).
      // Another live session using it (a fork started in it) keeps it, even with forceWorktreeCleanup; its heir removes it at its own end.
      cleanups.push((async () => {
        const succession = worktreeSuccession(wt, info)
        if (succession?.heir && !succession.heir.worktree) { succession.heir.worktree = wt; registry.persist() }
        const kept = succession?.kept ?? await hosts.of(info).worktree({ kind: 'destroy', repo: wt.repo, path: wt.path, branch: wt.branch, force: info.forceWorktreeCleanup })
        const then = !succession ? 'Remove it once the work is safe.' : succession.heir ? `${succession.heir.tmuxName} holds it now, and removes it when it ends if no work there is at risk.` : 'It stays while they use it.'
        if (kept) warn(`⚠️ Worktree \`${wt.path}\` (branch \`${wt.branch}\`) kept: ${kept}. ${then}`)
        return !!kept
      })().catch(err => {
        process.stderr.write(`daemon: worktree cleanup failed for ${info.tmuxName}: ${err}\n`)
        return true
      }))
    }

    // Worktrees the session made itself (`git worktree add`, reported by the mod): removed when unused and nothing is lost,
    // never their branches. The rest stay, and the thread is told which and why. The session's tmux was stopped just above, so
    // its own processes are exiting: the in-use check waits for them (a nohup'd one stays, keeps the folder, and is reported once).
    const made = info.adoptedWorktrees
    if (made?.length && !keepWorktree && !opts?.keepMade) {
      cleanups.push((async () => {
        const kept: Array<{ path: string; branch: string; reason: string }> = []
        for (const w of made) {
          const reason = await hosts.of(info).worktree({ kind: 'remove_adopted', worktree: w, usedBy: await sessionsNaming(w.path, info, { liveOnly: true }), force: info.forceWorktreeCleanup })
          if (reason) kept.push({ path: w.path, branch: w.branch, reason })
        }
        if (kept.length) warn(`⚠️ Kept ${kept.length} worktree(s) the session made:\n${kept.map(k => `- \`${k.path}\` (branch \`${k.branch}\`) — ${k.reason}`).join('\n')}\nRemove them once the work is safe.`)
        return kept.length > 0
      })().catch(err => { process.stderr.write(`daemon: made-worktree cleanup failed for ${info.tmuxName}: ${err}\n`); return true }))
    }

    // Worktrees the session — and, for a thread owner, its handoff predecessors, whose
    // worktrees a handoff deliberately kept for it — made under their scratchpads: same rule.
    // forceWorktreeCleanup is this session's own opt-in: it never applies to a predecessor's
    // history, whose work a handoff may have deliberately kept.
    // A stale entry is not that folder (it was created again): the sweep judges it by its own rule rather than leave it to nobody.
    const skipAdopted = info.adoptedWorktrees
    const allScratchIds = !keepWorktree && !opts?.keepScratch ? scratchSessionIds(info, registry.values(), threadRegistry.get(info.threadId)?.sessionHistory ?? []) : []
    const { own: ownScratchIds, history: historyScratchIds } = splitOwnFromHistory(allScratchIds, info.claudeSessionId)
    if (allScratchIds.length) {
      const host = hosts.of(info)
      cleanups.push((async () => {
        const empty = { removed: [] as string[], kept: [] as Array<{ path: string; reason: string }> }
        const own = ownScratchIds.length ? await host.worktree({ kind: 'clean_scratch', claudeSessionIds: ownScratchIds, force: info.forceWorktreeCleanup, skipAdopted }) : empty
        const history = historyScratchIds.length ? await host.worktree({ kind: 'clean_scratch', claudeSessionIds: historyScratchIds, skipAdopted }) : empty
        const removed = [...own.removed, ...history.removed]
        const kept = [...own.kept, ...history.kept]
        if (removed.length) process.stderr.write(`daemon: ${info.tmuxName}: removed ${removed.length} scratchpad worktree(s)\n`)
        if (kept.length) {
          process.stderr.write(`daemon: ${info.tmuxName}: kept scratchpad worktree(s): ${kept.map(k => `${k.path} (${k.reason})`).join(', ')}\n`)
          warn(`⚠️ Kept ${kept.length} worktree(s) with work not on a remote:\n${kept.map(k => `- \`${k.path}\` — ${k.reason}`).join('\n')}`)
        }
        return kept.length > 0
      })().catch(err => { process.stderr.write(`daemon: scratchpad worktree cleanup failed for ${info.tmuxName}: ${err}\n`); return true }))
    }

    // Update thread metadata before deleting session
    if (opts?.keepRecord) {
      info.suppressAutoRecover = true
      markDead(info, opts.ended ?? null)
    } else {
      if (info.sessionType !== 'thread_guest') {
        threadRegistry.closeHistoryEntry(info.threadId, info, opts?.ended, opts?.keepWatches)
        // A thread another live session is bound to stays bound to it (a refused start must not unbind its predecessor's successor).
        if (registry.getByThread(info.threadId) === info.sessionId) {
          registry.deleteThread(info.threadId)
          // A wait it set while it was being ended.
          if (deliberate) dropWaits(info.threadId, 'its session was ended on purpose')
        }
      }
      registry.delete(info.sessionId)
    }
    registry.persist()

    if (info.sessionType === 'thread_guest') {
      registry.removeMember(info.threadId, info.sessionId)
    }

    // markDead already invoked cleanLaunchFilesOf when keepRecord is true.
    if (!opts?.keepRecord) void cleanLaunchFilesOf(info)
    emitSessionDeath(info, deliberate)
    runKillHook(info, reason)
    if (archive) void archiveWhenClear(info, cleanups)

    setTimeout(async () => {
      // Only kill if the tmux session isn't owned by a new session (name recycling)
      try {
        const currentOwner = [...registry.values()].find(s => s !== info && s.tmuxName === tmuxName)
        const host = hosts.of(info)
        if (!currentOwner && hasSession(info)) {
          const outcome = await host.stop(tmuxName)
          process.stderr.write(outcome === 'stopped'
            ? `daemon: deferred kill: lingering tmux session "${tmuxName}" is gone\n`
            : `daemon: deferred kill of "${tmuxName}" ${outcome === 'unreachable' ? 'timed out: tmux not responding' : 'failed: tmux session is still running'}; the session may linger\n`)
        }
      } finally { killsInProgress.delete(info.sessionId) }
    }, killTiming.deferredKillMs)
    return { withdrawnItems }
  } catch (err) {
    killsInProgress.delete(info.sessionId)
    throw err
  }
}


/** An end hydra itself brings (a phase budget, an idle limit): the kill the daemon's reapers pass, so each records `killed by hydra`. */
export const killedByHydra = (info: SessionInfo, reason: string, opts?: Parameters<typeof killSession>[2]): ReturnType<typeof killSession> => killSession(info, reason, { ...opts, ended: 'killed by hydra' })
