import { randomUUID } from 'crypto'
import { existsSync } from 'fs'
import { gateway, PLATFORM } from '../../infra/config.js'
import { parseSpawnTopic, resolveSpawnLabel } from '../../infra/util.js'
import { occupancy } from '../../sessions/session-reachability.js'
import { RESTRICTED_PREAMBLE, startVerifying } from '../restricted.js'
import { PolicyRefusal } from '../../shared/launch-policy.js'
import { markDead, registry, threadRegistry } from '../../sessions/registry.js'
import { launchCounts } from '../../sessions/message-tally.js'
import { protocolChildRequiresPrivate } from '../../sessions/protocol-registry.js'
import { isSpecialistName, listSpecialists } from '../../sessions/specialists.js'
import { notifyParentOfEnd } from '../parent-notice.js'
import type { SessionMetadata, SpawnOpts, SpawnResult } from '../../sessions/registry.js'
import { clearPendingSessionToken, issueSessionToken, notePendingSessionToken } from '../../sessions/cli-caller.js'
import { clearPhaseBudget } from '../../sessions/phase-budget.js'
import { clearIdleLimit } from '../../sessions/idle-limit.js'
import { resolveSpawnTarget, modelAliasOf } from '../../shared/constants.js'
import type { SessionType } from '../../shared/constants.js'
import { resolveEngine } from '../../sessions/engine-instances.js'
import { engineProgramRefusal } from '../../engines/engine-program.js'
import { engineProfile } from '../../shared/engines/index.js'
import { isResumeContinuation, launchContinuationFrom, type EngineAdapter } from '../../engines/engine-adapter.js'
import type { HostName } from '../../shared/host-protocol.js'
import { hostForSpawn } from '../placement.js'
import { emojiOf } from '../../sessions/anchor-state.js'
import { formatThreadName } from '../../gateways/discord-thread-name.js'
import { resolveListenState, spawnToolNames } from './channel.js'
import {
  buildInitialPrompt, continuesThread, prepareSpawnWorkspace, recordAndAnnounceSpawn,
  resolveOrCreateThread, resolveSpawnPolicy, tellThread, verifyPolicyLaunch,
  type SpawnCarry, type SpawnOriginType,
} from './spawn-stages.js'
import { nowMs } from '../../shared/clock.js'
import { guessGroup } from '../chat-group.js'

/** Unified session creation -- spawn, fork, and handoff all flow through here via SpawnOpts. */
export async function doSpawnSession(topic: string, chatId?: string, messageId?: string, opts?: SpawnOpts): Promise<SpawnResult> {
  // Before a thread is opened: a working dir that has gone away fails the spawn without leaving an empty thread.
  if (opts?.cwd && !existsSync(opts.cwd)) throw new Error(`working directory ${opts.cwd} does not exist`)
  // Validate continuation options up front before opening a thread or replacing a dead occupant.
  const continuation = launchContinuationFrom(opts)
  // One place decides the engine and the model it runs: a caller's explicit engine, else the one its model alias names (a specialist's
  // `model`, `hydra spawn --model`, a recipe), else claude. Alias or full id: an explicit engine reads the alias in its own table.
  const { engine, model } = resolveSpawnTarget(opts?.model, opts?.engine)
  // The one check every way a session starts passes (chat, CLI, tools, schedules, protocol workers, revive): the engine's program is
  // looked for before a thread, a tmux session or a worktree exists, so a missing one is a refusal, not a session that dies after launch.
  const missingProgram = engineProgramRefusal(engine, opts?.model)
  if (missingProgram) throw new PolicyRefusal(missingProgram)   // a fix the operator can make: no back-off

  // The one machine this session runs on: its launch and its record carry this one value. A refusal ends the spawn before a thread or a name is used.
  // The start's count against that machine ends with the spawn, whether it launches or throws.
  const where = hostForSpawn(opts, engine)
  if ('refused' in where) throw new PolicyRefusal(where.refused)
  try {
    return await spawnOnHost(where.host, { topic, chatId, messageId, opts, engine, model, continuation })
  } finally {
    where.started()
  }
}

async function spawnOnHost(host: HostName, args: { topic: string; chatId?: string; messageId?: string; opts?: SpawnOpts; engine: ReturnType<typeof resolveSpawnTarget>['engine']; model: ReturnType<typeof resolveSpawnTarget>['model']; continuation: ReturnType<typeof launchContinuationFrom> }): Promise<SpawnResult> {
  let { topic } = args
  const { chatId, messageId, opts, engine, model, continuation } = args

  // Lossless respawn: deliverables/description re-applied after the new record is
  // created (killSession discards the dead record). Seeded from an explicit
  // opts.carryOver (fallback tiers, where the record is gone), else snapshotted off
  // the replaced record in resolveOrCreateThread.
  const carry: SpawnCarry = {
    artifacts: opts?.carryOver?.artifacts,
    contextLinks: opts?.carryOver?.contextLinks,
    description: opts?.carryOver?.description,
    // A handoff names it; a recovered successor keeps the one its dead record had.
    predecessor: opts?.predecessor ?? opts?.carryOver?.predecessor,
    // Launch options a resumed or recovered session must keep: where it starts, what it may not edit.
    launchCwd: opts?.launchCwd ?? opts?.carryOver?.launchCwd,
    disallowedTools: opts?.disallowedTools ?? opts?.carryOver?.disallowedTools,
    // Authority: the spawner, or (resume/recovery/handoff) the dead record's parent, carried.
    parentId: opts?.parentId ?? opts?.carryOver?.parentId,
    reportOwedSince: opts?.carryOver?.reportOwedSince,
    initiator: opts?.initiator ?? opts?.carryOver?.initiator,
    // The record's own session name, for the remedy a refusal ends with.
    replacedName: opts?.carryOver?.sessionName,
    // Recovery: reuse the dead session's on-disk worktree rather than recreate one.
    // An explicit descriptor (opts.reuseWorktree) wins so fallback tiers can adopt it
    // even after the record it came from was deleted.
    reuseWorktree: opts?.reuseWorktree,
    // Worktrees the session made itself: a successor that replaces it answers for them too.
    adoptedWorktrees: opts?.carryOver?.adoptedWorktrees,
    // The session's progress, from recovery (its record may be gone); a resume also takes it off the record it replaces (resolveOrCreateThread).
    progress: opts?.carryOver?.progress,
    lastWorkAt: opts?.carryOver?.lastWorkAt,
    autoHandoff: opts?.carryOver?.autoHandoff,
    lastOperatorMessageAt: opts?.carryOver?.lastOperatorMessageAt,
    attentionAt: opts?.carryOver?.attentionAt,
    // The launch policy of the conversation this start continues or replaces (resume, fork): see restricted.ts.
    // The records it continues or replaces, for resolvePolicy: what a recovery carries, then the record in the thread.
    actingRecords: [opts?.carryOver],
    // A conversation's own session: named by the fill that starts it, else carried by the revive or handoff that continues it.
    conversation: opts?.conversation ?? opts?.carryOver?.conversation,
  }
  // The recovery orchestrator (recoverOne) reserves the predecessor's name in
  // registry.reservedNames across the whole cascade — protecting the preserved worktree
  // branch from a concurrent spawn's `branch -D` during the kill→persist window — so
  // doSpawnSession doesn't manage the reservation itself.

  // Flags come off before the topic becomes a thread name; opts beat the flag.
  const rawTopic = topic || 'session'
  const parsed = parseSpawnTopic(rawTopic)
  topic = parsed.topic || 'session'
  const worktreeTarget: string | undefined = opts?.worktree ?? parsed.worktree
  // rawTopic, not topic — the flag has been stripped out of the latter by here.
  const labelFields = resolveSpawnLabel(rawTopic, opts?.label, opts?.inheritedLabel)
  const sessionLabel = labelFields.label
  const phaseBudgetMs = opts?.phaseBudgetMs ?? parsed.budgetMs

  const sessionId = randomUUID()
  // A handoff is the same session continuing: its killed predecessor's name is free, so the successor keeps it.
  const replacing = opts?.existingThreadId ? registry.getByThread(opts.existingThreadId) : undefined
  // A specialist's name is claimed (`name`), never reused: a reuse would be quietly renamed to a catalog name, and the session would
  // come back as someone else. reviveThread claims it when the thread is still the specialist's; any other caller is a bug.
  if (!opts?.name && opts?.reuseName && isSpecialistName(opts.reuseName)) {
    throw new Error(`session name "${opts.reuseName}" is specialist ${opts.reuseName}'s: only its own session claims it, and this start did not`)
  }
  const tmuxName = opts?.handedOffFrom ?? (opts?.name
    ? registry.claimSessionName(opts.name, replacing, s => occupancy(s) === 'dead')
    : registry.pickSessionName(opts?.reuseName ? { name: opts.reuseName, replacing } : undefined, threadRegistry.lastUsedByName(), listSpecialists().map(([id]) => id)))
  // NOTE: the freshly-picked name is intentionally NOT held in registry.reservedNames.
  // The pick→registry.set window is short (recoverOne resolves slow worktree ops up front,
  // so nothing lengthy runs here) and shorter than the recovery wave's STAGGER, so same-wave
  // recoveries don't collide; and a genuine collision is self-healing — `tmux new-session`
  // fails cleanly on a duplicate name, the tier returns null, and recovery retries. Reserving
  // it here would instead leak the name on any throw before registry.set (no try/finally on
  // this large function), which is worse than the self-healing collision it would prevent.
  const threadName = formatThreadName({ state: 'live', emoji: emojiOf({ tmuxName }, opts?.specialist), sessionName: tmuxName, topic, model: modelAliasOf(model) }).name
  const isFork = !!opts?.forkFrom
  const isHandoff = !!opts?.handedOffFrom
  // The same conversation going on, on any engine (Claude's --resume, Codex's thread, agy's and omp's session).
  const resume = isResumeContinuation(continuation) ? continuation : undefined
  const isResurrect = !!opts?.resurrectFrom
  const isJoin = !!opts?.joinThread
  const originType: SpawnOriginType = isFork ? 'fork' : isHandoff ? 'handoff' : isResurrect ? 'resurrect' : 'spawn'
  const originFrom = opts?.forkFrom?.parentName ?? opts?.handedOffFrom ?? opts?.resurrectFrom
  const continuing = !!continuation

  // Stage 1: resolve/create thread and clean up any dead occupant.
  const thread = await resolveOrCreateThread(
    { chatId, messageId, tmuxName, threadName, originType, originFrom, worktreeTarget, isJoin, resume },
    carry,
    opts,
  )

  // Stage 2: resolve launch policy and enforce engine/macOS sandbox gates.
  const { policy, restrictedPolicy, writeConfinedPolicy, kickoffHash, sessionName } = await resolveSpawnPolicy({
    threadId: thread.threadId, tmuxName, engine, isJoin, isHandoff, continuing, carry, opts,
  })

  // Stage 3: validate policy workdirs and prepare effectiveCwd / git worktree.
  const { spawnCwd, effectiveCwd, launchCwd, worktree } = await prepareSpawnWorkspace({
    threadId: thread.threadId, tmuxName, sessionName, continuing, worktreeTarget,
    reuseWorktree: carry.reuseWorktree, initialLaunchCwd: carry.launchCwd,
    restrictedPolicy, writeConfinedPolicy, opts,
  })

  // Stage 4: build initial prompt and resolve model.
  const spawnType: SessionType = restrictedPolicy ? 'thread_owner' : opts?.sessionType ?? (isJoin ? 'thread_guest' : 'thread_owner')
  const { prompt, armFirstReply } = buildInitialPrompt({
    sessionId, tmuxName, threadId: thread.threadId, topic, engine, effectiveCwd, worktree,
    originFrom, carriedPredecessor: carry.predecessor, isHandoff, isFork, isResurrect, isResume: !!resume, continuesThread: continuesThread(opts, thread), sessionType: spawnType, opts,
  })
  // --- Launch via engine adapter ---
  // Private protocol children use this hook to install their fail-closed policy
  // before the process receives its prompt or can connect to bridge tools.
  opts?.beforeInitialTurn?.(sessionId)
  // The records a claimed name replaces are dead: stamp them, and stop their clocks, before the name runs again, or its
  // new execution reads as theirs and a reaper of theirs ends it.
  if (opts?.name && !opts.handedOffFrom) {
    for (const s of registry.values()) {
      if (s.tmuxName !== tmuxName || occupancy(s) !== 'dead') continue
      if (markDead(s, 'died from crash')) notifyParentOfEnd(s, 'died from crash', 'process exited')
      clearIdleLimit(s.sessionId)
      clearPhaseBudget(s.sessionId)
    }
  }
  const adapter = resolveEngine(engine)
  // Its token for the hydra CLI and bridge registration (cli-caller.ts): the session gets the token, its record only the hash.
  const issued = issueSessionToken()
  // Note the hash before launch so a bridge connecting before registry.set() is authenticated against it.
  notePendingSessionToken(sessionId, issued.hash)
  let launched: Awaited<ReturnType<EngineAdapter['launch']>>
  let now: number
  let url: string
  let sessionMetadata: SessionMetadata
  try {
    launched = await adapter.launch({
      sessionId, tmuxName, host, cwd: effectiveCwd, originalCwd: spawnCwd, model,
      // A restricted kickoff starts with hydra's fixed preamble: a prompt, not a control. Operator and non-specialist kickoffs are untouched.
      prompt: restrictedPolicy ? `${RESTRICTED_PREAMBLE} ${prompt}` : prompt, sessionToken: issued.token,
      worktreePath: worktree?.path, forkFromOriginalCwd: !!worktreeTarget,
      tools: opts?.tools, disallowedTools: carry.disallowedTools,
      ...(continuation && { continuation }),
      threadId: thread.threadId, sessionType: spawnType, ...(policy && { policy }),
      // Whoever is given no `wait_for` keeps its engine's timers.
      ...((spawnType === 'thread_guest' || protocolChildRequiresPrivate(sessionId)) && { ownTimers: true as const }),
    }).catch(async (err: unknown) => {
      // A refusal the launch itself makes (an old Claude Code, a folder it cannot make) is told to the thread, as the checks above are.
      if (writeConfinedPolicy && err instanceof PolicyRefusal && thread.threadId) await tellThread(thread.threadId, err.message)
      throw err
    })

    now = nowMs()
    sessionMetadata = {
      role: 'worker' as const,
      tools: spawnToolNames(adapter, restrictedPolicy ? 'restricted' : spawnType),
      model: launched.model,
      cwd: effectiveCwd,
      platform: PLATFORM,
    }
    url = await gateway.getThreadUrl(thread.threadId)

    if (restrictedPolicy || writeConfinedPolicy) startVerifying(sessionId)   // the record below is refused every message until its start passes (restricted.ts `unverified`)
    registry.set(sessionId, {
      sessionId, topic, threadId: thread.threadId, anchorMessageId: thread.anchorMessageId, anchorChannelId: thread.anchorChannelId,
      createdAt: now, lastActive: now,
      tmuxName, host, listening: resolveListenState(thread.threadId, thread.chatId), originType, originFrom, sessionMetadata,
      sessionType: spawnType,
      ...(policy && { policy }),
      ...(kickoffHash !== undefined && { kickoffHash }),
      ...(carry.conversation && { conversation: carry.conversation }),
      ...labelFields,
      threadUrl: url || undefined,
      engine,
      ...launched.identity,
      ...(launched.identity.claudeSessionId ? { holdsToldConvId: launched.identity.claudeSessionId } : {}),
      ...(launched.signInVia ? { signInVia: launched.signInVia } : {}),
      ...(thread.respawnCount > 0 ? { respawnCount: thread.respawnCount } : {}),
      ...(thread.resumeCount > 0 ? { resumeCount: thread.resumeCount } : {}),
      ...(worktree && { worktree }),
      ...(launched.spawnLogPath ? { spawnLogPath: launched.spawnLogPath } : {}),
      ...(launched.exitFilePath ? { exitFilePath: launched.exitFilePath } : {}),
      ...(launched.stderrLogPath ? { stderrLogPath: launched.stderrLogPath } : {}),
      ...(launched.debugLogPath ? { debugLogPath: launched.debugLogPath } : {}),
      ...(launched.channelNote ? { channelNote: launched.channelNote } : {}),
      ...(engineProfile(engine).losesFirstTurnToExpiredLogin ? { spawnPrompt: prompt } : {}),
      initiator: carry.initiator,
      sessionTokenHash: issued.hash,
      bridgeToken: true,
      parentId: carry.parentId ?? null,
      ...launchCounts(carry.parentId, originType, !!opts?.owesReport),
      ephemeral: opts?.ephemeral,
      ...(opts?.ephemeral && opts.idleTtlMs ? { idleTtlMs: opts.idleTtlMs } : {}),
      forceWorktreeCleanup: opts?.forceWorktreeCleanup,
      ...(phaseBudgetMs ? { budgetDeadline: now + phaseBudgetMs } : {}),
      ...(carry.predecessor ? { predecessor: carry.predecessor } : {}),
      ...(resume && carry.progress ? { progress: carry.progress } : {}),   // the same conversation goes on; a handoff, fork or fresh start begins blank
      ...(resume && carry.lastWorkAt !== undefined ? { lastWorkAt: carry.lastWorkAt } : {}),
      ...(resume && carry.autoHandoff ? { autoHandoff: { ...carry.autoHandoff } } : {}),
      ...(resume && carry.attentionAt ? { attentionAt: carry.attentionAt } : {}),   // hydra's call for the operator stands until they answer it
      lastOperatorMessageAt: resume ? carry.lastOperatorMessageAt ?? 0 : 0,   // and when the operator answered in it; 0, never: the mark a record of this build carries
      ...(launchCwd ? { launchCwd } : {}),
      ...(carry.disallowedTools?.length ? { disallowedTools: carry.disallowedTools } : {}),
      adapter,
    })
  } finally {
    clearPendingSessionToken(sessionId)
  }
  // A claimed name took over from dead records of that name in other threads (a specialist that moved): retire them,
  // so a lookup by name finds this session, and boot recovery does not revive them into threads left behind.
  if (opts?.name) {
    for (const s of [...registry.values()]) {
      if (s.sessionId === sessionId || s.tmuxName !== tmuxName || occupancy(s) !== 'dead') continue
      registry.delete(s.sessionId)
      if (registry.getByThread(s.threadId) === s.sessionId) registry.deleteThread(s.threadId)
    }
    registry.persist()
  }

  // Stage 5: verify restricted or write-confined launch before routing messages to the thread.
  // A restricted session is checked against its policy from its own debug file, before its thread is handed to it (below: setThread):
  // no message reaches it through the thread until what it loaded is known to be what hydra.toml gives it. One that loaded anything
  // else, or whose file cannot be read, is stopped here (this launch's own session, by its id) and the start refuses.
  if (restrictedPolicy) {
    // The adapter says what its engine loaded; an engine that cannot say cannot run a restricted session (it is refused at the engine check above).
    await verifyPolicyLaunch({
      mode: 'restricted', specialist: restrictedPolicy.specialist,
      sessionId, tmuxName, threadId: thread.threadId, sessionName, debugLogPath: launched.debugLogPath,
      runCheck: () => adapter.verifyLaunch
        ? adapter.verifyLaunch(restrictedPolicy, launched)
        : Promise.resolve({ ok: false as const, why: `the ${engine} engine cannot check what it loaded` }),
    })
  }
  // A write-confined session is checked too, on what its settings should have applied (claude-verify.ts `verifyConfinement`): no message reaches it until
  // Claude Code's own record shows the rules, and one that does not show them is stopped and the start refuses with the cause.
  if (writeConfinedPolicy) {
    await verifyPolicyLaunch({
      mode: 'write-confined', specialist: writeConfinedPolicy.specialist,
      sessionId, tmuxName, threadId: thread.threadId, sessionName, debugLogPath: launched.debugLogPath,
      runCheck: () => adapter.verifyConfinement
        ? adapter.verifyConfinement(writeConfinedPolicy, launched)
        : Promise.resolve({ ok: false as const, why: `the ${engine} engine cannot check what it applied` }),
    })
  }

  // Stage 6: start timers, claim thread, apply carry-over, record history, and announce.
  recordAndAnnounceSpawn({
    sessionId, tmuxName, topic, engine, adapter, launched, url, sessionLabel, phaseBudgetMs,
    originType, originFrom, isJoin, armFirstReply, thread, carry, policy, kickoffHash, opts,
  })

  // A new root chat no rule puts in a group gets a model's guess. Never awaited: the spawn does not wait on it.
  // A start into an existing thread is a restart of a chat, not a new one.
  if (originType === 'spawn' && !continuing && !opts?.existingThreadId && !carry.parentId && !isJoin && !opts?.ephemeral && !opts?.quiet && spawnType === 'thread_owner') {
    void guessGroup(sessionId, thread.threadId, engine, topic)
      .catch(err => process.stderr.write(`daemon: group guess for ${tmuxName} failed: ${err instanceof Error ? err.message : err}\n`))
  }

  return { name: tmuxName, sessionId, threadId: thread.threadId, url }
}
