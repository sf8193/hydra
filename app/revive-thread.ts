// reviveThread — the one cascade: decide → tear down → run (resume → fork → respawn).
// Every caller (resume, respawn, recover, boot recovery, deliver --revive, a specialist's refill, relaunch)
// runs this one copy so each carries the same deliverables, keeps the worktree, restores PR watches,
// tracks unstopped panes, and hands the dead session's children to its successor.
import { gateway } from '../infra/config.js'
import { markDead, registry, threadRegistry } from '../sessions/registry.js'
import { repointChildren } from '../sessions/lineage.js'
import type { ThreadMetadata, ThreadSessionEntry, SessionConversation, SessionInfo, SessionWorktree, SpawnOpts } from '../sessions/registry.js'
import type { Resumed } from './lifecycle/revive.js'
import { recoveryCarry, doSpawnSession, killSession, restoreIfNotStarted, tryResume, tryRespawn } from './session-lifecycle.js'
import type { SessionEnd } from './parent-notice.js'
import { keptNotice, moveKept, rehomeRecord, unlinkRehomed } from './thread-kept.js'
import { keepUnstoppedPane, killThenResume, unstoppedPaneRefusal } from './unstopped-pane.js'
import { baseNameFromBranch, safeSend } from '../infra/util.js'
import { hosts } from '../infra/host/pool.js'
import { resolveWorktree, type WorktreeRefusal } from './revive-worktree.js'
import { notifyOperator } from '../sessions/access.js'
import { deadSessionLabel, recoveryEntry, recoveryModel } from '../infra/recovery-selection.js'
import { recoveryEngine } from '../engines/history.js'
import { engineOfModel, parseIdleTtl } from '../shared/constants.js'
import { engineProfile } from '../shared/engines/index.js'
import { hostEngineRefusal } from './placement.js'
import { resolveEngine } from '../sessions/engine-instances.js'
import { UnconfirmedStopError, type ProviderId } from '../engines/engine-adapter.js'
import { activeBackoff, clearBackoff, recordFailure, type Backoff } from '../infra/recovery-backoff.js'
import { currentKickoff, getSpecialist, holdThreadLock, kickoffHash, sessionSpecialist } from '../sessions/specialists.js'
import { PolicyRefusal } from '../shared/launch-policy.js'
import { contestedReason, heldElsewhere, reviveIdentity, type ReviveIdentity } from './revive-identity.js'
import { LOCAL_HOST, type HostName } from '../shared/host-protocol.js'
import type { DeliverFailure } from '../shared/exit-codes.js'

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
  /** Asked after the worktree is settled, right before the orphan is torn down: a reason refuses then, with nothing torn down. */
  beforeTearDown?: () => Promise<string | undefined>
  /** The time left of the session's phase budget, carried to the new launch on every tier. */
  phaseBudgetMs?: number
}

export type ReviveMethod = 'resumed' | 'forked' | 'respawned'

/**
 * Tagged failure union replacing overlapping outcome booleans.
 * - `contested`: session belongs to one specialist, thread is now another's (nothing started).
 * - `held-elsewhere`: claimed name is held by a running session in `heldIn` (nothing started).
 * - `backoff`: refused while backing off before reaching the platform or tmux.
 * - `worktree`: worktree could not be reattached (`unavailable`) or is gone (`gone`).
 * - `preflight`: host/engine/CLI eligibility refused before tearing down a live orphan.
 * - `before-teardown`: caller's `beforeTearDown` declined right before tearing down the orphan.
 * - `unstopped-pane`: a pane could not be confirmed stopped; `fresh` is true only when it just failed (warn once).
 * - `busy`: another resume holds this conversation or engine home lock.
 * - `refused`: deterministic policy refusal from `hydra.toml` (does not advance back-off).
 * - `exhausted`: all allowed recovery tiers failed without a deterministic refusal or unstopped pane.
 */
export type ReviveFailure =
  | { kind: 'contested'; reason: string }
  | { kind: 'held-elsewhere'; reason: string; heldIn: string }
  | { kind: 'backoff'; reason: string; backoff: Backoff }
  | { kind: 'worktree'; reason: string; refusal: WorktreeRefusal; backoff?: Backoff }
  | { kind: 'preflight'; reason: string; transient: boolean; backoff?: Backoff }
  | { kind: 'before-teardown'; reason: string }
  | { kind: 'unstopped-pane'; reason: string; tmuxName: string; host: HostName; tornDown: boolean; fresh: boolean; backoff?: Backoff }
  | { kind: 'busy'; reason: string; tornDown: boolean }
  | { kind: 'refused'; reason: string; tornDown: boolean }
  | { kind: 'exhausted'; reason: string; tornDown: boolean; backoff?: Backoff }

export type ReviveOutcome =
  | { ok: true; result: Resumed; method: ReviveMethod; lastTmuxName: string }
  | { ok: false; lastTmuxName: string; failure: ReviveFailure }

/** Single owner of whether a chat caller displays `failure.reason` or its own all-tiers-failed fallback. */
export function reviveFailureMessage(failure: ReviveFailure, exhaustedFallback: string): string {
  return failure.kind === 'exhausted' ? exhaustedFallback : failure.reason
}

/** Single owner of the CLI/delivery exit code for a failed revive. */
export function reviveFailureExit(failure: ReviveFailure): 3 | 5 | 6 {
  if (failure.kind === 'contested' || failure.kind === 'held-elsewhere') return 3
  if (failure.kind === 'busy') return 5
  return 6
}

/** Maps a `ReviveFailure` to the corresponding `DeliverFailure` arm (`gone` / `deferred` / `failed`). */
export function deliverFailureForRevive(failure: ReviveFailure, prefix = ''): Extract<DeliverFailure, { kind: 'gone' | 'deferred' | 'failed' }> {
  const reason = prefix ? `${prefix}${failure.reason}` : failure.reason
  if (failure.kind === 'contested' || failure.kind === 'held-elsewhere') return { kind: 'gone', reason }
  if (failure.kind === 'busy') return { kind: 'deferred', reason }
  return { kind: 'failed', reason }
}

/** Whether the orphan was torn down before this failure occurred. */
export const wasTornDown = (failure: ReviveFailure): boolean => 'tornDown' in failure && failure.tornDown

/** Warn the thread and operator once when an automatic caller leaves an unstopped pane behind. */
export async function warnUnstoppedPane(
  threadId: string,
  failure: Extract<ReviveFailure, { kind: 'unstopped-pane' }>,
): Promise<void> {
  if (!failure.fresh) return
  await safeSend(threadId, `⚠️ ${failure.reason}`)
  await notifyOperator(`⚠️ Unstopped pane in thread ${threadId}: ${failure.reason}`)
}

/** The refusal a target backing off gets, or undefined. Checked before anything reaches the platform. */
export function backoffRefusal(key: string): { reason: string; backoff: Backoff } | undefined {
  const b = activeBackoff(key)
  if (!b) return undefined
  return { backoff: b, reason: `not retrying until ${new Date(b.nextAt).toTimeString().slice(0, 8)} (${b.failures} failure${b.failures === 1 ? '' : 's'}); last: ${b.lastError}` }
}

const errorText = (err: unknown): string => err instanceof Error ? err.message : String(err)

/** Said once in the thread when a specialist starts fresh because its kickoff changed: what happened, and what to do. */
const kickoffRestartNotice = (specialist: string): string =>
  `🔄 Specialist ${specialist} restarted fresh: its kickoff changed since this conversation began, so the old conversation is not continued. It starts from the new kickoff and reads this thread's history. If the kickoff is not what you meant, fix it and run \`hydra kill ${specialist}\`; the next message starts it again.`

type RevivePlan = {
  thread: ThreadMetadata
  entry?: ThreadSessionEntry
  dead?: SessionInfo
  lastTmuxName: string
  ownOf?: SessionConversation
  identity: ReviveIdentity
  cwd?: string
  limited: { ephemeral?: true; idleTtlMs?: number }
  budget: { phaseBudgetMs?: number }
  quiet: { quiet?: true }
  worktree?: SessionWorktree
  freshOnly: boolean
  engine: ProviderId
  carriedPolicy?: SessionInfo['policy']
  model?: string
  pinHost?: HostName
}

type DecideResult =
  | { kind: 'ready'; plan: RevivePlan }
  | { kind: 'failed'; lastTmuxName: string; failure: ReviveFailure }

type TearDownResult =
  | { kind: 'ok'; tornDown: boolean; claudeSessionId?: string }
  | { kind: 'failed'; failure: ReviveFailure }

/**
 * Stage 1 (decide): resolve identity, back-off, worktree, engine/model (stripping foreign models before
 * preflight), effective host, orphan eligibility, and any leftover unstopped pane. It also performs three
 * pre-teardown actions: stops a leftover unstopped pane, reattaches a pruned worktree, and records back-off
 * on refusal. Never tears down the live orphan and never reads `claudeSessionId` (which `ClaudeEngine.stop`
 * discovers lazily during teardown).
 */
async function decideRevive(req: ReviveRequest): Promise<DecideResult> {
  const { thread } = req
  const given = req.orphan?.info ?? req.dead
  const entry = req.entry
    ?? (given && thread.sessionHistory.findLast(h => h.sessionId === given.sessionId))
    ?? recoveryEntry(thread.sessionHistory)
  const dead = given ?? registry.get(entry?.sessionId ?? '') ?? registry.get(registry.getByThread(thread.threadId) ?? '')
  const lastTmuxName = entry?.tmuxName ?? dead?.tmuxName ?? thread.threadId.slice(0, 8)
  const fail = (failure: ReviveFailure): DecideResult => ({ kind: 'failed', lastTmuxName, failure })

  // The conversation it is the own session of (a fill names it; else its record's or, a kill deleted that, its history entry's): kept on every tier.
  const ownOf = req.conversation ?? dead?.conversation ?? entry?.conversation
  const identity = reviveIdentity(req, thread.threadId, lastTmuxName, (dead?.policy ?? entry?.policy)?.specialist, ownOf)
  const declared = identity.name !== undefined && identity.specialist !== undefined ? getSpecialist(identity.specialist) : undefined
  const cwd = req.cwd ?? declared?.workdir
  const idleMs = req.idleMs ?? (declared?.idle ? parseIdleTtl(declared.idle) : null)
  const limited = idleMs ? { ephemeral: true as const, idleTtlMs: idleMs } : {}
  const budget = req.phaseBudgetMs ? { phaseBudgetMs: req.phaseBudgetMs } : {}
  const quiet = req.silent ? { quiet: true as const } : {} // only a resume is quiet: the same conversation going on

  // One specialist's session is never revived into another's thread: refuse once, with both names and the fix.
  if (identity.contested) {
    return fail({ kind: 'contested', reason: contestedReason(identity.contested, 'it was not revived here') })
  }

  // The name is claimed on every tier: refuse once without counting toward back-off.
  const holder = identity.name !== undefined ? heldElsewhere(identity.name, thread.threadId) : undefined
  if (holder) {
    const repoint = identity.name === identity.specialist ? `, or point the specialist at it with 'hydra specialist set ${identity.name} --thread ${holder.threadId}'` : ''
    return fail({
      kind: 'held-elsewhere', heldIn: holder.threadId,
      reason: `a session named ${identity.name} is running in thread ${holder.threadId}, not this one${thread.threadId ? ` (${thread.threadId})` : ''}; kill it${repoint}`,
    })
  }

  // Stop any pane left running by an earlier UnconfirmedStopError before checking back-off, tearing down an orphan, or spawning.
  const stillRunning = await unstoppedPaneRefusal(thread)
  if (stillRunning) {
    return fail({
      kind: 'unstopped-pane', tmuxName: stillRunning.pane.tmuxName, host: hosts.nameOf(stillRunning.pane),
      tornDown: false, fresh: false, reason: stillRunning.reason,
    })
  }

  if (req.backoffKey && !req.ignoreBackoff) {
    const refusal = backoffRefusal(req.backoffKey)
    if (refusal) return fail({ kind: 'backoff', ...refusal })
  }

  // Where the revived session works, decided before anything is torn down: a refusal leaves everything as it was.
  const place = await resolveWorktree(dead, lastTmuxName, cwd)
  if (place.kind === 'refused') {
    const backoff = req.backoffKey ? recordFailure(req.backoffKey, place.reason) : undefined
    return fail({ kind: 'worktree', reason: place.reason, refusal: place.refusal, ...(backoff && { backoff }) })
  }
  const worktree = place.kind === 'ready' ? place.worktree : undefined
  const freshOnly = place.kind === 'fresh'

  // Resolve engine and model before preflight so a model belonging to another engine is stripped first.
  const engine = req.engine ?? recoveryEngine(entry, dead, req.declaredEngine)
  const carriedPolicy = dead?.policy ?? entry?.policy
  const wanted = req.model ?? sessionSpecialist({ threadId: thread.threadId, tmuxName: lastTmuxName, policy: carriedPolicy, conversation: ownOf })?.specialist.model
  const modelEngine = wanted && !req.engine ? engineOfModel(wanted) : undefined
  const foreignModel = modelEngine !== undefined && modelEngine !== engine
  if (foreignModel) {
    process.stderr.write(`daemon: revive ${lastTmuxName}: model ${wanted} belongs to the ${modelEngine} engine and this conversation runs on ${engine}, so it was not sent\n`)
  }
  const askedModel = foreignModel ? undefined : wanted
  const model = askedModel ?? recoveryModel(entry?.model ?? dead?.sessionMetadata?.model)

  // Pin both local and remote worktrees on respawnOnly so a multi-host fleet never moves a worktree across hosts.
  // With local as the only host there is nothing to place, so preflight local even when effectiveHost is unpinned.
  const pinnedWorktreeHost = worktree && dead ? hosts.nameOf(dead) : undefined
  const pinHost = req.respawnOnly ? pinnedWorktreeHost : undefined
  const effectiveHost = req.respawnOnly
    ? (pinnedWorktreeHost ?? (cwd ? LOCAL_HOST : undefined))
    : (req.orphan ? hosts.nameOf(req.orphan.info) : (dead ? hosts.nameOf(dead) : (cwd ? LOCAL_HOST : undefined)))
  const preflightHost = effectiveHost
    ?? (!engineProfile(engine).runsOnOtherHost || hosts.all().every(h => h.name === LOCAL_HOST) ? LOCAL_HOST : undefined)

  if (req.orphan && preflightHost !== undefined) {
    const preflight = hostEngineRefusal(preflightHost, engine, askedModel)
    if (preflight) {
      const backoff = req.backoffKey && preflight.transient ? recordFailure(req.backoffKey, preflight.refusal) : undefined
      return fail({ kind: 'preflight', reason: `start failed: ${preflight.refusal}`, transient: !!preflight.transient, ...(backoff && { backoff }) })
    }
  }

  return {
    kind: 'ready',
    plan: { thread, entry, dead, lastTmuxName, ownOf, identity, cwd, limited, budget, quiet, worktree, freshOnly, engine, carriedPolicy, model, pinHost },
  }
}

/**
 * Stage 2 (tear down): ask `beforeTearDown`, stop the live orphan (worktree and PR watches kept), mark it
 * dead, and explicitly return `claudeSessionId` read *after* teardown so Claude's lazy discovery inside
 * `ClaudeEngine.stop` is preserved across the stage boundary.
 */
async function tearDownOrphan(plan: RevivePlan, req: ReviveRequest): Promise<TearDownResult> {
  if (!req.orphan) {
    return { kind: 'ok', tornDown: false, claudeSessionId: plan.entry?.claudeSessionId ?? plan.dead?.claudeSessionId }
  }
  const notNow = await req.beforeTearDown?.()
  if (notNow) return { kind: 'failed', failure: { kind: 'before-teardown', reason: notNow } }
  process.stderr.write(`daemon: revive: tearing down orphaned ${req.orphan.info.tmuxName} first\n`)
  await killSession(req.orphan.info, req.orphan.reason, {
    ended: req.orphan.ended ?? 'died from crash',
    skipWorktreeDestroy: true,
    keepWatches: true,
    ...(req.silent && { silent: true }),
  })
  markDead(req.orphan.info, req.orphan.ended ?? 'died from crash')
  return { kind: 'ok', tornDown: true, claudeSessionId: plan.entry?.claudeSessionId ?? plan.dead?.claudeSessionId }
}

/**
 * Stage 3 (run): execute the revive cascade (tier 1 resume → tier 2 fork → tier 3 respawn, or a new thread)
 * under `restoreIfNotStarted`. Any `UnconfirmedStopError` on any tier persists `unstoppedPane` and halts
 * immediately so no further tier spawns a duplicate.
 */
async function runRevive(plan: RevivePlan, tornDown: boolean, claudeSessionId: string | undefined, req: ReviveRequest): Promise<ReviveOutcome> {
  const { thread, entry, dead, lastTmuxName, ownOf, identity, cwd, limited, budget, quiet, worktree, freshOnly, engine, carriedPolicy, model, pinHost } = plan
  const label = deadSessionLabel(entry, dead)
  // The `respawn` command is a fresh start: it carries no restrictions, parent or launch dir from the dead session.
  const carried = dead && !req.respawnOnly ? recoveryCarry(dead) : undefined
  // A kill deleted the record: the parent comes from the history entry, if that session still has a record (a crashed one keeps its record, and its revive reuses the id).
  const entryParent = !dead && !req.respawnOnly && entry?.parentId && registry.get(entry.parentId) ? entry.parentId : undefined
  const entryBlocks = !dead && !req.respawnOnly ? entry?.disallowedTools : undefined   // a read_only fork or spawn stays one
  // What the launch policy is read from when no record is left (a kill deleted it): the history entry's. Carried even by `respawn`,
  // which carries no restrictions: a restricted or write-confined thread whose specialist can no longer be resolved refuses, whichever way it is revived.
  // The kickoff the conversation was born under, from its record or (a kill deleted that) its history entry. Carried by a resume or fork.
  const bornKickoff = dead?.kickoffHash ?? entry?.kickoffHash
  // A specialist's session answers to nobody and owes no report: it is the stable address a sender means, not a child of whoever opened its
  // thread. So a fill into a thread another session held takes not that session's parent (the report it owed is armed only with a parent: spawn-stages);
  // `null` is "no parent" (absent would let a legacy record's name-matched parent come back).
  const ownerless = identity.specialist !== undefined ? { parentId: null } : undefined
  const sameCount = req.silent && dead?.respawnCount !== undefined ? { respawnCount: dead.respawnCount } : undefined  // a silent relaunch keeps the count: the title stays
  const carriedOut = carried || entryParent || entryBlocks || carriedPolicy || bornKickoff || ownerless || sameCount
    ? { ...carried, ...(entryParent && { parentId: entryParent }), ...(entryBlocks && { disallowedTools: entryBlocks }), ...(carriedPolicy && { policy: carriedPolicy }), ...(bornKickoff && { kickoffHash: bornKickoff }), ...ownerless, ...sameCount, sessionName: lastTmuxName }
    : undefined
  // A specialist's kickoff is its definition: a conversation born under another kickoff is not continued under this one.
  // A conversation with no stored hash (born before it was kept) is taken as unchanged.
  const specialistId = identity.specialist ?? carriedPolicy?.specialist
  const kickoff = currentKickoff(specialistId)
  const kickoffChanged = !req.respawnOnly && bornKickoff !== undefined && kickoff !== undefined && bornKickoff !== kickoff.hash
  // A conversation its specialist's kill_and_respawn replaced is never continued, by any caller: that would bring back the context the restart dropped.
  const restartedFresh = entry?.restartedFresh === true
  const keep = worktree ? { preserveWorktree: true, reuseWorktree: worktree } : {}
  const named = identity.name !== undefined ? { name: identity.name } : {}
  const reuse = identity.reuseName !== undefined ? { reuseName: identity.reuseName } : {}
  // Whom the revived session acts for is passed through; its launch policy is decided, and a conversation born under
  // another policy refused, in one place: doSpawnSession.
  const acting = { ...(identity.specialist !== undefined && { specialist: identity.specialist }), ...(ownOf && { conversation: ownOf }) }
  const origin = { ...(req.initiator && { initiator: req.initiator }), ...(req.trigger && { trigger: req.trigger }) }
  const pinnedHostOpt = pinHost ? { host: pinHost } : {}

  // Hold the worktree branch's base name for the whole cascade, so a concurrent spawn can't pick and `branch -D` it.
  // A name this revive claims needs no reservation and must not get one, or the claim would refuse it.
  const reserve = (n: string): boolean => n !== identity.name && !registry.reservedNames.has(n) && (registry.reservedNames.add(n), true)
  const reservedName = worktree && dead ? (worktree.branch.startsWith('wt/') ? baseNameFromBranch(worktree.branch) : dead.tmuxName) : undefined
  const reservedBranch = reservedName !== undefined && reserve(reservedName)

  let into = thread.threadId   // where the next tier starts: the thread a failed resume was rehomed to, once there is one
  let releaseInto: (() => void) | undefined
  let busy = false
  let lastError: string | undefined
  let lastRefused = false
  let unstopped: { tmuxName: string; host: HostName; message: string } | undefined
  let revived: Extract<ReviveOutcome, { ok: true }> | undefined

  try {
    revived = req.newThreadIn ? await respawnInNewThread(req.newThreadIn) : await restoreIfNotStarted(dead, async () => {
      const started = await cascade()
      if (!started && dead && into !== thread.threadId) rehomeRecord(dead, into)   // it is put back where its state and its crash are
      return started
    }, 'revive')
  } finally {
    if (reservedBranch) registry.reservedNames.delete(reservedName!)
    releaseInto?.()
  }

  if (revived) {
    if (kickoffChanged && !req.newThreadIn && revived.method === 'respawned') await safeSend(revived.result.threadId, kickoffRestartNotice(specialistId!))
    const old = dead ?? (entry && { sessionId: entry.sessionId, tmuxName: entry.tmuxName, createdAt: entry.startedAt })
    if (old) repointChildren(old, revived.result.sessionId)
    if (req.backoffKey) clearBackoff(req.backoffKey)
    return revived
  }

  // A thread's back-off goes with it: the next try asks the new id's.
  const backoffKey = req.backoffKey === thread.threadId ? into : req.backoffKey
  if (unstopped) {
    const backoff = backoffKey ? recordFailure(backoffKey, unstopped.message) : undefined
    return {
      ok: false, lastTmuxName,
      failure: { kind: 'unstopped-pane', tmuxName: unstopped.tmuxName, host: unstopped.host, tornDown, fresh: true, ...(backoff && { backoff }), reason: unstopped.message },
    }
  }

  if (busy) {
    return { ok: false, lastTmuxName, failure: { kind: 'busy', tornDown, reason: 'a resume of this session is already in progress' } }
  }

  const reason = lastError ? `start failed: ${lastError}` : 'all recovery methods failed'
  if (lastRefused) {
    return { ok: false, lastTmuxName, failure: { kind: 'refused', tornDown, reason } }
  }

  const backoff = backoffKey ? recordFailure(backoffKey, lastError ?? 'all recovery methods failed') : undefined
  return { ok: false, lastTmuxName, failure: { kind: 'exhausted', tornDown, ...(backoff && { backoff }), reason } }

  function ok(result: Resumed, method: ReviveMethod): Extract<ReviveOutcome, { ok: true }> {
    return { ok: true, result, method, lastTmuxName }
  }

  function handleTierError(err: unknown, what: string): 'halt' | 'continue' {
    if (err instanceof UnconfirmedStopError) {
      const host = hosts.nameOf(err.pane)
      const message = `${errorText(err)}. ${killThenResume(err.pane)}`
      keepUnstoppedPane(threadRegistry.get(into) ?? thread, err.pane)
      unstopped = { tmuxName: err.pane.tmuxName, host, message }
      process.stderr.write(`daemon: ${what} failed (stop unconfirmed for ${err.pane.tmuxName}): ${err}\n`)
      return 'halt'
    }
    lastError = errorText(err)
    lastRefused = err instanceof PolicyRefusal
    return 'continue'
  }

  async function cascade(): Promise<Extract<ReviveOutcome, { ok: true }> | undefined> {
    const recoveryPlan = resolveEngine(engine).recoveryPlan({
      tmuxName: lastTmuxName, claudeSessionId,
      codexThreadId: entry?.codexThreadId ?? dead?.codexThreadId,
      codexHomeName: entry?.codexHomeName ?? dead?.codexHomeName,
      sessionId: entry?.sessionId ?? dead?.sessionId,
    })
    const shared = { engine, ...(req.respawnOnly ? { inheritedLabel: label } : { label }), ...(carriedOut && { carryOver: carriedOut }), ...keep, ...named, ...acting, ...origin, ...limited, ...budget, ...pinnedHostOpt }
    const common = { model, ...shared }

    // The gate reads both ids (PINNED R9: a mixed-ID record logs both tier failures, then respawns).
    if (kickoffChanged) process.stderr.write(`daemon: revive ${lastTmuxName}: the kickoff of ${specialistId} changed since this conversation began, so it is not resumed or forked\n`)
    if (restartedFresh && !req.respawnOnly) process.stderr.write(`daemon: revive ${lastTmuxName}: this conversation was restarted fresh (handoff_protocol = "kill_and_respawn"), so it is not resumed or forked\n`)
    if (!req.respawnOnly && !freshOnly && !kickoffChanged && !restartedFresh && (claudeSessionId || entry?.codexThreadId || dead?.codexThreadId || recoveryPlan.resume)) {
      let result: Resumed | null = null
      const r = recoveryPlan.resume
      if (r?.kind === 'await-bridge') {
        result = await recoveryDeps.tryResume({
          topic: thread.topic, threadId: thread.threadId, claudeSessionId: r.resumeFrom, threadUrl: thread.threadUrl, model, label,
          ...reuse, ...named, ...acting, ...limited,
          ...(worktree && { worktree, preserveWorktree: true }), ...(carriedOut && { carryOver: carriedOut }), ...budget, ...quiet,
          // Held to the end of the cascade: a `resume` typed there must not start beside the next tier.
          onRehomed: async id => { into = id; releaseInto = await holdThreadLock(id) },
        })
        if (!result && into !== thread.threadId && !await gateway.threadExists(into)) {
          lastError = `its new thread ${into} was deleted while it started`
          unlinkRehomed(into)
          into = thread.threadId
          return undefined
        }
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
          if (handleTierError(err, what) === 'halt') return undefined
          process.stderr.write(`daemon: ${what} failed: ${err}\n`)
        } finally {
          for (const k of locks) activeResumeLocks.delete(k)
          if (reservedHome) registry.reservedNames.delete(homeKey!)
        }
      }
      if (result) return ok(result, 'resumed')
      process.stderr.write(`daemon: resume tier 1 (--resume) failed for ${lastTmuxName}, trying fork-from-dead\n`)

      try {
        if (!recoveryPlan.fork) throw new Error('cannot fork this session')
        return ok(await recoveryDeps.doSpawnSession(thread.topic, undefined, undefined, {
          ...common, existingThreadId: into, forkFrom: recoveryPlan.fork, ...(req.promptPrefix && { promptPrefix: req.promptPrefix }),
        }), 'forked')
      } catch (err) {
        if (handleTierError(err, `resume tier 2 (fork-from-dead) for ${lastTmuxName}`) === 'halt') return undefined
        process.stderr.write(`daemon: resume tier 2 (fork-from-dead) failed for ${lastTmuxName}, falling back to respawn\n`)
      }
    }

    if (kickoffChanged || restartedFresh) delete thread.plan
    try {
      const { prompt, kickoffHash: bornUnder } = respawnPrompt()
      const result = await recoveryDeps.tryRespawn(into, prompt, restartedFresh ? undefined : entry?.tmuxName ?? dead?.tmuxName, model, {
        ...shared, ...(bornUnder && { kickoffHash: bornUnder }), ...req.respawnOpts, ...(req.promptPrefix && { promptPrefix: req.promptPrefix }), ...(cwd && { cwd }),
      })
      if (result) return ok(result, 'respawned')
    } catch (err) {
      handleTierError(err, `revive tier 3 (respawn) for ${lastTmuxName}`)
      if (!unstopped) process.stderr.write(`daemon: revive tier 3 (respawn) failed for ${lastTmuxName}: ${lastError}\n`)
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
        model, engine, label, carryOver: carriedOut, ...(bornUnder && { kickoffHash: bornUnder }), ...(kept && { promptPrefix: kept }), ...keep, ...named, ...acting, ...origin, ...limited, ...(cwd && { cwd }), ...pinnedHostOpt,
      })
      moveKept(thread.threadId, spawned.threadId, lastTmuxName)
      return ok(spawned, 'respawned')
    } catch (err) {
      handleTierError(err, `revive ${lastTmuxName}: a new thread in ${channel}`)
      if (!unstopped) process.stderr.write(`daemon: revive ${lastTmuxName}: a new thread in ${channel} failed: ${lastError}\n`)
      return undefined
    }
  }

  function respawnPrompt(): { prompt: string; kickoffHash?: string } {
    if (typeof req.respawnTopic === 'string') return { prompt: req.respawnTopic }
    if (typeof req.respawnTopic === 'function') { const prompt = req.respawnTopic(); return { prompt, kickoffHash: kickoffHash(prompt) } }
    return kickoff ? { prompt: kickoff.text, kickoffHash: kickoff.hash } : { prompt: thread.topic }
  }
}

/**
 * Put a session back in a thread whose session is gone: decide → tear down orphan (if any) → run cascade.
 * The caller holds the thread's target lock and has checked occupancy: this never looks for a live session.
 */
export async function reviveThread(req: ReviveRequest): Promise<ReviveOutcome> {
  const decision = await decideRevive(req)
  if (decision.kind === 'failed') return { ok: false, lastTmuxName: decision.lastTmuxName, failure: decision.failure }
  const torn = await tearDownOrphan(decision.plan, req)
  if (torn.kind === 'failed') return { ok: false, lastTmuxName: decision.plan.lastTmuxName, failure: torn.failure }
  return runRevive(decision.plan, torn.tornDown, torn.claudeSessionId, req)
}
