// Post-reboot / crash recovery engine: manual `recover [name]` and automatic post-reboot recovery share recoverOne, dedup, and single-flight locking.
import { gateway } from '../infra/config.js'
import { keptNotice, moveKept } from './thread-kept.js'
import { markDead, registry, threadRegistry } from '../sessions/registry.js'
import { repointChildren } from '../sessions/lineage.js'
import { emojiOfName } from '../sessions/anchor-state.js'
import type { ThreadMetadata, ThreadSessionEntry, SessionConversation, SessionInfo, SpawnOpts } from '../sessions/registry.js'
import type { Resumed } from './lifecycle/revive.js'
import { recoveryCarry, doSpawnSession, killSession, restoreIfNotStarted, tryResume, tryRespawn, RECOVERY_REVERIFY_GUARD } from './session-lifecycle.js'
import type { SessionEnd } from './parent-notice.js'
import { baseNameFromBranch, safeSend } from '../infra/util.js'
import { TMUX_HOLD_MS, killSessionCommand } from '../infra/tmux.js'
import { hosts } from '../infra/host/pool.js'
import { hostReadable } from '../infra/host/session-presence.js'
import { occupancy } from '../sessions/session-reachability.js'
import { occupied } from '../sessions/occupancy.js'
import { unwatchBySession } from '../connectors/github/pr-watch.js'
import { resolveWorktree, type WorktreeRefusal } from './revive-worktree.js'
import { dedupForRecovery } from './recovery-dedup.js'
import { notifyOperator } from '../sessions/access.js'
import { deadSessionLabel, recoveryEntry, recoveryModel } from '../infra/recovery-selection.js'
import { recoveryEngine } from '../engines/history.js'
import { engineOfModel, parseIdleTtl } from '../shared/constants.js'
import { hostEngineRefusal } from './placement.js'
import { resolveEngine } from '../sessions/engine-instances.js'
import { UnconfirmedStopError, type ProviderId } from '../engines/engine-adapter.js'
import { activeBackoff, clearBackoff, recordFailure, type Backoff } from '../infra/recovery-backoff.js'
import { conversationOf, isOwnSessionOf, sessionSpecialist, currentKickoff, declaredEngineOf, declaredInToml, getSpecialist, kickoffHash, readKickoff, setSpecialistThread, specialistForThread, targetKeyForThread, withTargetLock, withThreadLock, type Specialist } from '../sessions/specialists.js'
import { formatAutoRecoverySummary, formatRecoveryGap, leftIdleNote, markListed, seedHeard, splitIdle, type LeftIdle, type RecoverResult } from './recover-idle.js'
import { PolicyRefusal } from '../shared/launch-policy.js'
import { contestedReason, heldElsewhere, reviveIdentity } from './revive-identity.js'
import { isPlainWorker } from '../shared/policy-record.js'
import type { InboundMessage } from '../gateways/gateway.js'
import { nowMs } from '../shared/clock.js'
import { WITHDRAWN } from '../shared/exit-codes.js'
import type { HostName, StopOutcome } from '../shared/host-protocol.js'

// ---------------------------------------------------------------------------
// reviveThread — the one cascade: resume → fork → respawn
// ---------------------------------------------------------------------------

// Recovery executors, swappable in tests (same pattern as reply-guard's deps). `later`: auto-recovery's one retry.
type RecoveryDeps = { tryResume: typeof tryResume; doSpawnSession: typeof doSpawnSession; tryRespawn: typeof tryRespawn; later: (fn: () => Promise<void>, ms: number) => void }
const defaultRecoveryDeps: RecoveryDeps = { tryResume, doSpawnSession, tryRespawn, later: (fn, ms) => { setTimeout(() => void fn(), ms).unref() } }
let recoveryDeps: RecoveryDeps = defaultRecoveryDeps
export function _setRecoveryDeps(custom: Partial<RecoveryDeps>): void { recoveryDeps = { ...defaultRecoveryDeps, ...custom } }
/** Concurrent-resume locks (fromSessionId and engine-scoped home), kept separate from `registry.reservedNames` so a session's own worktree reservation never self-deadlocks resume. */
export const _activeResumeLocksForTesting = new Set<string>()
const activeResumeLocks = _activeResumeLocksForTesting
export function _resetRecoveryDeps(): void { recoveryDeps = defaultRecoveryDeps }
/** The executors in effect, for a fork (its own kind of spawn) that shares the test seam. */
export function currentRecoveryDeps(): RecoveryDeps { return recoveryDeps }

export type ReviveRequest = {
  thread: ThreadMetadata
  /** The history entry to continue. Default: the latest one that is not a foreign placeholder. */
  entry?: ThreadSessionEntry
  /** The dead record, when the caller already holds it. Default: the entry's record, else the thread's. */
  dead?: SessionInfo
  /** A running but unreachable session to tear down first (its worktree and PR watches kept). Its record and children
   *  are taken before the kill deletes them, so the revive carries them as it would a dead one's. */
  orphan?: { info: SessionInfo; reason: string; ended?: SessionEnd }
  /** Skip resume and fork: a fresh session that reads the thread (the `respawn` command). */
  respawnOnly?: boolean
  /** The thread is gone: open a new one in this channel. Respawn tier only; the history is not there to read. */
  newThreadIn?: string
  /** The respawn tier's prompt. A string is the caller's own words. A function is a specialist's kickoff, read only if that tier runs
   *  (a broken kickoff must not stop a resume). Default: the kickoff of the specialist whose thread this is, else the thread's topic. */
  respawnTopic?: string | (() => string)
  /** A specialist's name, claimed on every tier. Absent: worked out by reviveIdentity. */
  name?: string
  /** A model a person typed (`respawn <model>`), with `engine`; or a specialist's fill, its own `model`. Absent: the specialist's now, else the dead session's. */
  model?: string
  /** Forces the engine (`handoff <model>`), over the thread's history. */
  engine?: ProviderId
  /** The engine a conversation with no history starts on (a specialist's): the history's engine wins when there is one. */
  declaredEngine?: ProviderId
  /** Layered onto the respawn tier only (a template's tools and session type). */
  respawnOpts?: Partial<SpawnOpts>
  /** Where a fresh session starts: the respawn tier and a new thread. Resume and fork start where their transcript was made,
   *  and a kept worktree wins. Absent: the workdir of the specialist whose name the revive claims (reviveIdentity). */
  cwd?: string
  /** How long the revived session may sit quiet before it ends (a specialist's `idle`), on every tier. Absent: the `idle` of the
   *  specialist whose name the revive claims (reviveIdentity). */
  idleMs?: number
  promptPrefix?: string
  initiator?: string
  trigger?: string
  /** The specialist the revived session acts for (its id): its scope decides whether the old conversation may be resumed. Absent: worked out by
   *  reviveIdentity, else (doSpawnSession) the dead session's. */
  specialist?: string
  /** The conversation the revived session is the own session of (a fill of one names it). Absent: the dead session's, carried. */
  conversation?: SessionConversation
  /** Back-off key (a specialist name, or the thread id): refuse while it backs off, and count a failure toward it. */
  backoffKey?: string
  /** An operator asking by hand: not held back by the back-off (a failure still counts). */
  ignoreBackoff?: boolean
  /** A tools relaunch (app/relaunch.ts): the orphan's end and a resume are said nowhere (thread, parent, the resumed session); a fork or fresh start is announced. */
  silent?: true
  /** Asked after the worktree is settled, right before the orphan is torn down: a reason refuses then, with nothing torn down. */ beforeTearDown?: () => Promise<string | undefined>
  /** The time left of the session's phase budget, carried to the new launch on every tier. */ phaseBudgetMs?: number
}

export type ReviveMethod = 'resumed' | 'forked' | 'respawned'
export type ReviveOutcome =
  | { ok: true; result: Resumed; method: ReviveMethod; lastTmuxName: string }
  /** `busy`: another resume holds this conversation; `backoff`: refused, or this failure started/extended one;
   *  `worktree`: refused for its worktree before anything was torn down or started, and `reason` says why, for the operator;
   *  `heldIn`: refused before anything started, because a running session in that thread holds the name this revive claims;
   *  `contested`: refused before anything started, because the session is one specialist's and the thread is now another's; `tornDown`: the orphan was ended before it failed. */
  | { ok: false; reason: string; lastTmuxName: string; busy?: true; backoff?: Backoff; worktree?: WorktreeRefusal; refused?: true; stopUncertain?: true; heldIn?: string; contested?: true; tornDown?: true } // refused: deterministic refusal, skip backoff

/**
 * Put a session back in a thread whose session is gone: resume its conversation, else fork it, else
 * respawn a fresh one that reads the thread. Every caller (resume, respawn, recover, boot recovery,
 * a specialist's refill) runs this one copy, so each carries the same deliverables, keeps the worktree,
 * restores PR watches and hands the dead session's children to its successor.
 *
 * The caller holds the thread's target lock and has checked occupancy: this never looks for a live session.
 */
export async function reviveThread(req: ReviveRequest): Promise<ReviveOutcome> {
  const { thread } = req
  const given = req.orphan?.info ?? req.dead
  const entry = req.entry
    ?? (given && thread.sessionHistory.findLast(h => h.sessionId === given.sessionId))
    ?? recoveryEntry(thread.sessionHistory)
  const dead = given ?? registry.get(entry?.sessionId ?? '') ?? registry.get(registry.getByThread(thread.threadId) ?? '')
  const lastTmuxName = entry?.tmuxName ?? dead?.tmuxName ?? thread.threadId.slice(0, 8)
  // The conversation it is the own session of (a fill names it; else its record's or, a kill deleted that, its history entry's): its
  // identity, kept on every tier, `respawn` too.
  const ownOf = req.conversation ?? dead?.conversation ?? entry?.conversation
  const identity = reviveIdentity(req, thread.threadId, lastTmuxName, (dead?.policy ?? entry?.policy)?.specialist, ownOf)
  // What a fill takes from the specialist's declaration, every revive that claims its name takes too: where a fresh start works, and how long it may idle.
  const declared = identity.name !== undefined && identity.specialist !== undefined ? getSpecialist(identity.specialist) : undefined
  const cwd = req.cwd ?? declared?.workdir
  const idleMs = req.idleMs ?? (declared?.idle ? parseIdleTtl(declared.idle) : null)
  // A session that ends when quiet is ephemeral from its first prompt, so a fresh start tells it it may post `[done]` (withDoneNotice) on every tier.
  const limited = idleMs ? { ephemeral: true, idleTtlMs: idleMs } : {}
  const budget = req.phaseBudgetMs ? { phaseBudgetMs: req.phaseBudgetMs } : {}, quiet = req.silent ? { quiet: true } : {}  // only a resume is quiet: the same conversation going on

  // One specialist's session is never revived into another's thread: refuse once, with both names and the fix, before anything starts.
  if (identity.contested) return { ok: false, lastTmuxName, contested: true, reason: contestedReason(identity.contested, 'it was not revived here') }

  // The name is claimed on every tier, so a session holding it elsewhere would fail each one: refuse once, with the fix, and do not
  // count it toward the back-off (a session started under the name before only the specialist claimed it, or a pointer write that failed).
  const holder = identity.name !== undefined ? heldElsewhere(identity.name, thread.threadId) : undefined
  if (holder) {
    const repoint = identity.name === identity.specialist ? `, or point the specialist at it with 'hydra specialist set ${identity.name} --thread ${holder.threadId}'` : ''
    return { ok: false, lastTmuxName, heldIn: holder.threadId, reason: `a session named ${identity.name} is running in thread ${holder.threadId}, not this one${thread.threadId ? ` (${thread.threadId})` : ''}; kill it${repoint}` }
  }

  // A pane an earlier revive started and could not stop may still run this conversation: stop it first, and while it runs start nothing,
  // so two never run on one conversation. Asked before the back-off, so the refusal always says what to do.
  const stillRunning = dead?.unstoppedPane && await stopUnstoppedPane(dead)
  if (stillRunning) return { ok: false, lastTmuxName, stopUncertain: true, reason: stillRunning }

  if (req.backoffKey && !req.ignoreBackoff) {
    const refusal = backoffRefusal(req.backoffKey)
    if (refusal) return { ok: false, lastTmuxName, ...refusal }
  }

  // Where the revived session works, decided before anything is torn down: a refusal leaves everything as it was.
  const place = await resolveWorktree(dead, lastTmuxName, cwd)
  if (place.kind === 'refused') {
    // Counted toward the back-off, so a refill or a delivery per message does not ask git each time; an operator by hand is not held back.
    const backoff = req.backoffKey ? recordFailure(req.backoffKey, place.reason) : undefined
    return { ok: false, lastTmuxName, reason: place.reason, worktree: place.refusal, ...(backoff && { backoff }) }
  }
  const worktree = place.kind === 'ready' ? place.worktree : undefined
  // Nothing of the conversation's folder is left to resume or fork in: only a fresh start (in req.cwd) runs.
  const freshOnly = place.kind === 'fresh'

  const engine = req.engine ?? recoveryEngine(entry, dead, req.declaredEngine)
  if (req.orphan) { // check eligibility before tearing down a live orphan so a bad host/CLI leaves it intact
    const preflight = hostEngineRefusal(hosts.nameOf(req.orphan.info), engine, req.model)
    if (preflight) {
      const backoff = req.backoffKey && preflight.transient ? recordFailure(req.backoffKey, preflight.refusal) : undefined
      return { ok: false, lastTmuxName, reason: `start failed: ${preflight.refusal}`, ...(preflight.transient ? {} : { refused: true as const }), ...(backoff && { backoff }) }
    }
    const notNow = await req.beforeTearDown?.()
    if (notNow) return { ok: false, lastTmuxName, reason: notNow }
    process.stderr.write(`daemon: revive: tearing down orphaned ${req.orphan.info.tmuxName} first\n`)
    await killSession(req.orphan.info, req.orphan.reason, { ended: req.orphan.ended ?? 'died from crash', skipWorktreeDestroy: true, keepWatches: true, ...(req.silent && { silent: true }) })
    markDead(req.orphan.info, req.orphan.ended ?? 'died from crash')
  }
  // Read label/claudeSessionId/carried AFTER killSession: ClaudeEngine.stop discovers claudeSessionId lazily on teardown.
  const label = deadSessionLabel(entry, dead)
  const claudeSessionId = entry?.claudeSessionId ?? dead?.claudeSessionId
  // The `respawn` command is a fresh start: it carries no restrictions, parent or launch dir from the dead session.
  const carried = dead && !req.respawnOnly ? recoveryCarry(dead) : undefined
  // A kill deleted the record: the parent comes from the history entry, if that session still has a record (a crashed one keeps its record, and its revive reuses the id).
  const entryParent = !dead && !req.respawnOnly && entry?.parentId && registry.get(entry.parentId) ? entry.parentId : undefined
  const entryBlocks = !dead && !req.respawnOnly ? entry?.disallowedTools : undefined   // a read_only fork or spawn stays one
  // What the launch policy is read from when no record is left (a kill deleted it): the history entry's. Carried even by `respawn`,
  // which carries no restrictions: a restricted or write-confined thread whose specialist can no longer be resolved refuses, whichever way it is revived.
  const carriedPolicy = dead?.policy ?? entry?.policy
  // The model a revive asks for: one typed (`respawn <model>`), else the specialist's, as hydra.toml gives it now. A model edit reaches a
  // running specialist's session here, at its revive; the session's own model is the last resort. A model another engine runs (a specialist's
  // alias, while its history is on a different engine) is not sent to this one: the history's own is.
  const wanted = req.model ?? sessionSpecialist({ threadId: thread.threadId, tmuxName: lastTmuxName, policy: carriedPolicy, conversation: ownOf })?.specialist.model
  const modelEngine = wanted && !req.engine ? engineOfModel(wanted) : undefined
  const foreignModel = modelEngine !== undefined && modelEngine !== engine
  if (foreignModel) process.stderr.write(`daemon: revive ${lastTmuxName}: model ${wanted} belongs to the ${modelEngine} engine and this conversation runs on ${engine}, so it was not sent\n`)
  const askedModel = foreignModel ? undefined : wanted
  const model = askedModel ?? recoveryModel(entry?.model ?? dead?.sessionMetadata?.model)
  // The kickoff the conversation was born under, from its record or (a kill deleted that) its history entry. Carried by a resume or fork.
  const bornKickoff = dead?.kickoffHash ?? entry?.kickoffHash
  // A specialist's session answers to nobody and owes no report: it is the stable address a sender means, not a child of whoever opened its
  // thread. So a fill into a thread another session held (a placeholder a session spawned to make the thread) takes not that session's
  // parent (the report it owed is armed only with a parent: spawn-stages); `null` is "no parent" (absent would let a legacy record's name-matched parent come back).
  const ownerless = identity.specialist !== undefined ? { parentId: null } : undefined
  const sameCount = req.silent && dead?.respawnCount !== undefined ? { respawnCount: dead.respawnCount } : undefined  // a silent relaunch keeps the count: the title stays
  const carriedOut = carried || entryParent || entryBlocks || carriedPolicy || bornKickoff || ownerless || sameCount
    ? { ...carried, ...(entryParent && { parentId: entryParent }), ...(entryBlocks && { disallowedTools: entryBlocks }), ...(carriedPolicy && { policy: carriedPolicy }), ...(bornKickoff && { kickoffHash: bornKickoff }), ...ownerless, ...sameCount, sessionName: lastTmuxName }
    : undefined
  // A specialist's kickoff is its definition: a conversation born under another kickoff is not continued under this one. This is the one
  // place that decides it, for every way a specialist's conversation is continued (a fill, resume, respawn, recover, vacant hold). A
  // conversation with no stored hash (born before it was kept) is taken as unchanged.
  const specialistId = identity.specialist ?? carriedPolicy?.specialist
  const kickoff = currentKickoff(specialistId)
  const kickoffChanged = !req.respawnOnly && bornKickoff !== undefined && kickoff !== undefined && bornKickoff !== kickoff.hash
  // A conversation its specialist's kill_and_respawn replaced is never continued, by any caller: that would bring back the context the restart dropped.
  const restartedFresh = entry?.restartedFresh === true
  // The worktree is kept on every tier and into a new thread.
  const keep = worktree ? { preserveWorktree: true, reuseWorktree: worktree } : {}
  const named = identity.name !== undefined ? { name: identity.name } : {}
  const reuse = identity.reuseName !== undefined ? { reuseName: identity.reuseName } : {}
  // Whom the revived session acts for is passed through; its launch policy is decided, and a conversation born under
  // another policy refused, in one place: doSpawnSession. A resume or fork that policy refuses fails there, and the cascade moves on
  // to the respawn tier, which is a new birth.
  const acting = { ...(identity.specialist !== undefined && { specialist: identity.specialist }), ...(ownOf && { conversation: ownOf }) }
  const origin = { ...(req.initiator && { initiator: req.initiator }), ...(req.trigger && { trigger: req.trigger }) }

  // Hold the worktree branch's base name for the whole cascade, so a concurrent spawn can't pick it (freed when
  // the dead record is replaced) and `branch -D` the branch this revive preserves. The branch's BASE name is the
  // token pickSessionName derives and createWorktree's stale cleanup targets; after an earlier recovery it is not
  // the tmuxName. A name this revive claims (a specialist's id or a conversation's) needs no reservation and must not get one, or the claim
  // would refuse it: only the specialist claims it, under its own lock, and the catalog never hands it out.
  const reserve = (n: string): boolean => n !== identity.name && !registry.reservedNames.has(n) && (registry.reservedNames.add(n), true)
  const reservedName = worktree ? (worktree.branch.startsWith('wt/') ? baseNameFromBranch(worktree.branch) : dead!.tmuxName) : undefined
  const reservedBranch = reservedName !== undefined && reserve(reservedName)
  let busy = false
  let lastError: string | undefined
  let lastRefused = false   // the last tier failed with a refusal hydra.toml caused (a policy that cannot be read or satisfied), not a fault
  let unstopped: SessionInfo['unstoppedPane'] // a resumed pane that could not be confirmed stopped; callers must warn instead of masking it
  let revived: Extract<ReviveOutcome, { ok: true }> | undefined
  try {
    revived = req.newThreadIn ? await respawnInNewThread(req.newThreadIn) : await restoreIfNotStarted(dead, cascade, 'revive')
  } finally {
    if (reservedBranch) registry.reservedNames.delete(reservedName!)
  }

  if (revived) {
    if (kickoffChanged && !req.newThreadIn && revived.method === 'respawned') await safeSend(revived.result.threadId, kickoffRestartNotice(specialistId!))
    // A kill deleted the record; the history entry still names the session whose children these are.
    const old = dead ?? (entry && { sessionId: entry.sessionId, tmuxName: entry.tmuxName, createdAt: entry.startedAt })
    if (old) repointChildren(old, revived.result.sessionId)
    if (req.backoffKey) clearBackoff(req.backoffKey)
    return revived
  }
  if (busy) return { ok: false, busy: true, lastTmuxName, reason: 'a resume of this session is already in progress', ...(req.orphan && { tornDown: true as const }) }

  // Total failure: `restoreIfNotStarted` put the dead record back (its PR watches deliver to the thread, and stayed). A pane left running is kept on it.
  const restored = unstopped && registry.get(dead?.sessionId ?? '')
  if (restored) { restored.unstoppedPane = unstopped; registry.persist() }
  // A refusal hydra.toml caused is not a failure to back off from: once the operator fixes the config, the next revive must run.
  const backoff = req.backoffKey && !lastRefused ? recordFailure(req.backoffKey, lastError ?? 'all recovery methods failed') : undefined
  return { ok: false, lastTmuxName, reason: lastError ? `start failed: ${lastError}${unstopped ? `. ${killThenResume(unstopped)}` : ''}` : 'all recovery methods failed', ...(lastRefused ? { refused: true as const } : {}), ...(unstopped ? { stopUncertain: true as const } : {}), ...(backoff && { backoff }), ...(req.orphan && { tornDown: true as const }) }

  function ok(result: Resumed, method: ReviveMethod): Extract<ReviveOutcome, { ok: true }> {
    return { ok: true, result, method, lastTmuxName }
  }

  async function cascade(): Promise<Extract<ReviveOutcome, { ok: true }> | undefined> {
    const plan = resolveEngine(engine).recoveryPlan({
      tmuxName: lastTmuxName, claudeSessionId,
      codexThreadId: entry?.codexThreadId ?? dead?.codexThreadId,
      codexHomeName: entry?.codexHomeName ?? dead?.codexHomeName,
      sessionId: entry?.sessionId ?? dead?.sessionId,
    })
    // The `respawn` command hands the dead session's bucket down (a template or a flag on the topic wins); a revive keeps it.
    const shared = { engine, ...(req.respawnOnly ? { inheritedLabel: label } : { label }), ...(carriedOut && { carryOver: carriedOut }), ...keep, ...named, ...acting, ...origin, ...limited, ...budget }
    const common = { model, ...shared }

    // The gate reads both ids (PINNED R9: a mixed-ID record logs both tier failures, then respawns).
    if (kickoffChanged) process.stderr.write(`daemon: revive ${lastTmuxName}: the kickoff of ${specialistId} changed since this conversation began, so it is not resumed or forked\n`)
    if (restartedFresh && !req.respawnOnly) process.stderr.write(`daemon: revive ${lastTmuxName}: this conversation was restarted fresh (handoff_protocol = "kill_and_respawn"), so it is not resumed or forked\n`)
    if (!req.respawnOnly && !freshOnly && !kickoffChanged && !restartedFresh && (claudeSessionId || entry?.codexThreadId || dead?.codexThreadId || plan.resume)) {
      let result: Resumed | null = null
      const r = plan.resume
      // Every resume, on every engine, takes the identity reviveIdentity gave (a claimed name, else its old name while free) and is told only that
      // it was restarted (buildResumedNotice): the caller's promptPrefix is for a new start.
      if (r?.kind === 'await-bridge') {
        result = await recoveryDeps.tryResume({
          topic: thread.topic, threadId: thread.threadId, claudeSessionId: r.resumeFrom, threadUrl: thread.threadUrl, model, label,
          ...reuse, ...named, ...acting, ...limited,
          ...(worktree && { worktree, preserveWorktree: true }), ...(carriedOut && { carryOver: carriedOut }), ...budget, ...quiet,
        })
      } else if (r && ('resumeSession' in r || 'resumeCodex' in r)) {
        const cont = 'resumeCodex' in r ? { kind: 'resume-codex' as const, ...r.resumeCodex } : { kind: 'resume-session' as const, fromSessionId: r.resumeSession.fromSessionId }
        const home = resolveEngine(engine).resumeHome?.(cont)
        const homeKey = home?.key
        const locks = [...new Set([cont.kind === 'resume-session' ? cont.fromSessionId : undefined, homeKey ? `${engine}:${homeKey}` : undefined].filter((k): k is string => !!k))]
        if (locks.some(k => activeResumeLocks.has(k))) { busy = true; return undefined }
        for (const k of locks) activeResumeLocks.add(k)
        const reservedHome = homeKey !== undefined && reserve(homeKey)
        const what = 'resumeCodex' in r ? `codex resume of ${r.resumeCodex.threadId} in home ${r.resumeCodex.homeName}` : `${engine} resume of session ${r.resumeSession.fromSessionId}`
        try {
          result = await recoveryDeps.doSpawnSession(thread.topic, undefined, undefined, {
            ...common, existingThreadId: thread.threadId,
            ...('resumeCodex' in r ? { resumeCodex: r.resumeCodex } : { resumeSession: r.resumeSession, preserveWorktree: true }),
            ...reuse, ...quiet,
          })
        } catch (err) {
          process.stderr.write(`daemon: ${what} failed: ${err}\n`)
          lastError = errorText(err); lastRefused = err instanceof PolicyRefusal; if (err instanceof UnconfirmedStopError) unstopped = err.pane
        } finally { for (const k of locks) activeResumeLocks.delete(k); if (reservedHome) registry.reservedNames.delete(homeKey!) }
        if (unstopped) return undefined // pane may still be running: do not fall through to tier 3 respawn
      }
      if (result) return ok(result, 'resumed')
      process.stderr.write(`daemon: resume tier 1 (--resume) failed for ${lastTmuxName}, trying fork-from-dead\n`)

      try {
        if (!plan.fork) throw new Error('cannot fork this session')
        return ok(await recoveryDeps.doSpawnSession(thread.topic, undefined, undefined, {
          ...common, existingThreadId: thread.threadId, forkFrom: plan.fork, ...(req.promptPrefix && { promptPrefix: req.promptPrefix }),
        }), 'forked')
      } catch (err) {
        lastError = errorText(err); lastRefused = err instanceof PolicyRefusal
        process.stderr.write(`daemon: resume tier 2 (fork-from-dead) failed for ${lastTmuxName}, falling back to respawn\n`)
      }
    }

    if (kickoffChanged || restartedFresh) delete thread.plan   // nor does its checklist carry over; its session has ended by now
    try {
      const { prompt, kickoffHash: bornUnder } = respawnPrompt()
      // A conversation restarted fresh is replaced by a new birth from the kickoff, not a resurrection told to pick up where it left off.
      const result = await recoveryDeps.tryRespawn(thread.threadId, prompt, restartedFresh ? undefined : entry?.tmuxName ?? dead?.tmuxName, model, {
        ...shared, ...(bornUnder && { kickoffHash: bornUnder }), ...req.respawnOpts, ...(req.promptPrefix && { promptPrefix: req.promptPrefix }), ...(cwd && { cwd }),
      })
      if (result) return ok(result, 'respawned')
    } catch (err) {
      lastError = errorText(err); lastRefused = err instanceof PolicyRefusal
      process.stderr.write(`daemon: revive tier 3 (respawn) failed for ${lastTmuxName}: ${lastError}\n`)
    }
    return undefined
  }

  async function respawnInNewThread(channel: string): Promise<Extract<ReviveOutcome, { ok: true }> | undefined> {
    try {
      const { prompt: topic, kickoffHash: bornUnder } = respawnPrompt()
      const prompt = thread.threadId
        ? `[system] Your previous thread (${thread.threadId}) is gone, so this is a new one; its history cannot be read here.\n\n${topic}`
        : topic
      const kept = keptNotice(thread)
      const spawned = await recoveryDeps.doSpawnSession(prompt, channel, undefined, {
        model, engine, label, carryOver: carriedOut, ...(bornUnder && { kickoffHash: bornUnder }), ...(kept && { promptPrefix: kept }), ...keep, ...named, ...acting, ...origin, ...limited, ...(cwd && { cwd }),
      })
      moveKept(thread, spawned.threadId, lastTmuxName)
      return ok(spawned, 'respawned')
    } catch (err) {
      lastError = errorText(err); lastRefused = err instanceof PolicyRefusal
      process.stderr.write(`daemon: revive ${lastTmuxName}: a new thread in ${channel} failed: ${lastError}\n`)
      return undefined
    }
  }

  /** What a fresh start is told, and the kickoff hash to store with it when the prompt is a specialist's kickoff. */
  function respawnPrompt(): { prompt: string; kickoffHash?: string } {
    if (typeof req.respawnTopic === 'string') return { prompt: req.respawnTopic }
    if (typeof req.respawnTopic === 'function') { const prompt = req.respawnTopic(); return { prompt, kickoffHash: kickoffHash(prompt) } }
    return kickoff ? { prompt: kickoff.text, kickoffHash: kickoff.hash } : { prompt: thread.topic }
  }
}

/** The next step while a pane a revive could not stop may still run: stop it by hand, then resume. */
const killThenResume = (pane: NonNullable<SessionInfo['unstoppedPane']>): string =>
  `Run \`${killSessionCommand(pane.tmuxName)}\`${hosts.nameOf(pane) === hosts.localName ? '' : ` on ${hosts.nameOf(pane)}`}, then \`resume\`.`

/**
 * Stop the pane an earlier revive of `dead` left running. Undefined once it is gone (and the record forgets it); else why it is not,
 * with the next step. A pane whose name another record now holds is gone: tmux gave its name to that session, which is not stopped.
 */
async function stopUnstoppedPane(dead: SessionInfo): Promise<string | undefined> {
  const pane = dead.unstoppedPane!
  const renamed = [...registry.values()].some(s => s !== dead && s.tmuxName === pane.tmuxName && hosts.nameOf(s) === hosts.nameOf(pane))
  let outcome: StopOutcome | string
  try { outcome = renamed ? 'stopped' : await hosts.of(pane).stop(pane.tmuxName) } catch (err) { outcome = errorText(err) }
  if (outcome !== 'stopped') {
    const why = outcome === 'unreachable' ? 'tmux is not responding' : outcome === 'still running' ? 'it is still running' : outcome
    return `the session ${pane.tmuxName}, which an earlier resume started, could not be stopped: ${why}. Nothing new was started beside it. ${killThenResume(pane)}`
  }
  delete dead.unstoppedPane
  registry.persist()
  process.stderr.write(`daemon: revive ${dead.tmuxName}: stopped ${pane.tmuxName}, which an earlier resume left running\n`)
  return undefined
}

/** Said once in the thread when a specialist starts fresh because its kickoff changed: what happened, and what to do. */
const kickoffRestartNotice = (specialist: string): string =>
  `🔄 Specialist ${specialist} restarted fresh: its kickoff changed since this conversation began, so the old conversation is not continued. It starts from the new kickoff and reads this thread's history. If the kickoff is not what you meant, fix it and run \`hydra kill ${specialist}\`; the next message starts it again.`

/** The refusal a target backing off gets, or undefined. Checked before anything reaches the platform. */
export function backoffRefusal(key: string): { reason: string; backoff: Backoff } | undefined {
  const b = activeBackoff(key)
  if (!b) return undefined
  return { backoff: b, reason: `not retrying until ${new Date(b.nextAt).toTimeString().slice(0, 8)} (${b.failures} failure${b.failures === 1 ? '' : 's'}); last: ${b.lastError}` }
}

/** Test seam: the platform's answer to "is this thread still there?" (`threadExists` reports gone only on a definitive code). */
export const reviveDeps = {
  threadExists: (threadId: string) => gateway.threadExists(threadId),
}

export type ThreadReviveResult =
  | { ok: true; revived: boolean }
  | { ok: false; exit: 3 | 4 | 5 | 6; reason: string }

/**
 * `deliver --thread <id> --revive` for a thread no specialist owns: an unnamed thread heals only when asked. Under
 * the thread's lock: an orphan is reported (exit 4), never revived over; someone home, or a session whose host cannot answer, is left alone; a thread backing
 * off is refused before the platform is asked; otherwise, while the platform still has the thread, a session is
 * revived there with the plain resume prompt, even when hydra has no record of the thread. A deleted thread is exit 3.
 */
export function reviveThreadForDelivery(threadId: string, initiator?: string, wanted?: () => boolean): Promise<ThreadReviveResult> {
  return withThreadLock(threadId, async () => {
    const home = registry.get(registry.getByThread(threadId) ?? '')
    const occ = occupancy(home)
    if (occ === 'orphaned') return { ok: false, exit: 4, reason: `${home!.tmuxName} is running but not connected; resume it in the thread, and kill it only if that fails` }
    if (occupied(occ)) return { ok: true, revived: false }
    const refusal = backoffRefusal(threadId)
    if (refusal) return { ok: false, exit: 6, reason: refusal.reason }
    // An id the platform cannot address is no deleted thread. A record that stored one (a session id where a thread id belongs) is revived into
    // a fresh thread (doSpawnSession rehomes it); an id nobody stored has nothing to revive.
    if (!gateway.isThreadId(threadId)) {
      if (!home && !threadRegistry.has(threadId)) return { ok: false, exit: 3, reason: `"${threadId}" is not a ${gateway.platform} thread id, and no session sits in it` }
    } else if (!(await reviveDeps.threadExists(threadId))) return { ok: false, exit: 3, reason: `thread ${threadId} is gone` }
    if (wanted && !wanted()) return WITHDRAWN
    const thread = threadRegistry.get(threadId) ?? threadStub(threadId, 'Continue the work in this thread.')
    const outcome = await reviveThread({ thread, backoffKey: threadId, ...(initiator && { initiator }), trigger: 'deliver --revive' })
    if (!outcome.ok) return { ok: false, exit: outcome.busy ? 5 : 6, reason: outcome.reason }
    return { ok: true, revived: true }
  })
}

/** A thread the daemon has no metadata for (the platform still has it, or it has none yet): enough for a respawn. */
export function threadStub(threadId: string, topic: string): ThreadMetadata {
  return { threadId, topic, sessionHistory: [], respawnCount: 0 } as unknown as ThreadMetadata
}

/**
 * A specialist's session started by the rule: in its thread while the platform has it, so the session resumes the conversation or reads
 * the history; in a new thread in its channel when `onPlatform` is false. The one copy of what that asks of `reviveThread`, for a refill
 * (`fill`) and for boot recovery of a session whose thread is gone, so both start the same session. Where the session ends up becomes the
 * specialist's thread, unless the specialist is `unstored` (a conversation's own session, never written to specialists.json). The caller
 * holds the specialist's lock and has checked there is somewhere to start it.
 */
export async function reviveSpecialist(name: string, specialist: Specialist, onPlatform: boolean, o: { initiator?: string; key: string; ignoreBackoff?: boolean; unstored?: boolean; conversation?: SessionConversation }): Promise<ReviveOutcome> {
  const thread = (specialist.threadId && threadRegistry.get(specialist.threadId)) || threadStub(specialist.threadId ?? '', name)
  const idle = specialist.idle ? parseIdleTtl(specialist.idle) : null
  const outcome = await reviveThread({
    thread,
    ...(!onPlatform && { newThreadIn: specialist.channel }),
    respawnTopic: () => {
      const kickoff = readKickoff(specialist)
      if (!kickoff) throw new Error(`the specialist has no kickoff: ${declaredInToml() ? `give [specialists.${name}] a kickoff or kickoff_file in hydra.toml` : `set one with \`hydra specialist set ${name} --kickoff-file <file>\``}`)
      return kickoff
    },
    name, model: specialist.model, declaredEngine: declaredEngineOf(specialist), ...(specialist.workdir && { cwd: specialist.workdir }),
    // A quiet session ends: nudged, then reaped once it has been idle this long (idle-limit.ts). Applied by reviveThread, on every tier.
    ...(idle && { idleMs: idle }),
    // Whose account the session runs under comes from this id: a conversation's own session names its specialist (a session
    // it replaces from before that was kept, by its `<id>_…` name).
    specialist: o.conversation?.specialist ?? conversationOf({ tmuxName: name })?.specialist ?? name,
    ...(o.conversation && { conversation: o.conversation }),
    initiator: o.initiator ?? `specialist:${name}`, trigger: `specialist:${name}`,
    backoffKey: o.key, ignoreBackoff: o.ignoreBackoff,
  })
  if (outcome.ok && !o.unstored && outcome.result.threadId !== specialist.threadId) {
    // The session is already running in the new thread; a failed write must not fail the revive.
    try { setSpecialistThread(name, outcome.result.threadId) } catch (err) {
      process.stderr.write(`daemon: specialist ${name}: could not record its new thread ${outcome.result.threadId}: ${err}\n`)
    }
  }
  return outcome
}

const errorText = (err: unknown): string => err instanceof Error ? err.message : String(err)

// ---------------------------------------------------------------------------
// Recover — crash recovery via resume or resurrect
// ---------------------------------------------------------------------------

let recoveryInProgress = false
export const recovering = (): boolean => recoveryInProgress
const MAX_CONCURRENT = 2
const STAGGER_MS = 5_000

// Dead, recoverable sessions for the manual `recover` command. Broader than the
// auto-recover filter (which is thread_owner-only + excludes parked/ephemeral):
// a user may deliberately recover any non-guest session whose occupancy is dead and that the
// recoverOne cascade may act on (recoveryPlan().generic: every engine but Codex, whose live records its runtime reconnects and whose dead ones wait for `resume`).
// An orphan (running, stamped dead or not) is never a candidate: a revive would race it. resume and
// respawn tear it down first.
function findDeadSessions(): SessionInfo[] {
  return [...registry.values()].filter(info =>
    info.sessionType !== 'thread_guest'
    && info.adapter.recoveryPlan(info).generic
    // suppressAutoRecover intentionally NOT checked — it gates only AUTOMATIC boot recovery
    // (parked awaiting_pm / branch-gone); an explicit manual `recover` asks again (reviveThread refuses a gone branch again).
    && !occupied(occupancy(info))
    && threadRegistry.has(info.threadId),
  )
}

// Map a dead SessionInfo to recoverOne's input (thread metadata resolved from the
// registry; guaranteed present since callers filter on threadRegistry.has).
function toRecoverInput(info: SessionInfo, promptPrefix?: string) {
  return {
    sessionId: info.sessionId,
    thread: threadRegistry.get(info.threadId)!,
    claudeSessionId: info.claudeSessionId,
    lastTmuxName: info.tmuxName,
    promptPrefix,
    description: info.description,
  }
}

/** `already-live`: someone filled the thread before recovery reached it (a resume by hand, or a delivery that revived its specialist), so recovery left it. Not a failure. */
const isFailed = (r: RecoverResult): r is Extract<RecoverResult, { method: 'failed' }> => r.method === 'failed'
const isLive = (r: RecoverResult): r is Extract<RecoverResult, { method: 'already-live' }> => r.method === 'already-live'

async function recoverOne(dead: { sessionId?: string; thread: ThreadMetadata; claudeSessionId?: string; lastTmuxName: string; promptPrefix?: string; description?: string }): Promise<RecoverResult> {
  const { thread, lastTmuxName } = dead
  const displayName = dead.description || thread.description || thread.topic

  // Resolve by the caller's exact sessionId when known (avoids a second, possibly-stale threadId→session map lookup);
  // fall back to getByThread only for callers that don't pass it. Where it works (its worktree) reviveThread decides.
  const deadInfo = (dead.sessionId ? registry.get(dead.sessionId) : undefined)
    ?? registry.get(registry.getByThread(thread.threadId) ?? '')
  const outcome = await reviveThread({
    thread, dead: deadInfo, promptPrefix: dead.promptPrefix ?? RECOVERY_REVERIFY_GUARD,
    backoffKey: targetKeyForThread(thread.threadId), ignoreBackoff: true,
  })
  if (!outcome.ok && outcome.worktree === 'gone' && deadInfo) {
    // Nothing left to continue: recovery at each boot stops trying it, and its PR watches go (pollPr skips a dead owner's watches,
    // so they could never unwatch themselves on merge). Only recovery does this: `resume` and `respawn` by hand only refuse.
    deadInfo.suppressAutoRecover = true
    unwatchBySession(deadInfo)
    registry.persist()
  }
  if (!outcome.ok && outcome.contested && deadInfo) {
    // Its thread is now another specialist's: recovery at each boot stops trying it (a `recover` by hand asks again, and is told why).
    deadInfo.suppressAutoRecover = true
    registry.persist()
  }
  if (!outcome.ok) return { name: lastTmuxName, method: 'failed', reason: outcome.reason, threadUrl: thread.threadUrl, displayName }
  const method = outcome.method === 'respawned' ? 'resurrected' : outcome.method
  return { name: lastTmuxName, method, newName: outcome.result.name, threadUrl: thread.threadUrl, displayName }
}

/**
 * A dead session whose thread the platform no longer has (deleted while it was down): resuming it there would only fail every post,
 * and would leave the thread occupied so no refill came. A declared specialist with a channel starts the way a refill starts it, in a
 * new thread in that channel, and the pointer moves (only while the pointer is still this thread); anything else is not revived, and boot recovery stops trying it
 * (a `recover` by hand asks again). Runs under the lock `recoverLocked` holds.
 */
async function recoverFromGoneThread(info: SessionInfo, own: string | undefined, input: Parameters<typeof recoverOne>[0]): Promise<RecoverResult> {
  const { thread } = input
  const displayName = input.description || thread.description || thread.topic
  const specialist = own ? getSpecialist(own) : undefined
  // The specialist's own pointer decides where it lives, as in `fill`: a record in another thread is superseded, and must not move it.
  if (own && specialist?.channel && specialist.threadId === info.threadId) {
    const outcome = await reviveSpecialist(own, specialist, false, { key: own, ignoreBackoff: true })
    if (outcome.ok) return { name: info.tmuxName, method: 'resurrected', newName: outcome.result.name, threadUrl: outcome.result.url, displayName }
    return { name: info.tmuxName, method: 'failed', reason: outcome.reason, threadUrl: thread.threadUrl, displayName }
  }
  info.suppressAutoRecover = true
  registry.persist()
  return { name: info.tmuxName, method: 'failed', reason: `thread ${info.threadId} is gone`, threadUrl: thread.threadUrl, displayName }
}

// Only while nobody is home, under the lock a delivery's fill takes (a specialist's own session, named for it: the specialist's;
// else the thread's): a resume or a fill may have filled it since the candidates were listed, in this thread or, for a specialist
// whose thread was gone from the platform, in the new one the fill moved it to. A conversation's own session is filled under its
// last thread's lock (this one), and in a new thread when that one was gone: it is home if that conversation's session runs elsewhere
// (by its record's `conversation`; a record from before it was kept, by its name).
function recoverLocked(info: SessionInfo, input: Parameters<typeof recoverOne>[0]): Promise<RecoverResult> {
  const own = getSpecialist(info.tmuxName) ? info.tmuxName : undefined
  const ownOf = conversationOf(info)
  const sameConversation = (i: SessionInfo) => ownOf?.id !== undefined ? isOwnSessionOf(i, ownOf.specialist, ownOf.id) : i.tmuxName === info.tmuxName
  return withTargetLock(own ?? targetKeyForThread(info.threadId), async () => {
    const home = [info.threadId, own && getSpecialist(own)?.threadId].map(t => t ? registry.get(registry.getByThread(t) ?? '') : undefined).find(h => h && occupied(occupancy(h)))
      ?? (conversationOf(info) ? [...registry.values()].find(i => i !== info && sameConversation(i) && occupied(occupancy(i))) : undefined)
    if (!home) return gateway.isThreadId(info.threadId) && !(await reviveDeps.threadExists(info.threadId)) ? recoverFromGoneThread(info, own, input) : recoverOne(input)
    // Home elsewhere: the record is superseded, so no later boot revives it in its old thread (a `recover` by hand asks again).
    if (home.threadId !== info.threadId) { info.suppressAutoRecover = true; registry.persist() }
    return { name: info.tmuxName, method: 'already-live', liveAs: home.tmuxName, threadUrl: threadRegistry.get(home.threadId)?.threadUrl ?? input.thread.threadUrl }
  })
}

export async function handleRecoverIntercept(msg: InboundMessage, targetName?: string): Promise<void> {
  void gateway.react(msg.channelId, msg.id, '🔮').catch(() => {})

  if (recoveryInProgress) {
    await safeSend(msg.channelId, 'Recovery already in progress.', { replyTo: msg.id })
    return
  }

  const idleOnly = targetName === 'idle'
  const single = !!targetName && targetName !== 'all' && !idleOnly
  // A bare `recover` (or `recover all`) leaves those left dead as idle at a boot, and lists them; `recover idle` takes only them, `recover <name>` one.
  const idle = single || idleOnly ? [] : findDeadSessions().filter(i => i.leftIdle)
  const deadSessions = findDeadSessions().filter(i => single || (idleOnly ? !!i.leftIdle : !i.leftIdle))
  if (deadSessions.length === 0) {
    await safeSend(msg.channelId, idle.length ? `No dead sessions to recover.\n${leftIdleNote(idle)}` : 'No dead sessions found.', { replyTo: msg.id })
    return
  }

  let candidates = deadSessions
  if (single) {
    candidates = candidates.filter(d => d.tmuxName === targetName)
    if (candidates.length === 0) {
      await safeSend(msg.channelId, `"${targetName}" not found in dead sessions.`, { replyTo: msg.id })
      return
    }
  }

  recoveryInProgress = true
  const results: Awaited<ReturnType<typeof recoverOne>>[] = []
  let skipped: Array<{ info: SessionInfo; reason: string }> = []
  try {
    // A single explicit `recover <name>` is user-targeted — no dedup. `recover all` (or
    // bare) dedups by work-key so it can't put two sessions on one PR (same guard the
    // auto path uses). dedupForRecovery does git I/O — safe, single-flight is already set.
    let unique: SessionInfo[]
    if (single) {
      unique = candidates
    } else {
      ({ unique, skipped } = await dedupForRecovery(candidates))
    }
    // Most-recently-active first (dedupForRecovery already sorts; sort the single/no-dedup case too).
    unique.sort((a, b) => b.lastActive - a.lastActive)

    const skipNote = skipped.length > 0 ? ` (${skipped.length} deduped)` : ''
    await safeSend(msg.channelId, `Recovering ${unique.length} session(s)${skipNote}...${idle.length ? `\n${leftIdleNote(idle)}` : ''}`, { replyTo: msg.id })

    for (let i = 0; i < unique.length; i += MAX_CONCURRENT) {
      const wave = unique.slice(i, i + MAX_CONCURRENT)
      const wavePromises = wave.map(async (info, j) => {
        if (j > 0) await new Promise(r => setTimeout(r, STAGGER_MS * j))
        try {
          const r = await recoverLocked(info, toRecoverInput(info))
          if (r.method !== 'failed' && r.method !== 'already-live') {
            const e = emojiOfName(r.newName)
            void safeSend(info.threadId, `${e} \`${r.newName}\` recovered (${r.method})`)
          }
          return r
        } catch (err) {
          return { name: info.tmuxName, method: 'failed' as const, reason: String(err) }
        }
      })
      const settled = await Promise.allSettled(wavePromises)
      for (const s of settled) {
        if (s.status === 'fulfilled') results.push(s.value)
      }
    }
  } finally {
    recoveryInProgress = false
    drainPendingHostQueue()
  }

  const resumed = results.filter(r => r.method === 'resumed')
  const forked = results.filter(r => r.method === 'forked')
  const resurrected = results.filter(r => r.method === 'resurrected')
  const failed = results.filter(isFailed)
  const live = results.filter(isLive)

  const fmtName = (r: { name: string; threadUrl?: string }) =>
    r.threadUrl ? `[\`${r.name}\`](${r.threadUrl})` : `\`${r.name}\``

  const lines = [`**Recovery complete** — ${results.length} session(s)`]
  if (resumed.length > 0) lines.push(`• ${resumed.length} resumed (full context): ${resumed.map(fmtName).join(', ')}`)
  if (forked.length > 0) lines.push(`• ${forked.length} forked (transcript preserved): ${forked.map(fmtName).join(', ')}`)
  if (resurrected.length > 0) lines.push(`• ${resurrected.length} resurrected (thread re-read): ${resurrected.map(fmtName).join(', ')}`)
  if (live.length > 0) lines.push(`• ${live.length} already live (filled before recovery reached them): ${live.map(r => `${fmtName(r)} (as \`${r.liveAs}\`)`).join(', ')}`)
  if (failed.length > 0) lines.push(`• ${failed.length} failed: ${failed.map(r => `${fmtName(r)} (${r.reason})`).join(', ')}`)
  if (skipped.length > 0) lines.push(`• ${skipped.length} skipped (duplicate work): ${skipped.map(s => `\`${s.info.tmuxName}\` — ${s.reason}`).join(', ')}`)

  await safeSend(msg.channelId, lines.join('\n'), { replyTo: msg.id })
}

// ---------------------------------------------------------------------------
// Auto-recovery — revive dead worker sessions on daemon boot (post-reboot)
// ---------------------------------------------------------------------------

async function postAutoRecoverySummary(
  results: Awaited<ReturnType<typeof recoverOne>>[],
  gapMs?: number,
  leftIdle: LeftIdle[] = [],
): Promise<void> {
  // Listed once, and only once the operator has the list; unsent, the next boot lists them.
  if (await notifyOperator(formatAutoRecoverySummary(results, gapMs, leftIdle))) markListed(leftIdle)
}

/**
 * A dead record boot recovery takes up (deadAt: loadPersisted stamps every tmux-gone non-guest session at boot): a plain worker the
 * generic cascade may act on (any engine but Codex, whose runtime reconnects its live records), not ephemeral, not set aside (`suppressAutoRecover`, or left
 * dead as idle and listed), in a known thread. The daemon's outage report reads it too, to know whether recovery will carry the gap.
 */
export const bootRecoveryCandidate = (info: SessionInfo): boolean =>
  !!info.deadAt
  && isPlainWorker(info) && !info.suppressAutoRecover && !info.leftIdle && !info.ephemeral
  && info.adapter.recoveryPlan(info).generic && threadRegistry.has(info.threadId)

/** Hosts handled by the initial boot recovery pass, so `setHostRecoveryHandler` does not re-run them. */
const handledHostsAtBoot = new Set<HostName>()
/** Host-scoped recoveries waiting for the active pass to end, each a call that lets one go on. */
const pendingHostQueue: Array<() => void> = []
export const bootHandledHosts = (): ReadonlySet<HostName> => handledHostsAtBoot

// Opt-in via HYDRA_AUTO_RECOVER=1. Runs once at daemon startup; `stoppedAt` is the prior heartbeat (idle is counted to then).
export async function autoRecoverAfterBoot(gapMs?: number, only?: ReadonlySet<string>, stoppedAt = nowMs()): Promise<void> {
  if (!only) handledHostsAtBoot.clear()
  return runAutoRecover({ gapMs, only, stoppedAt }).finally(drainPendingHostQueue)
}

/**
 * Host-scoped boot recovery invoked when a remote host connects and answers after boot; waits its turn if a pass is active. False: the host was not
 * answering when its turn came (it can drop while it waits), so nothing was looked at and the next connect must ask again.
 */
export async function autoRecoverHost(host: HostName, gapMs?: number, stoppedAt = nowMs()): Promise<boolean> {
  while (recoveryInProgress) {
    process.stderr.write(`daemon: auto-recover: queued host ${host} behind active recovery pass\n`)
    await new Promise<void>(go => pendingHostQueue.push(go))
  }
  try {
    if (!hostReadable(hosts.of({ host }))) return false
    await runAutoRecover({ gapMs, stoppedAt, host })
    return true
  } finally { drainPendingHostQueue() }
}

const drainPendingHostQueue = (): void => { pendingHostQueue.shift()?.() }

async function runAutoRecover(opts: { gapMs?: number; only?: ReadonlySet<string>; stoppedAt: number; host?: HostName }): Promise<void> {
  const { gapMs, only, stoppedAt, host } = opts
  if ((process.env.HYDRA_AUTO_RECOVER || '') !== '1') return
  if (recoveryInProgress) {
    if (only) process.stderr.write('daemon: auto-recover: deferred pass skipped, a recovery is in progress; its records wait for `recover` or the next boot\n')
    return
  }
  const allCandidates = [...registry.values()].filter(info => bootRecoveryCandidate(info) && (!only || only.has(info.sessionId)) && (!host || hosts.nameOf(info) === host))
  let candidates = allCandidates
  if (!process.env.SPAWN_CWD && (host === undefined || host === hosts.localName)) {
    const remote = allCandidates.filter(info => hosts.nameOf(info) !== hosts.localName)
    if (remote.length === 0) {
      process.stderr.write('daemon: auto-recover: SPAWN_CWD unset — skipping to avoid destroying dead records on a broken boot\n')
      await notifyOperator('⚠️ **Auto-recovery skipped** — `SPAWN_CWD` is unset, so the daemon booted without a sessions working dir. Dead worker sessions were left untouched (not lost). Set `SPAWN_CWD` and restart to recover them.')
      return
    }
    if (remote.length < allCandidates.length) {
      process.stderr.write('daemon: auto-recover: SPAWN_CWD unset — skipping local dead records; continuing remote candidates\n')
      await notifyOperator('⚠️ **Auto-recovery skipped local sessions** — `SPAWN_CWD` is unset, so local dead worker sessions were left untouched (not lost). Set `SPAWN_CWD` and restart to recover them.')
    }
    candidates = remote
  }
  const state = new Map(candidates.map(info => [info, hosts.of(info).view().liveness(info.tmuxName)]))
  if (host === undefined && !only) {
    for (const [info, s] of state) if (hosts.nameOf(info) !== hosts.localName && s !== 'unreachable') handledHostsAtBoot.add(hosts.nameOf(info))
  }
  const deferred = host ? [] : candidates.filter(info => state.get(info) === 'unreachable' && hosts.nameOf(info) === hosts.localName)
  const { revive: due, leftIdle } = splitIdle(candidates.filter(info => state.get(info) === 'dead'), stoppedAt, info => !!specialistForThread(info.threadId), info => threadRegistry.get(info.threadId)?.threadUrl)
  seedHeard(due)
  try {
    await revive(due, gapMs, leftIdle)
  } finally {
    if (deferred.length > 0 && only) {
      process.stderr.write(`daemon: auto-recover: tmux still not responding; ${deferred.length} dead record(s) left dead; \`recover\` or the next boot retries them\n`)
    } else if (deferred.length > 0) {
      process.stderr.write(`daemon: auto-recover: tmux not responding; ${deferred.length} dead record(s) deferred to one more pass in ${TMUX_HOLD_MS / 1000}s\n`)
      const ids = new Set(deferred.map(info => info.sessionId))
      recoveryDeps.later(() => autoRecoverAfterBoot(gapMs, ids, stoppedAt).catch(err => {
        process.stderr.write(`daemon: auto-recovery failed: ${err instanceof Error ? err.message : err}\n`)
      }), TMUX_HOLD_MS)
    }
  }
}

/**
 * The dead records boot recovery is about to revive, by name, each until its revive settles. Slack connects beside recovery,
 * so a new conversation can ask for a place first: a per-conversation specialist counts these against its `max_sessions`
 * (app/targets.ts), as it counts the sessions it has decided to start.
 */
const toRevive = new Map<string, SessionInfo>()
export const aboutToRevive = (): ReadonlyMap<string, SessionInfo> => toRevive

async function revive(deadInfos: SessionInfo[], gapMs: number | undefined, leftIdle: LeftIdle[] = []): Promise<void> {
  if (deadInfos.length === 0 && leftIdle.length === 0) return
  const gapLabel = gapMs ? ` (${formatRecoveryGap(gapMs)} gap)` : ''
  const promptPrefix = `You were recovered automatically after a system restart${gapLabel}. ${RECOVERY_REVERIFY_GUARD}`
  recoveryInProgress = true
  for (const info of deadInfos) toRevive.set(info.tmuxName, info)
  const results: Awaited<ReturnType<typeof recoverOne>>[] = []
  try {
    process.stderr.write(`daemon: auto-recover: ${deadInfos.length} dead session(s) to revive${leftIdle.length ? `; ${leftIdle.length} left dead, idle over a day` : ''}\n`)

    for (let i = 0; i < deadInfos.length; i += MAX_CONCURRENT) {
      const wave = deadInfos.slice(i, i + MAX_CONCURRENT)
      const settled = await Promise.allSettled(wave.map(async (info, j) => {
        if (j > 0) await new Promise(r => setTimeout(r, STAGGER_MS * j))
        try {
          return await recoverLocked(info, toRecoverInput(info, promptPrefix))
        } finally {
          toRevive.delete(info.tmuxName)
        }
      }))
      for (const s of settled) {
        if (s.status === 'fulfilled') results.push(s.value)
        else results.push({ name: '(unknown)', method: 'failed', reason: String(s.reason) })
      }
    }
    await postAutoRecoverySummary(results, gapMs, leftIdle)
  } finally {
    recoveryInProgress = false
    toRevive.clear()
  }
}
