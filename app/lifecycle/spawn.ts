import { randomUUID } from 'crypto'
import { existsSync } from 'fs'
import { gateway, PLATFORM } from '../../infra/config.js'
import { parseSpawnTopic, resolveSpawnLabel } from '../../infra/util.js'
import { occupancy } from '../../sessions/session-reachability.js'
import { RESTRICTED_PREAMBLE, startVerifying } from '../restricted.js'
import { PolicyRefusal } from '../../shared/launch-policy.js'
import { markDead, registry, threadRegistry } from '../../sessions/registry.js'
import { launchCounts } from '../../sessions/message-tally.js'
import { isSpecialistName, listSpecialists } from '../../sessions/specialists.js'
import { notifyParentOfEnd } from '../parent-notice.js'
import type { SessionMetadata, SpawnOpts, SpawnResult } from '../../sessions/registry.js'
import { clearPendingSessionToken, issueSessionToken, notePendingSessionToken, takeEarlyBridgeRegistered } from '../../sessions/cli-caller.js'
import { transport } from '../../sessions/bridge-transport.js'
import { clearPhaseBudget } from '../../sessions/phase-budget.js'
import { clearIdleLimit } from '../../sessions/idle-limit.js'
import { resolveSpawnTarget, modelAliasOf } from '../../shared/constants.js'
import type { SessionType } from '../../shared/constants.js'
import { resolveEngine } from '../../sessions/engine-instances.js'
import { engineProfile } from '../../shared/engines/index.js'
import { isResumeContinuation, launchContinuationFrom, type EngineAdapter, type ResumeContinuation } from '../../engines/engine-adapter.js'
import { INBOX_LIMITS } from '../../config/write-confinement.js'
import type { HostName } from '../../shared/host-protocol.js'
import { hosts, putFilesToHost } from '../../infra/host/pool.js'
import { LOCAL_HOST } from '../../shared/host-protocol.js'
import { hostForSpawn, localEngineRefusal, pinnedHost } from '../placement.js'
import { emojiOf } from '../../sessions/anchor-state.js'
import { formatThreadName } from '../../gateways/discord-thread-name.js'
import { hasWaits, launchesOnItemsApi } from '../../sessions/tool-surface.js'
import { flushEarlyBridge, resolveListenState, spawnToolNames } from './channel.js'
import {
  buildInitialPrompt, continuesThread, recordAndAnnounceSpawn,
  replaceDeadOccupant, resolveOrCreateThread, resolveSpawnPolicy, tellThread, verifyPolicyLaunch,
  type SpawnCarry, type SpawnOriginType,
} from './spawn-stages.js'
import { prepareSpawnWorkspace, validatePolicyWorkspace } from './spawn-workspace.js'
import { nowMs } from '../../shared/clock.js'
import { guessGroup } from '../chat-group.js'

/** Best-effort removal of a thread/anchor created by a spawn that was refused after Stage 1. */
async function discardMadeThread(thread: { hydraMadeThread: boolean; threadId: string; anchorChannelId?: string; anchorMessageId?: string }): Promise<void> {
  if (!thread.hydraMadeThread) return
  try { await gateway.deleteThread?.(thread.threadId) } catch {}
  if (thread.anchorChannelId && thread.anchorMessageId) {
    try { await gateway.delete(thread.anchorChannelId, thread.anchorMessageId) } catch {}
  }
}

/** Local-only preflight error, or undefined when all required local checks pass. */
function localSpawnError(engine: ReturnType<typeof resolveSpawnTarget>['engine'], opts: SpawnOpts | undefined, requireSpawnCwd: boolean): Error | undefined {
  if (requireSpawnCwd && !process.env.SPAWN_CWD) return new Error('SPAWN_CWD env var is required -- set it to the working directory for spawned sessions')
  if (opts?.cwd && !existsSync(opts.cwd)) return new Error(`working directory ${opts.cwd} does not exist`)
  const preflight = localEngineRefusal(engine, opts?.model)
  if (!preflight) return undefined
  return preflight.transient ? new Error(preflight.refusal) : new PolicyRefusal(preflight.refusal)
}

/** Unified session creation -- spawn, fork, and handoff all flow through here via SpawnOpts. */
export async function doSpawnSession(topic: string, chatId?: string, messageId?: string, opts?: SpawnOpts): Promise<SpawnResult> {
  // Validate continuation options up front before opening a thread or replacing a dead occupant.
  const continuation = launchContinuationFrom(opts)
  // One place decides the engine and the model it runs: a caller's explicit engine, else the one its model alias names (a specialist's
  // `model`, `hydra spawn --model`, a recipe), else claude. Alias or full id: an explicit engine reads the alias in its own table.
  const { engine, model } = resolveSpawnTarget(opts?.model, opts?.engine)
  // When it can only run on local, fail fast before creating a thread.
  if (pinnedHost(opts) === LOCAL_HOST || !engineProfile(engine).runsOnOtherHost) {
    const err = localSpawnError(engine, opts, false)
    if (err) throw err
  }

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
    lastWorkAt: opts?.carryOver?.lastWorkAt, itemsSaidAt: opts?.carryOver?.itemsSaidAt,
    autoHandoff: opts?.carryOver?.autoHandoff,
    lastOperatorMessageAt: opts?.carryOver?.lastOperatorMessageAt,
    attentionAt: opts?.carryOver?.attentionAt,
    now: opts?.carryOver?.now,
    nowSeen: opts?.carryOver?.nowSeen,
    // The launch policy of the conversation this start continues or replaces (resume, fork): see restricted.ts.
    // The records it continues or replaces, for resolvePolicy: what a recovery carries, then the record in the thread.
    actingRecords: [opts?.carryOver],
    // A conversation's own session: named by the fill that starts it, else carried by the revive or handoff that continues it.
    conversation: opts?.conversation ?? opts?.carryOver?.conversation,
  }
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
    { chatId, messageId, tmuxName, threadName, originType, originFrom, worktreeTarget, isJoin, resume, engine },
    carry,
    opts,
  )

  // Stage 2: resolve launch policy and enforce engine/macOS sandbox gates.
  const policyState = await resolveSpawnPolicy({
    threadId: thread.threadId, tmuxName, engine, isJoin, isHandoff, continuing, carry, opts,
  })
  const confined = !!(policyState.restrictedPolicy || policyState.writeConfinedPolicy)

  // Placement runs after Stage 2 so confined specialists are always pinned to `local`.
  const where = hostForSpawn(opts, engine, confined)
  if ('refused' in where) {
    await discardMadeThread(thread)
    throw new PolicyRefusal(where.refused)
  }
  try {
    if (where.host === LOCAL_HOST) {
      const err = localSpawnError(engine, opts, true)
      if (err) {
        await discardMadeThread(thread)
        throw err
      }
    }
    return await spawnOnHost(where.host, {
      sessionId, tmuxName, topic, labelFields, sessionLabel, phaseBudgetMs, worktreeTarget,
      isFork, isHandoff, isResurrect, isJoin, originType, originFrom, continuing, resume,
      thread, carry, policyState, opts, engine, model, continuation,
    })
  } finally {
    where.started()
  }
}

async function spawnOnHost(host: HostName, args: {
  sessionId: string; tmuxName: string; topic: string
  labelFields: ReturnType<typeof resolveSpawnLabel>; sessionLabel: ReturnType<typeof resolveSpawnLabel>['label']
  phaseBudgetMs: number | undefined; worktreeTarget: string | undefined
  isFork: boolean; isHandoff: boolean; isResurrect: boolean; isJoin: boolean
  originType: SpawnOriginType; originFrom: string | undefined; continuing: boolean
  resume: ResumeContinuation | undefined
  thread: Awaited<ReturnType<typeof resolveOrCreateThread>>; carry: SpawnCarry
  policyState: Awaited<ReturnType<typeof resolveSpawnPolicy>>
  opts?: SpawnOpts; engine: ReturnType<typeof resolveSpawnTarget>['engine']
  model: ReturnType<typeof resolveSpawnTarget>['model']; continuation: ReturnType<typeof launchContinuationFrom>
}): Promise<SpawnResult> {
  const {
    sessionId, tmuxName, topic, labelFields, sessionLabel, phaseBudgetMs, worktreeTarget,
    isFork, isHandoff, isResurrect, isJoin, originType, originFrom, continuing, resume,
    thread, carry, policyState, opts, engine, model, continuation,
  } = args
  const { policy, restrictedPolicy, writeConfinedPolicy, kickoffHash, sessionName } = policyState

  // Stage 3a (read-only): validate policy/workdir checks before uploading attachments or mutating workspace.
  const workspaceParams = {
    threadId: thread.threadId, tmuxName, sessionName, continuing, worktreeTarget,
    reuseWorktree: carry.reuseWorktree, initialLaunchCwd: carry.launchCwd,
    host, restrictedPolicy, writeConfinedPolicy, opts,
  }
  const checked = await validatePolicyWorkspace(workspaceParams)

  // Stage Start-box uploads after read-only checks, before replacing a dead occupant or creating a worktree.
  let attachmentPaths: string[] = []
  if (opts?.attachments?.length) {
    try {
      attachmentPaths = await putFilesToHost(hosts.of({ host }), writeConfinedPolicy
        ? { mode: 'confined', workdir: writeConfinedPolicy.canOnlyWriteTo.workdir, limits: INBOX_LIMITS }
        : { mode: 'shared' }, opts.attachments)
    } catch (err) {
      await discardMadeThread(thread)
      throw err
    }
  }

  // Defer replacing a dead occupant until Stage 2, placement, read-only checks, and attachment uploads have passed.
  if (thread.pendingReplace) await replaceDeadOccupant(thread.pendingReplace)

  // Stage 3b (mutating): trust pre-approval and git worktree creation.
  const { spawnCwd, effectiveCwd, launchCwd, worktree } = await prepareSpawnWorkspace(workspaceParams, checked)

  // Stage 4: build initial prompt and resolve model.
  const promptPrefix = [opts?.promptPrefix, attachmentPaths.length && `[attachments: ${attachmentPaths.join('; ')}] Attached to the request below: read them first.`].filter(Boolean).join('\n\n')
  const promptOpts = promptPrefix ? { ...opts, promptPrefix } : opts
  const spawnType: SessionType = restrictedPolicy ? 'thread_owner' : opts?.sessionType ?? (isJoin ? 'thread_guest' : 'thread_owner')
  const { prompt, armFirstReply } = buildInitialPrompt({
    sessionId, tmuxName, threadId: thread.threadId, topic, engine, effectiveCwd, worktree,
    originFrom, carriedPredecessor: carry.predecessor, isHandoff, isFork, isResurrect, isResume: !!resume, continuesThread: continuesThread(opts, thread), rehomedFrom: thread.rehomedFrom, sessionType: spawnType, opts: promptOpts,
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
  // No folder was named: no launch dir, and no worktree, or one a fork is only told to `cd` to (it starts where its parent did).
  const hostDefaultCwd = (!launchCwd && (!worktree || (isFork && !!worktreeTarget))) || undefined
  // Its token for the hydra CLI and bridge registration (cli-caller.ts): the session gets the token, its record only the hash.
  const issued = issueSessionToken()
  const itemsApi = launchesOnItemsApi(sessionId, tmuxName) || undefined
  // Note hash and host before launch so a fast bridge connecting before registry.set() is authenticated without premature tools/flushes.
  notePendingSessionToken(sessionId, issued.hash, host, tmuxName)
  let launched: Awaited<ReturnType<EngineAdapter['launch']>>
  let now: number
  let url: string
  let sessionMetadata: SessionMetadata
  try {
    try {
      launched = await adapter.launch({
        sessionId, tmuxName, host, cwd: effectiveCwd, originalCwd: spawnCwd, model,
        prompt: restrictedPolicy ? `${RESTRICTED_PREAMBLE} ${prompt}` : prompt, sessionToken: issued.token,
        worktreePath: worktree?.path, forkFromOriginalCwd: !!worktreeTarget,
        ...(hostDefaultCwd && { hostDefaultCwd }),
        tools: opts?.tools, disallowedTools: carry.disallowedTools,
        ...(continuation && { continuation }),
        ...(thread.pendingReplace && { replacingSessionId: thread.pendingReplace.existing.sessionId }),
        threadId: thread.threadId, sessionType: spawnType, ...(policy && { policy }),
        ...(!hasWaits(sessionId, spawnType) && { ownTimers: true as const }), ...(itemsApi && { itemsApi }),
      }).catch(async (err: unknown) => {
        if (writeConfinedPolicy && err instanceof PolicyRefusal && thread.threadId) await tellThread(thread.threadId, err.message)
        throw err
      })

      now = nowMs()
      sessionMetadata = {
        role: 'worker' as const,
        tools: spawnToolNames(adapter, restrictedPolicy ? 'restricted' : spawnType),
        model: launched.model,
        cwd: hostDefaultCwd && !worktree ? launched.launchCwd ?? effectiveCwd : effectiveCwd,
        platform: PLATFORM,
      }
      url = await gateway.getThreadUrl(thread.threadId)

      if (restrictedPolicy || writeConfinedPolicy) startVerifying(sessionId)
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
        bridgeToken: true, itemsApi,
        parentId: carry.parentId ?? null,
        ...launchCounts(carry.parentId, originType, !!opts?.owesReport),
        ephemeral: opts?.ephemeral,
        ...(opts?.ephemeral && opts.idleTtlMs ? { idleTtlMs: opts.idleTtlMs } : {}),
        forceWorktreeCleanup: opts?.forceWorktreeCleanup,
        ...(phaseBudgetMs ? { budgetDeadline: now + phaseBudgetMs } : {}),
        ...(carry.predecessor ? { predecessor: carry.predecessor } : {}),
        ...(resume && carry.progress ? { progress: carry.progress } : {}),
        ...(resume && carry.lastWorkAt !== undefined ? { lastWorkAt: carry.lastWorkAt } : {}), ...(resume && carry.itemsSaidAt !== undefined ? { itemsSaidAt: carry.itemsSaidAt } : {}),
        ...(resume && carry.autoHandoff ? { autoHandoff: { ...carry.autoHandoff } } : {}),
        ...(resume && carry.attentionAt ? { attentionAt: carry.attentionAt } : {}),
        ...(resume && carry.now ? { now: carry.now, nowSeen: carry.nowSeen } : {}),
        lastOperatorMessageAt: resume ? carry.lastOperatorMessageAt ?? 0 : 0,
        ...(launchCwd ? { launchCwd } : {}),
        ...(carry.disallowedTools?.length ? { disallowedTools: carry.disallowedTools } : {}),
        adapter,
      })
    } finally {
      // A bridge that registered before a launch that then failed belongs to no session: left connected, it would be taken for a thread owner's.
      if (!registry.has(sessionId)) transport.disconnect(sessionId)
      clearPendingSessionToken(sessionId)
    }

    if (opts?.name) {
      for (const s of [...registry.values()]) {
        if (s.sessionId === sessionId || s.tmuxName !== tmuxName || occupancy(s) !== 'dead') continue
        registry.delete(s.sessionId)
        if (registry.getByThread(s.threadId) === s.sessionId) registry.deleteThread(s.threadId)
      }
      registry.persist()
    }

    if (restrictedPolicy) {
      await verifyPolicyLaunch({
        mode: 'restricted', specialist: restrictedPolicy.specialist,
        sessionId, tmuxName, threadId: thread.threadId, sessionName, debugLogPath: launched.debugLogPath,
        runCheck: () => adapter.verifyLaunch
          ? adapter.verifyLaunch(restrictedPolicy, launched)
          : Promise.resolve({ ok: false as const, why: `the ${engine} engine cannot check what it loaded` }),
      })
    }
    if (writeConfinedPolicy) {
      await verifyPolicyLaunch({
        mode: 'write-confined', specialist: writeConfinedPolicy.specialist,
        sessionId, tmuxName, threadId: thread.threadId, sessionName, debugLogPath: launched.debugLogPath,
        runCheck: () => adapter.verifyConfinement
          ? adapter.verifyConfinement(writeConfinedPolicy, launched)
          : Promise.resolve({ ok: false as const, why: `the ${engine} engine cannot check what it applied` }),
      })
    }

    recordAndAnnounceSpawn({
      sessionId, tmuxName, topic, engine, adapter, launched, url, sessionLabel, phaseBudgetMs,
      originType, originFrom, isJoin, armFirstReply, thread, carry, policy, kickoffHash, opts,
    })
  } finally {
    takeEarlyBridgeRegistered(sessionId)
  }

  // A new root chat no rule puts in a group gets a model's guess. Never awaited: the spawn does not wait on it.
  // A start into an existing thread is a restart of a chat, not a new one.
  if (originType === 'spawn' && !continuing && !opts?.existingThreadId && !carry.parentId && !isJoin && !opts?.ephemeral && !opts?.quiet && spawnType === 'thread_owner') {
    void guessGroup(sessionId, thread.threadId, engine, topic)
      .catch(err => process.stderr.write(`daemon: group guess for ${tmuxName} failed: ${err instanceof Error ? err.message : err}\n`))
  }

  return { name: tmuxName, sessionId, threadId: thread.threadId, url }
}
