// Post-reboot / crash recovery engine — extracted from commands/global.ts so the commands
// layer stays a thin orchestration shell and the worktree-manager/pr-watch imports live at the
// lifecycle layer (alongside session-lifecycle) rather than crossing into commands.
//
// Manual `recover [name]` (handleRecoverIntercept, router-dispatched) and automatic post-reboot
// recovery (autoRecoverAfterBoot, boot-wired in daemon.ts) share the recoverOne cascade,
// work-key dedup, and the single-flight guard here.
import { existsSync } from 'fs'
import { gateway } from '../infra/config.js'
import { markDead, registry, repointChildren, threadRegistry } from '../sessions/registry.js'
import { emojiOfName } from '../sessions/anchor-state.js'
import type { ThreadMetadata, ThreadSessionEntry, SessionInfo, SessionWorktree, SpawnOpts, SpawnResult } from '../sessions/registry.js'
import { carryOver, doSpawnSession, killSession, restoreIfNotStarted, tryResume, tryRespawn, RECOVERY_REVERIFY_GUARD } from './session-lifecycle.js'
import { baseNameFromBranch, safeSend } from '../infra/util.js'
import { tmuxSessionState, TMUX_HOLD_MS } from '../infra/tmux.js'
import { occupancy } from '../sessions/session-reachability.js'
import { occupied } from '../sessions/occupancy.js'
import { unwatchBySession } from '../connectors/github/pr-watch.js'
import { reattachWorktree } from '../infra/worktree-manager.js'
import { dedupForRecovery } from './recovery-dedup.js'
import { notifyOperator } from '../sessions/access.js'
import { deadSessionLabel, recoveryEntry, recoveryModel } from '../infra/recovery-selection.js'
import { recoveryEngine } from '../engines/history.js'
import { engineOfModel, parseIdleTtl } from '../shared/constants.js'
import { resolveEngine } from '../sessions/engine-instances.js'
import type { ProviderId } from '../engines/engine-adapter.js'
import { activeBackoff, clearBackoff, recordFailure, type Backoff } from '../infra/recovery-backoff.js'
import { conversationSpecialistOf, currentKickoff, getSpecialist, isSpecialistName, kickoffHash, specialistForThread, targetKeyForThread, withTargetLock, withThreadLock } from '../sessions/specialists.js'
import { resumeIdleLimit } from '../sessions/idle-limit.js'
import { leftIdleLines, leftIdleNote, markListed, seedHeard, splitIdle, type LeftIdle } from './recover-idle.js'
import { PolicyRefusal } from '../shared/launch-policy.js'
import { currentHydraConfig } from '../infra/hydra-config.js'
import { declaredSpecialist } from '../config/types.js'
import { isPlainWorker } from '../shared/policy-record.js'
import type { InboundMessage } from '../gateways/gateway.js'

// ---------------------------------------------------------------------------
// reviveThread — the one cascade: resume → fork → respawn
// ---------------------------------------------------------------------------

// Recovery executors, swappable in tests (same pattern as reply-guard's deps). `later`: auto-recovery's one retry.
type RecoveryDeps = { tryResume: typeof tryResume; doSpawnSession: typeof doSpawnSession; tryRespawn: typeof tryRespawn; later: (fn: () => Promise<void>, ms: number) => void }
const defaultRecoveryDeps: RecoveryDeps = { tryResume, doSpawnSession, tryRespawn, later: (fn, ms) => { setTimeout(() => void fn(), ms).unref() } }
let recoveryDeps: RecoveryDeps = defaultRecoveryDeps
export function _setRecoveryDeps(custom: Partial<RecoveryDeps>): void { recoveryDeps = { ...defaultRecoveryDeps, ...custom } }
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
  orphan?: { info: SessionInfo; reason: string }
  /** Skip resume and fork: a fresh session that reads the thread (the `respawn` command). */
  respawnOnly?: boolean
  /** The thread is gone: open a new one in this channel. Respawn tier only; the history is not there to read. */
  newThreadIn?: string
  /** The respawn tier's prompt. A string is the caller's own words. A function is a specialist's kickoff, read only if that tier runs
   *  (a broken kickoff must not stop a resume). Default: the kickoff of the specialist whose thread this is, else the thread's topic. */
  respawnTopic?: string | (() => string)
  /** A specialist's name, claimed on every tier. Absent: worked out by reviveIdentity. */
  name?: string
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
  /** Back-off key (a specialist name, or the thread id): refuse while it backs off, and count a failure toward it. */
  backoffKey?: string
  /** An operator asking by hand: not held back by the back-off (a failure still counts). */
  ignoreBackoff?: boolean
}

/** Why a revive was refused for its worktree: `unavailable`, the folder could not be put back just now (its branch is still
 *  there); `gone`, the folder and its branch are both gone and the caller named no folder for a fresh start. */
export type WorktreeRefusal = 'unavailable' | 'gone'

/** Where a revived session works: `ready`, its worktree (on disk now) or none (it never had one); `fresh`, a new start in the
 *  caller's folder, its worktree and branch being gone; `refused`, nowhere, with why. */
export type RevivePlace =
  | { kind: 'ready'; worktree?: SessionWorktree }
  | { kind: 'fresh' }
  | { kind: 'refused'; refusal: WorktreeRefusal; reason: string }

/**
 * The one place that decides where a revived session works. A session that had a worktree works there and nowhere else: a
 * folder pruned while it was dead is put back on its branch; if that cannot be done just now (the branch is still there) the
 * revive is refused and can be tried again. If the branch is gone too, there is nothing to continue: a caller that names a folder
 * for a fresh start (`freshIn`, a specialist's workdir) gets a fresh start there, and any other is refused. Never the main
 * checkout, where a fresh agent would edit the shared tree. It changes nothing: a refusal leaves everything as it was.
 */
export async function resolveWorktree(dead: SessionInfo | undefined, name: string, freshIn?: string): Promise<RevivePlace> {
  const wt = dead?.worktree
  if (!wt || existsSync(wt.path)) return { kind: 'ready', worktree: wt }
  const st = await reattachWorktree(wt.repo, wt.path, wt.branch)
  if (st === 'attached') return { kind: 'ready', worktree: wt }
  if (st === 'failed') {
    process.stderr.write(`daemon: revive ${name}: worktree ${wt.path} is missing and could not be put back on ${wt.branch} just now — not revived\n`)
    return { kind: 'refused', refusal: 'unavailable', reason: `the session's worktree ${wt.path} is missing and could not be put back just now (branch ${wt.branch} is still there), so it was not revived. It is never started in the main checkout instead: try again shortly` }
  }
  if (freshIn) {
    process.stderr.write(`daemon: revive ${name}: worktree ${wt.path} and branch ${wt.branch} are gone — a fresh start in ${freshIn}\n`)
    return { kind: 'fresh' }
  }
  process.stderr.write(`daemon: revive ${name}: worktree ${wt.path} and branch ${wt.branch} are gone — not revived\n`)
  return { kind: 'refused', refusal: 'gone', reason: `the session's worktree ${wt.path} and branch ${wt.branch} are both gone (merged or pruned?), so it was not revived: a session that worked in a worktree is never restarted in the main checkout. Spawn a new session for further work` }
}

/** Who a revived session is: the specialist it acts for, and its name: one it claims (`name`, refused if held), its own old name
 *  kept if still free (`reuseName`), or neither (a catalog name). */
export type ReviveIdentity = { specialist?: string; name?: string; reuseName?: string }

/**
 * Who a revived session is, decided once for every tier and every caller. A fill names both. Otherwise the session's own record
 * decides before the thread does, as specialistOf and resolvePolicy order it: the conversation's specialist for a per-conversation
 * session (`<id>_<key>`), else the one its stored policy was born for (`bornFor`), else the one whose thread this is. So a restricted
 * session in a thread another specialist now points at stays its own specialist's, and restricted. A specialist's names are
 * claimed, never reused: its id while the thread is still the specialist's, a conversation's `<id>_<key>` while this thread is
 * still that conversation's. A dead record in an old thread its specialist or conversation has since left is no longer it, and
 * gets a catalog name. Any other session keeps its old name when nothing else holds it.
 */
export function reviveIdentity(req: Pick<ReviveRequest, 'name' | 'specialist'>, threadId: string, lastTmuxName: string, bornFor?: string): ReviveIdentity {
  if (req.name) return { name: req.name, ...(req.specialist !== undefined && { specialist: req.specialist }) }
  const pointed = specialistForThread(threadId)
  const conversation = conversationSpecialistOf(lastTmuxName)
  // A stored policy names the id the session was born under: read it as the specialist's id now (renamed_from followed).
  const born = bornFor === undefined ? undefined : declaredSpecialist(currentHydraConfig(), bornFor)?.id ?? bornFor
  const specialist = req.specialist ?? conversation ?? born ?? pointed
  const own = conversation === undefined && !isSpecialistName(lastTmuxName) ? { reuseName: lastTmuxName } : {}
  if (specialist === undefined) return own
  if (conversation === specialist && (lastThreadOf(lastTmuxName) ?? threadId) === threadId) return { specialist, name: lastTmuxName }
  if (pointed === specialist) return { specialist, name: specialist }
  return { specialist, ...own }
}

/** The thread a session of this name lives in, or last lived in (its record is gone once it is killed or reaped). */
export function lastThreadOf(name: string): string | undefined {
  const rec = registry.findByName(name)
  if (rec) return rec.threadId
  let last: { threadId: string; at: number } | undefined
  for (const t of threadRegistry.threads.values()) {
    for (const h of t.sessionHistory) {
      const at = h.endedAt ?? h.startedAt
      if (h.tmuxName === name && (!last || at > last.at)) last = { threadId: t.threadId, at }
    }
  }
  return last?.threadId
}

/** A running session that holds `name` in another thread: a revive that claims the name is refused while it runs. */
function heldElsewhere(name: string, threadId: string): SessionInfo | undefined {
  return [...registry.values()].find(i => i.tmuxName === name && i.threadId !== threadId && occupied(occupancy(i)))
}

export type ReviveMethod = 'resumed' | 'forked' | 'respawned'
export type ReviveOutcome =
  | { ok: true; result: SpawnResult & { bridgeOrphan?: boolean }; method: ReviveMethod; lastTmuxName: string }
  /** `busy`: another resume holds this conversation; `backoff`: refused, or this failure started/extended one;
   *  `worktree`: refused for its worktree before anything was torn down or started, and `reason` says why, for the operator;
   *  `heldIn`: refused before anything started, because a running session in that thread holds the name this revive claims. */
  | { ok: false; reason: string; lastTmuxName: string; busy?: true; backoff?: Backoff; worktree?: WorktreeRefusal; heldIn?: string }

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
  const identity = reviveIdentity(req, thread.threadId, lastTmuxName, (dead?.policy ?? entry?.policy)?.specialist)
  // What a fill takes from the specialist's declaration, every revive that claims its name takes too: where a fresh start works, and how long it may idle.
  const declared = identity.name !== undefined && identity.specialist !== undefined ? getSpecialist(identity.specialist) : undefined
  const cwd = req.cwd ?? declared?.workdir
  const idleMs = req.idleMs ?? (declared?.idle ? parseIdleTtl(declared.idle) : null)

  // The name is claimed on every tier, so a session holding it elsewhere would fail each one: refuse once, with the fix, and do not
  // count it toward the back-off (a session started under the name before only the specialist claimed it, or a pointer write that failed).
  const holder = identity.name !== undefined ? heldElsewhere(identity.name, thread.threadId) : undefined
  if (holder) {
    const repoint = identity.name === identity.specialist ? `, or point the specialist at it with 'hydra specialist set ${identity.name} --thread ${holder.threadId}'` : ''
    return { ok: false, lastTmuxName, heldIn: holder.threadId, reason: `a session named ${identity.name} is running in thread ${holder.threadId}, not this one${thread.threadId ? ` (${thread.threadId})` : ''}; kill it${repoint}` }
  }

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

  if (req.orphan) {
    process.stderr.write(`daemon: revive: tearing down orphaned ${req.orphan.info.tmuxName} first\n`)
    await killSession(req.orphan.info, req.orphan.reason, { ended: 'died from crash', skipWorktreeDestroy: true, keepWatches: true })
    markDead(req.orphan.info)
  }

  const engine = req.engine ?? recoveryEngine(entry, dead, req.declaredEngine)
  // A model another engine runs (a specialist's alias, while its history is on a different engine) is not sent to this one: the history's own is.
  const modelEngine = req.model && !req.engine ? engineOfModel(req.model) : undefined
  const foreignModel = modelEngine !== undefined && modelEngine !== engine
  if (foreignModel) process.stderr.write(`daemon: revive ${lastTmuxName}: model ${req.model} belongs to the ${modelEngine} engine and this conversation runs on ${engine}, so it was not sent\n`)
  const askedModel = foreignModel ? undefined : req.model
  const model = askedModel ?? recoveryModel(entry?.model ?? dead?.sessionMetadata?.model)
  const label = deadSessionLabel(entry, dead)
  const claudeSessionId = entry?.claudeSessionId ?? dead?.claudeSessionId
  // The `respawn` command is a fresh start: it carries no restrictions, parent or launch dir from the dead session.
  const carried = dead && !req.respawnOnly ? carryOver(dead) : undefined
  // What the launch policy is read from when no record is left (a kill deleted it): the history entry's. Carried even by `respawn`,
  // which carries no restrictions: a restricted or write-confined thread whose specialist can no longer be resolved refuses, whichever way it is revived.
  const carriedPolicy = dead?.policy ?? entry?.policy
  // The kickoff the conversation was born under, from its record or (a kill deleted that) its history entry. Carried by a resume or fork.
  const bornKickoff = dead?.kickoffHash ?? entry?.kickoffHash
  const carriedOut = carried || carriedPolicy || bornKickoff ? { ...carried, ...(carriedPolicy && { policy: carriedPolicy }), ...(bornKickoff && { kickoffHash: bornKickoff }), sessionName: lastTmuxName } : undefined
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
  const acting = identity.specialist !== undefined ? { specialist: identity.specialist } : {}
  const origin = { ...(req.initiator && { initiator: req.initiator }), ...(req.trigger && { trigger: req.trigger }) }

  // Hold the worktree branch's base name for the whole cascade, so a concurrent spawn can't pick it (freed when
  // the dead record is replaced) and `branch -D` the branch this revive preserves. The branch's BASE name is the
  // token pickSessionName derives and createWorktree's stale cleanup targets; after an earlier recovery it is not
  // the tmuxName. A name this revive claims (a specialist's id or a conversation's) needs no reservation and must not get one, or the claim
  // would refuse it: only the specialist claims it, under its own lock, and the catalog never hands it out.
  const reserve = (n: string): boolean => n !== identity.name && (registry.reservedNames.add(n), true)
  const reservedName = worktree ? (worktree.branch.startsWith('wt/') ? baseNameFromBranch(worktree.branch) : dead!.tmuxName) : undefined
  const reservedBranch = reservedName !== undefined && reserve(reservedName)
  let busy = false
  let lastError: string | undefined
  let lastRefused = false   // the last tier failed with a refusal hydra.toml caused (a policy that cannot be read or satisfied), not a fault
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
    if (idleMs) limitIdle(revived.result.sessionId, idleMs)
    return revived
  }
  if (busy) return { ok: false, busy: true, lastTmuxName, reason: 'a resume of this session is already in progress' }

  // Total failure: `restoreIfNotStarted` put the dead record back (its PR watches deliver to the thread, and stayed).
  // A refusal hydra.toml caused is not a failure to back off from: once the operator fixes the config, the next revive must run.
  const backoff = req.backoffKey && !lastRefused ? recordFailure(req.backoffKey, lastError ?? 'all recovery methods failed') : undefined
  return { ok: false, lastTmuxName, reason: lastError ? `start failed: ${lastError}` : 'all recovery methods failed', ...(backoff && { backoff }) }

  function ok(result: SpawnResult & { bridgeOrphan?: boolean }, method: ReviveMethod): Extract<ReviveOutcome, { ok: true }> {
    return { ok: true, result, method, lastTmuxName }
  }

  async function cascade(): Promise<Extract<ReviveOutcome, { ok: true }> | undefined> {
    const plan = resolveEngine(engine).recoveryPlan({
      tmuxName: lastTmuxName, claudeSessionId,
      codexThreadId: entry?.codexThreadId ?? dead?.codexThreadId,
      codexHomeName: entry?.codexHomeName ?? dead?.codexHomeName,
      sessionId: entry?.sessionId,
    })
    const prefix = req.promptPrefix ?? RECOVERY_REVERIFY_GUARD
    // The `respawn` command hands the dead session's bucket down (a template or a flag on the topic wins); a revive keeps it.
    const shared = { engine, ...(req.respawnOnly ? { inheritedLabel: label } : { label }), ...(carriedOut && { carryOver: carriedOut }), ...keep, ...named, ...acting, ...origin }
    const common = { model, ...shared }

    // The gate reads both ids (PINNED R9: a mixed-ID record logs both tier failures, then respawns).
    if (kickoffChanged) process.stderr.write(`daemon: revive ${lastTmuxName}: the kickoff of ${specialistId} changed since this conversation began, so it is not resumed or forked\n`)
    if (restartedFresh && !req.respawnOnly) process.stderr.write(`daemon: revive ${lastTmuxName}: this conversation was restarted fresh (handoff_protocol = "kill_and_respawn"), so it is not resumed or forked\n`)
    if (!req.respawnOnly && !freshOnly && !kickoffChanged && !restartedFresh && (claudeSessionId || entry?.codexThreadId || dead?.codexThreadId || plan.resume)) {
      let result: (SpawnResult & { bridgeOrphan?: boolean }) | null = null
      const r = plan.resume
      if (r?.kind === 'await-bridge') {
        result = await recoveryDeps.tryResume({
          topic: thread.topic, threadId: thread.threadId, claudeSessionId: r.resumeFrom, threadUrl: thread.threadUrl, model, label,
          ...reuse, ...named, ...acting,
          ...(worktree && { worktree, preserveWorktree: true }), ...(carriedOut && { carryOver: carriedOut }),
        })
      } else if (r && 'resumeSession' in r) {
        // The reservation is the lock: two resumes of one dead session would each continue its conversation or copy its file into a live session.
        const from = r.resumeSession.fromSessionId
        if (registry.reservedNames.has(from)) { busy = true; return undefined }
        const held = reserve(from)
        try {
          result = await recoveryDeps.doSpawnSession(thread.topic, undefined, undefined, {
            ...common, existingThreadId: thread.threadId, resumeSession: r.resumeSession, preserveWorktree: true, promptPrefix: prefix,
          })
        } catch (err) {
          process.stderr.write(`daemon: ${engine} resume of session ${from} failed: ${err}\n`)
          lastError = errorText(err); lastRefused = err instanceof PolicyRefusal
        } finally {
          if (held) registry.reservedNames.delete(from)
        }
      } else if (r && 'resumeCodex' in r) {
        // A held home means another resume (or spawn) is mid-launch on it; a second would double-launch the same
        // CODEX_HOME. Hold the home's name across the kill → launch → persist window.
        const home = r.resumeCodex.homeName
        if (registry.reservedNames.has(home)) { busy = true; return undefined }
        const held = reserve(home)
        try {
          result = await recoveryDeps.doSpawnSession(thread.topic, undefined, undefined, {
            ...common, existingThreadId: thread.threadId, resumeCodex: r.resumeCodex, promptPrefix: prefix,
          })
        } catch (err) {
          process.stderr.write(`daemon: codex resume of ${r.resumeCodex.threadId} in home ${home} failed: ${err}\n`)
          lastError = errorText(err); lastRefused = err instanceof PolicyRefusal
        } finally {
          if (held) registry.reservedNames.delete(home)
        }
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
      return ok(await recoveryDeps.doSpawnSession(prompt, channel, undefined, {
        model, engine, label, carryOver: carriedOut, ...(bornUnder && { kickoffHash: bornUnder }), ...keep, ...named, ...acting, ...origin, ...(cwd && { cwd }),
      }), 'respawned')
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

/** A specialist with `idle` set: its revived session ends when quiet, on every tier (nudged, then reaped: idle-limit.ts). */
function limitIdle(sessionId: string, idleMs: number): void {
  const info = registry.get(sessionId)
  if (!info) return
  info.ephemeral = true
  info.idleTtlMs = idleMs
  registry.persist()
  resumeIdleLimit(sessionId)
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
 * the thread's lock: an orphan is reported (exit 4), never revived over; someone home is left alone; a thread backing
 * off is refused before the platform is asked; otherwise, while the platform still has the thread, a session is
 * revived there with the plain resume prompt, even when hydra has no record of the thread. A deleted thread is exit 3.
 */
export function reviveThreadForDelivery(threadId: string, initiator?: string, wanted?: () => boolean): Promise<ThreadReviveResult> {
  return withThreadLock(threadId, async () => {
    const home = registry.get(registry.getByThread(threadId) ?? '')
    const occ = occupancy(home)
    if (occ === 'orphaned') return { ok: false, exit: 4, reason: `${home!.tmuxName} is running but not connected; resume it in the thread, or kill it to restart` }
    if (occupied(occ)) return { ok: true, revived: false }
    const refusal = backoffRefusal(threadId)
    if (refusal) return { ok: false, exit: 6, reason: refusal.reason }
    // An id the platform cannot address is no deleted thread. A record that stored one (a session id where a thread id belongs) is revived into
    // a fresh thread (doSpawnSession rehomes it); an id nobody stored has nothing to revive.
    if (!gateway.isThreadId(threadId)) {
      if (!home && !threadRegistry.has(threadId)) return { ok: false, exit: 3, reason: `"${threadId}" is not a ${gateway.platform} thread id, and no session sits in it` }
    } else if (!(await reviveDeps.threadExists(threadId))) return { ok: false, exit: 3, reason: `thread ${threadId} is gone` }
    if (wanted && !wanted()) return { ok: false, exit: 3, reason: 'withdrawn by its sender' }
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

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// ---------------------------------------------------------------------------
// Recover — crash recovery via resume or resurrect
// ---------------------------------------------------------------------------

let recoveryInProgress = false
const MAX_CONCURRENT = 2
const STAGGER_MS = 5_000

// Dead, recoverable sessions for the manual `recover` command. Broader than the
// auto-recover filter (which is thread_owner-only + excludes parked/ephemeral):
// a user may deliberately recover any non-guest session whose occupancy is dead and that the
// recoverOne cascade may act on (recoveryPlan().generic: not Codex, which it would relaunch as Claude).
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
    model: info.sessionMetadata?.model,
    promptPrefix,
    description: info.description,
  }
}

/** `already-live`: someone filled the thread before recovery reached it (a resume by hand, or a delivery that revived its specialist), so recovery left it. Not a failure. */
type RecoverResult = { name: string; threadUrl?: string; displayName?: string } & ({ method: 'resumed' | 'forked' | 'resurrected'; newName: string } | { method: 'already-live'; liveAs: string } | { method: 'failed'; reason: string })
const isFailed = (r: RecoverResult): r is Extract<RecoverResult, { method: 'failed' }> => r.method === 'failed'
const isLive = (r: RecoverResult): r is Extract<RecoverResult, { method: 'already-live' }> => r.method === 'already-live'
const isRevived = (r: RecoverResult): r is Extract<RecoverResult, { newName: string }> => r.method === 'resumed' || r.method === 'forked' || r.method === 'resurrected'

async function recoverOne(dead: { sessionId?: string; thread: ThreadMetadata; claudeSessionId?: string; lastTmuxName: string; model?: string; promptPrefix?: string; description?: string }): Promise<RecoverResult> {
  const { thread, lastTmuxName, model } = dead
  const displayName = dead.description || thread.description || thread.topic

  // Resolve by the caller's exact sessionId when known (avoids a second, possibly-stale threadId→session map lookup);
  // fall back to getByThread only for callers that don't pass it. Where it works (its worktree) reviveThread decides.
  const deadInfo = (dead.sessionId ? registry.get(dead.sessionId) : undefined)
    ?? registry.get(registry.getByThread(thread.threadId) ?? '')
  const outcome = await reviveThread({
    thread, dead: deadInfo, model, promptPrefix: dead.promptPrefix ?? RECOVERY_REVERIFY_GUARD,
    backoffKey: targetKeyForThread(thread.threadId), ignoreBackoff: true,
  })
  if (!outcome.ok && outcome.worktree === 'gone' && deadInfo) {
    // Nothing left to continue: recovery at each boot stops trying it, and its PR watches go (pollPr skips a dead owner's watches,
    // so they could never unwatch themselves on merge). Only recovery does this: `resume` and `respawn` by hand only refuse.
    deadInfo.suppressAutoRecover = true
    unwatchBySession(deadInfo)
    registry.persist()
  }
  if (!outcome.ok) return { name: lastTmuxName, method: 'failed', reason: outcome.reason, threadUrl: thread.threadUrl, displayName }
  const method = outcome.method === 'respawned' ? 'resurrected' : outcome.method
  return { name: lastTmuxName, method, newName: outcome.result.name, threadUrl: thread.threadUrl, displayName }
}

// Only while nobody is home, under the lock a delivery's fill takes (a specialist's own session, named for it: the specialist's;
// else the thread's): a resume or a fill may have filled it since the candidates were listed, in this thread or, for a specialist
// whose thread was gone from the platform, in the new one the fill moved it to. A conversation's own session is filled under its
// last thread's lock (this one), and in a new thread when that one was gone: it is home if a session under its name runs elsewhere.
function recoverLocked(info: SessionInfo, input: Parameters<typeof recoverOne>[0]): Promise<RecoverResult> {
  const own = getSpecialist(info.tmuxName) ? info.tmuxName : undefined
  return withTargetLock(own ?? targetKeyForThread(info.threadId), async () => {
    const home = [info.threadId, own && getSpecialist(own)?.threadId].map(t => t ? registry.get(registry.getByThread(t) ?? '') : undefined).find(h => h && occupied(occupancy(h)))
      ?? (conversationSpecialistOf(info.tmuxName) ? [...registry.values()].find(i => i !== info && i.tmuxName === info.tmuxName && occupied(occupancy(i))) : undefined)
    if (!home) return recoverOne(input)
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

function formatGap(ms: number): string {
  const hrs = Math.floor(ms / 3_600_000)
  const mins = Math.floor((ms % 3_600_000) / 60_000)
  return hrs > 0 ? `${hrs}h ${mins}m` : `${mins}m`
}

async function postAutoRecoverySummary(
  results: Awaited<ReturnType<typeof recoverOne>>[],
  gapMs?: number,
  leftIdle: LeftIdle[] = [],
): Promise<void> {
  const recovered = results.filter(isRevived)
  const live = results.filter(isLive)
  const failed = results.filter(isFailed)

  const gapStr = gapMs ? ` — ${formatGap(gapMs)} gap` : ''
  const lines = [results.length ? `🔮 **Fleet recovered**${gapStr}` : `💤 **Boot recovery: nothing revived**${gapStr}`]
  lines.push('')
  for (const r of recovered) {
    const nameStr = r.threadUrl ? `[${r.newName}](${r.threadUrl})` : `\`${r.newName}\``
    const desc = r.displayName ? ` — ${r.displayName}` : ''
    const emoji = r.method === 'resumed' ? '✅' : '🔁'
    lines.push(`${emoji} ${nameStr}${desc} (${r.method})`)
  }
  for (const r of live) lines.push(`☑️ ${r.threadUrl ? `[${r.name}](${r.threadUrl})` : `\`${r.name}\``}${r.displayName ? ` — ${r.displayName}` : ''} (already live as \`${r.liveAs}\`: filled before recovery reached it)`)
  for (const r of failed) {
    const nameStr = r.threadUrl ? `[${r.name}](${r.threadUrl})` : `\`${r.name}\``
    const desc = r.displayName ? ` — ${r.displayName}` : ''
    lines.push(`❌ ${nameStr}${desc} (${r.reason})`)
  }
  if (recovered.length > 0) {
    lines.push('')
    lines.push('_Recovered sessions re-reading thread context._')
  }
  lines.push(...leftIdleLines(leftIdle))

  // Listed once, and only once the operator has the list; unsent, the next boot lists them.
  if (await notifyOperator(lines.join('\n'))) markListed(leftIdle)
}

/**
 * A dead record boot recovery takes up (deadAt: loadPersisted stamps every tmux-gone non-guest session at boot): a plain worker the
 * generic cascade may act on (not Codex, whose runtime reconnects it), not ephemeral, not set aside (`suppressAutoRecover`, or left
 * dead as idle and listed), in a known thread. The daemon's outage report reads it too, to know whether recovery will carry the gap.
 */
export const bootRecoveryCandidate = (info: SessionInfo): boolean =>
  !!info.deadAt
  && isPlainWorker(info) && !info.suppressAutoRecover && !info.leftIdle && !info.ephemeral
  && info.adapter.recoveryPlan(info).generic && threadRegistry.has(info.threadId)

// Opt-in via HYDRA_AUTO_RECOVER=1. Runs once at daemon startup: reads persisted
// dead workers (loadPersisted keeps them with deadAt set) and revives each via
// the resume→fork→respawn cascade. Idempotent — a session whose tmux is already
// live is skipped. A record tmux doesn't answer for waits for one more pass, after the hold, over
// just those records (`only`), read again from the registry so a kill in between still counts.
/** `stoppedAt`: the last heartbeat of the daemon before this one (idle is counted to then); now when it never wrote one. */
export async function autoRecoverAfterBoot(gapMs?: number, only?: ReadonlySet<string>, stoppedAt = Date.now()): Promise<void> {
  if ((process.env.HYDRA_AUTO_RECOVER || '') !== '1') return
  if (recoveryInProgress) {
    if (only) process.stderr.write('daemon: auto-recover: deferred pass skipped, a recovery is in progress; its records wait for `recover` or the next boot\n')
    return
  }

  // Precondition: a systemic boot glitch (e.g. SPAWN_CWD unset) would fail every tier
  // for every session, and each doSpawnSession deletes the dead record before it fails.
  // Bail before touching anything so a broken boot can't erase the whole dead fleet.
  if (!process.env.SPAWN_CWD) {
    process.stderr.write('daemon: auto-recover: SPAWN_CWD unset — skipping to avoid destroying dead records on a broken boot\n')
    // Alert the operator: a silent stderr-only skip could go unnoticed for hours while dead
    // workers sit unrecovered. Every other outcome posts a summary; the broken-boot skip should too.
    await notifyOperator('⚠️ **Auto-recovery skipped** — `SPAWN_CWD` is unset, so the daemon booted without a sessions working dir. Dead worker sessions were left untouched (not lost). Set `SPAWN_CWD` and restart to recover them.')
    return
  }

  const candidates = [...registry.values()].filter(info => bootRecoveryCandidate(info) && (!only || only.has(info.sessionId)))
  const state = new Map(candidates.map(info => [info, tmuxSessionState(info.tmuxName)]))
  const deferred = candidates.filter(info => state.get(info) === 'not responding')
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
 * The names of the dead records boot recovery is about to revive, each until its revive settles. Slack connects beside recovery,
 * so a new conversation can ask for a place first: a per-conversation specialist counts these against its `max_sessions`
 * (app/targets.ts), as it counts the sessions it has decided to start.
 */
const toRevive = new Set<string>()
export const aboutToRevive = (): ReadonlySet<string> => toRevive

async function revive(deadInfos: SessionInfo[], gapMs: number | undefined, leftIdle: LeftIdle[] = []): Promise<void> {
  if (deadInfos.length === 0 && leftIdle.length === 0) return

  const gapLabel = gapMs ? ` (${formatGap(gapMs)} gap)` : ''
  const promptPrefix = `You were recovered automatically after a system restart${gapLabel}. ${RECOVERY_REVERIFY_GUARD}`

  recoveryInProgress = true
  for (const info of deadInfos) toRevive.add(info.tmuxName)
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
