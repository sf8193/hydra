import { registry, threadRegistry } from '../sessions/registry.js'
import { heldFor } from '../sessions/relaunch-hold.js'
import { itemsListed, lendersOf, liveNamesOf, overviewOf, turnOf } from './turn.js'
import { boardNow } from './thread-board.js'
import { listedStatuses } from './dashboard.js'
import { isToolAllowed, pushChangedToolSurfaces, refusalText } from '../sessions/tool-surface.js'
import { transport } from '../sessions/bridge-transport.js'
import { doSpawnSession, killSession, refusedLaunches } from './session-lifecycle.js'
import { macosGateHealth } from './restricted.js'
import { callerRefusal, endedDestroyRefusal, destroyDeclinedText, destroyThreadById, killedBy, killThenDestroy } from './destroy.js'
import { askRelaunch, relaunchInThread } from './relaunch.js'
import { cliCaller, type CLICaller } from '../sessions/cli-caller.js'
import { destroyEndedWithDecisions, killWithDecisions } from './decisions.js'
import { cancelHeldPost, heldPosts, holdInConversation, namesConversation, operatorPost } from '../connectors/slack/operator-post.js'
import { heldTerms, heldView, mayManage, type Holder } from './held-terms.js'
import { KEEP_SETTLED_MS, type HeldPost } from '../connectors/slack/held.js'
import { checkBind } from '../connectors/slack/bind-check.js'
import { NotConfirmed } from '../connectors/slack/post-once.js'
import { UNVERIFIED_SESSION } from '../sessions/lineage.js'
import { fallbackDescription, formatDuration, safeSend } from '../infra/util.js'
import { tmuxServerState } from '../infra/tmux.js'
import { hosts } from '../infra/host/pool.js'
import { parseIdempotencyTtl, parseIdleTtl, modelRefusal, defaultModelProblems } from '../shared/constants.js'
import { renderedNameProblem } from '../shared/session-name.js'
import { occupancy } from '../sessions/session-reachability.js'
import { occupied } from '../sessions/occupancy.js'
import { endedSessions, endedWithinDays } from '../sessions/ended-sessions.js'
import { formatContextPercent } from '../engines/engine-adapter.js'
import { existsSync } from 'fs'
import { checkIdempotency, registerIdempotency, updateIdempotency, getBySessionId, clearIdempotency, listIdempotencyEntries } from '../infra/idempotency.js'
import { spawnSpecialist, specialistStatus, SpecialistError } from './specialist-deliver.js'
import { actsFor, boundAs, declaredInToml, getSpecialist, listSpecialists, specialistForThread, removeSpecialist, setSpecialist, setSpecialistThread, withTargetLock, type Specialist } from '../sessions/specialists.js'
import { getConversationTable, slackConversationHealth, formatConversations, conversationRows, operatorBind, operatorUnbind, placeAliases, ownConversationRefusal } from '../connectors/slack/runtime.js'
import { currentHydraConfig } from '../infra/hydra-config.js'
import { effectiveGroups } from '../shared/session-group.js'
import { CLAUDE_CONFIG, gateway } from '../infra/config.js'
import { routeFor } from '../routing/route-request.js'
import { disown, type Disowner } from './disown.js'
import { handleImport, handleWaitsPause } from './import-session.js'
import { deliverFailureExit, deliverFailureFlags, deliverFailureWord, deliverToTarget, deliverVia, sessionByName, toSession, toThread, type DeliverOutcome } from './targets.js'
import { readTarget, spelled } from '../shared/target-kind.js'
import { deliverWord, EX_TEMPFAIL } from '../shared/exit-codes.js'
import { formatWithdrawnItemsNote } from '../shared/items.js'
import type { ToolArgsMap } from '../shared/tool-args.js'
import { parseCLIRequest, type CLIConversationPost, type CLIRequest, type CLIRequestFor, type CLIResponse } from '../shared/cli-protocol.js'
import { sessionUrl } from '../sessions/anchor-state.js'
import { operatorIds } from '../sessions/access.js'
import { on } from '../infra/event-bus.js'
import { getCpuVitals } from '../sessions/cpu-watch.js'
import { formatCpuSummary } from '../infra/cpu-spin.js'
import { jobsClock } from '../connectors/clock/jobs-clock.js'
import { loopHealth, timed } from '../shared/loop-watch.js'
import { formatWorktrees, worktreeRows } from './session-worktrees.js'
import { proposeConfigChange, voidProposal } from './config-proposals.js'
import { runsInProgress } from './protocol/state.js'
import { setProgress } from './own-record.js'
import { activeHoldsKillNote } from './holds.js'
import { nowMs } from '../shared/clock.js'

// ---------------------------------------------------------------------------
// Idempotency completion on session death
// ---------------------------------------------------------------------------

export function bindCliIdempotency(): void {
  on('session:death', ({ sessionId }) => {
    const idemEntry = getBySessionId(sessionId)
    if (idemEntry) {
      updateIdempotency(idemEntry.key, { status: 'completed' })
      process.stderr.write(`daemon: cli idempotency key "${idemEntry.key}" → completed (session ${sessionId} died)\n`)
    }
  }, 'cli:idempotency-completion')
}

// ---------------------------------------------------------------------------
// CLI request/response types (re-exported from Tier-0 shared/cli-protocol.ts)
// ---------------------------------------------------------------------------

export type { CLIRequest, CLIResponse }

// ---------------------------------------------------------------------------
// Response helper
// ---------------------------------------------------------------------------

function respond(req: { command: string; id: string }, ok: true, data?: unknown): CLIResponse
function respond(req: { command: string; id: string }, ok: false, error: string, data?: unknown, exitCode?: number): CLIResponse
function respond(req: { command: string; id: string }, ok: boolean, dataOrError?: unknown, maybeData?: unknown, exitCode?: number): CLIResponse {
  if (ok) {
    return { type: 'cli-response', command: req.command, id: req.id, ok: true, data: dataOrError }
  }
  return {
    type: 'cli-response', command: req.command, id: req.id, ok: false,
    error: dataOrError as string,
    ...(maybeData !== undefined ? { data: maybeData } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
  }
}

/** Adds the result word to a deliver response: ok is done; a refusal is its exit code's word (1 when the daemon gave none). */
function withResult(r: CLIResponse): CLIResponse {
  return { ...r, result: r.result ?? (r.ok ? deliverWord(0) : deliverWord(r.exitCode ?? 1, r.error)) }
}

// ---------------------------------------------------------------------------
// Command handlers
// ---------------------------------------------------------------------------

async function handleSpawn(req: CLIRequestFor<'spawn'>): Promise<CLIResponse> {
  const { prompt, initiator, idempotencyKey, channel, message, ephemeral, idleTtl, forceWorktreeCleanup, quiet, model, specialist } = req.params

  if (specialist) {
    // The declaration is the recipe: its kickoff is the prompt, and its channel and model are the spawn's.
    const given = Object.entries({ prompt, channel, message, model, ephemeral, idleTtl, forceWorktreeCleanup }).filter(([, v]) => v !== undefined && v !== false).map(([k]) => k)
    if (given.length) return respond(req, false, `--specialist takes the prompt, channel and model from the specialist's declaration; remove: ${given.join(', ')}`)
  } else if (!prompt) return respond(req, false, 'prompt is required')
  const refused = model ? modelRefusal(model) : undefined
  if (refused) return respond(req, false, refused)
  let idleTtlMs: number | undefined
  if (idleTtl !== undefined) {
    if (!ephemeral) return respond(req, false, '--idle-ttl only applies to --ephemeral spawns')
    idleTtlMs = parseIdleTtl(idleTtl) ?? undefined
    if (!idleTtlMs) return respond(req, false, `--idle-ttl "${idleTtl}" is not a duration like 90m, 12h or 4d (max 7d)`)
  }
  if (!idempotencyKey) return respond(req, false, 'idempotency-key is required')
  if (!initiator) return respond(req, false, 'initiator is required')

  const check = checkIdempotency(idempotencyKey)
  if (check.blocked) {
    return respond(req, false,
      `idempotency key "${idempotencyKey}" already exists (status: ${check.entry.status}, session: ${check.entry.sessionId})`,
      { existing: check.entry },
      2,
    )
  }
  registerIdempotency(idempotencyKey, '', undefined, 'pending')

  let result
  try {
    if (specialist) {
      const filled = await spawnSpecialist(specialist, initiator)
      result = { sessionId: filled.info.sessionId, name: filled.info.tmuxName, threadId: filled.info.threadId, url: filled.url }
    } else {
      // From inside a session, a spawn into a thread whose session has ended answers to that thread's lineage, as spawn_session does.
      const caller = cliCaller(req)
      // A session's spawn is its child: it may kill what it spawned, by either path. Unlike spawn_session's (bridge-dispatch passes `owesReport`), this one
      // owes its spawner no report, and the child's first message is not counted as the owner's: a script's spawn is not a delegation.
      const askedBy = caller.kind === 'session' ? { askedBy: caller.sessionId, parentId: caller.sessionId } : caller.kind === 'unverified' ? { askedBy: UNVERIFIED_SESSION } : {}
      result = await doSpawnSession(prompt!, channel ?? undefined, message ?? undefined, { initiator, model, ephemeral, idleTtlMs, forceWorktreeCleanup: forceWorktreeCleanup === true, trigger: 'CLI', ...askedBy })
    }
  } catch (err) {
    updateIdempotency(idempotencyKey, { status: 'failed' })
    if (err instanceof SpecialistError) return respond(req, false, err.message, undefined, deliverFailureExit(err.failure))
    throw err
  }

  updateIdempotency(idempotencyKey, { status: 'spawned', sessionId: result.sessionId })

  if (!quiet) {
    const operator = operatorIds()
    if (operator.length > 0) {
      const mentions = operator.map(id => `<@${id}>`).join(' ')
      void safeSend(result.threadId, `${mentions} spawned via CLI by **${initiator}**`)
    }
  }

  return respond(req, true, {
    sessionId: result.sessionId,
    name: result.name,
    threadId: result.threadId,
    url: result.url,
    idempotencyKey,
  })
}

// Absent until the vitals tick has sampled the session twice (a percentage needs two readings).
function cpuField(sessionId: string): { cpu?: string } {
  const v = getCpuVitals(sessionId)
  return v && (v.claudePct !== undefined || v.bridgePct !== undefined) ? { cpu: formatCpuSummary(v) } : {}
}

async function handleList(req: CLIRequestFor<'list'>): Promise<CLIResponse> {
  const { ended: withEnded, withinDays } = req.params
  let ended: ReturnType<typeof endedSessions> = []
  if (withEnded === true) {
    try { ended = endedSessions(endedWithinDays(withinDays)) } catch (err) { return respond(req, false, err instanceof Error ? err.message : String(err)) }
  }
  const sorted = [...registry.values()].sort((a, b) => b.lastActive - a.lastActive)
  const statuses = await listedStatuses(sorted)
  const lenders = lendersOf(sorted, statuses)
  const live = liveNamesOf(sorted), board = boardNow()
  const list = sorted.map((s, i) => ({
    name: s.tmuxName,
    sessionId: s.sessionId,
    threadId: s.threadId,
    description: s.description ?? (s.topic ? fallbackDescription(s.topic) : ''),
    url: sessionUrl(s),
    context: formatContextPercent(s.adapter, s),
    running_for: formatDuration(nowMs() - s.createdAt),
    status: statuses[i],
    ...cpuField(s.sessionId),
    ...(s.initiator && { initiator: s.initiator }),
    ...turnOf(s, statuses[i]),
    ...overviewOf(s, lenders),
    ...itemsListed(s, lenders, live, board),
  }))
  // A dead record still in the registry is already listed above.
  return respond(req, true, [...list, ...ended.filter(e => !list.some(l => l.threadId === e.thread_id))])
}

function handleStatus(req: CLIRequestFor<'status'>): CLIResponse {
  const { name, attach } = req.params
  if (!name) return respond(req, false, 'name is required')

  const info = sessionByName(name)
  if (!info) return respond(req, false, `session "${name}" not found`)
  const host = hosts.of(info)
  if (attach === true && host !== hosts.local && host.sshTarget() === undefined) return respond(req, false, `session "${name}" is on host ${hosts.nameOf(info)}, which ${hosts.all().some(h => h.name === hosts.nameOf(info)) ? 'has no ssh target configured for hydra attach' : 'hydra.toml does not declare'}`)

  return respond(req, true, {
    name: info.tmuxName,
    sessionId: info.sessionId,
    topic: info.topic,
    description: info.description,
    threadId: info.threadId,
    url: info.threadUrl,
    context: formatContextPercent(info.adapter, info),
    running_for: formatDuration(nowMs() - info.createdAt),
    bridge: transport.has(info.sessionId) ? 'connected' : 'disconnected',
    tmux: hosts.of(info).view().liveness(info.tmuxName),
    ...cpuField(info.sessionId),
    origin: info.originType,
    // Only `hydra attach` asks: surface() may recreate tmux and relaunch the Codex TUI.
    attachTarget: attach === true ? info.adapter.surface(info) : undefined,
    // Set when the session's tmux is on another machine: `hydra attach` runs tmux there, over ssh.
    attachVia: attach === true ? host.sshTarget() : undefined,
  })
}

/** The thread `hydra kill <name> --destroy` means when no live session holds the name: a thread id as written, or the thread whose last session had that name (a name is recycled: more than one is ambiguous). */
function endedThreadsOf(name: string): string[] {
  if (/^\d+$/.test(name)) return registry.getByThread(name) ? [] : [name]
  return [...threadRegistry.threads.values()].filter(t => t.sessionHistory.at(-1)?.tmuxName === name && !registry.getByThread(t.threadId)).map(t => t.threadId)
}

/** Whether a CLI destroy waits on the thread's open decisions: every session's does, main's too (its shell is the operator's for every other command); only a shell with no session identity, the operator at a terminal, never waits. */
const waitsOnDecisions = (caller: CLICaller): boolean => caller.kind !== 'operator' || caller.main === true

async function handleKill(req: CLIRequestFor<'kill'>): Promise<CLIResponse> {
  const { name, destroy, dropDecisions, keepWorktree } = req.params
  if (!name) return respond(req, false, 'name is required')
  if (destroy === true && keepWorktree === true) return respond(req, false, 'keepWorktree goes with a kill, not a destroy. Nothing was killed.')
  // A kill or a destroy acts on the caller's authority: the operator's shell may end any, a session what the kill_session tool allows,
  // and a caller that cannot show which session it is, none (it could otherwise read a thread's questions and drop them).
  const caller = cliCaller(req)
  if (caller.kind === 'unverified') return respond(req, false, `cannot ${destroy === true ? 'destroy' : 'kill'} ${name} — ${caller.why}. Nothing was killed. Run it from the operator's shell, or ask the session that spawned it.`)
  const callerSessionId = caller.kind === 'session' ? caller.sessionId : undefined
  const killer = callerSessionId ? registry.get(callerSessionId) : undefined
  // A session's kill names it, as the kill_session tool's does; the operator's shell is "CLI".
  const { reason, by } = killedBy(killer, { reason: 'killed via CLI', by: 'CLI' })

  const info = sessionByName(name)
  if (!info) {
    // `--destroy` is about the thread, which outlives its session. With no session left, it is a destroy by thread id, behind `[threads] allow_destroy`.
    const threads = destroy === true ? endedThreadsOf(name) : []
    if (!threads.length) return respond(req, false, `session "${name}" not found`)
    if (threads.length > 1) return respond(req, false, `"${name}" was the last session in ${threads.length} threads (${threads.join(', ')}): nothing was deleted. Name the one to destroy by its thread id.`)
    const [thread] = threads
    const refusal = endedDestroyRefusal(callerSessionId, thread, name)
    if (refusal) return respond(req, false, refusal)
    // A session's destroy waits on the thread's open asks here too, so a plain kill then this destroy is no way round the wait.
    const ended = await destroyEndedWithDecisions(thread, name, waitsOnDecisions(caller), dropDecisions === true, () => destroyThreadById(thread, by))
    if ('refusal' in ended) return respond(req, false, ended.refusal)
    return ended.result.ok ? respond(req, true, { destroyed: thread, ...(ended.withdrew && { withdrew: ended.withdrew }), ...(ended.result.withdrawnItems.length && { withdrawn_items: formatWithdrawnItemsNote(ended.result.withdrawnItems) }) }) : respond(req, false, ended.result.text)
  }

  // Capture key before kill — getBySessionId only finds spawned/pending,
  // and the death handler will set it to completed during killSession
  const idemKey = getBySessionId(info.sessionId)?.key

  // The operator's shell may kill or destroy any session. Run from inside a session (its token), a kill or a destroy answers to the
  // same rules as the kill_session tool: the session's authority first, then the thread's decisions.
  if (callerSessionId) {
    const refusal = callerRefusal(killer, info, destroy === true ? 'destroy' : 'kill')
    if (refusal) return respond(req, false, refusal)
  }
  // A session's destroy then waits on the thread's open decisions, unless it drops them; its plain kill leaves them open, and only a shell with no session identity (main's has one) never waits.
  const kill = await killWithDecisions(info, destroy === true && waitsOnDecisions(caller), dropDecisions === true, async () => destroy === true ? killThenDestroy(info, reason, by) : { ...await killSession(info, reason, { ended: 'killed', ...(keepWorktree === true && { skipWorktreeDestroy: true }) }), out: undefined })
  if ('refusal' in kill) return respond(req, false, kill.refusal)
  const res = kill.result.out ? kill.result : undefined, { withdrawnItems } = kill.result

  // Overwrite to failed AFTER death handler set completed — unblocks retry
  if (idemKey) updateIdempotency(idemKey, { status: 'failed' })

  // The kill happened and withdrew the thread's decisions even where the destroy was declined: the reply says so.
  const holdsNote = !res || (res && !res.out.ok && res.killed) ? activeHoldsKillNote(info.threadId) : undefined
  if (res && !res.out.ok) return respond(req, false, [`${kill.reply(destroyDeclinedText(info.tmuxName, res))}${holdsNote ? ` (${holdsNote})` : ''}`, formatWithdrawnItemsNote(withdrawnItems)].filter(Boolean).join(' '))
  return respond(req, true, { killed: info.tmuxName, ...(res && { destroyed: info.threadId }), ...(keepWorktree === true && { keptWorktree: true }), ...(kill.withdrew && { withdrew: kill.withdrew }), ...(holdsNote && { active_holds: holdsNote }), ...(withdrawnItems.length && { withdrawn_items: formatWithdrawnItemsNote(withdrawnItems) }) })
}

/**
 * `hydra relaunch <name>`: end the session and start it again in its thread by resume, so it loads its tools afresh and keeps its conversation,
 * worktree and thread. Never in a turn or owing a reply: a busy session is relaunched at its next quiet moment (app/relaunch.ts).
 * Who may relaunch whom is who may kill whom: the operator's shell any session, a session only those it spawned.
 */
async function handleRelaunch(req: CLIRequestFor<'relaunch'>): Promise<CLIResponse> {
  const { name } = req.params
  if (!name) return respond(req, false, 'name is required')
  const caller = cliCaller(req)
  if (caller.kind === 'unverified') return respond(req, false, `cannot relaunch ${name} — ${caller.why}. Nothing was relaunched. Run it from the operator's shell, or ask the session that spawned it.`)
  const info = sessionByName(name)
  if (!info) return respond(req, false, `session "${name}" not found`)
  const asker = caller.kind === 'session' ? registry.get(caller.sessionId) : undefined
  if (caller.kind === 'session') {
    const refusal = callerRefusal(asker, info, 'relaunch')
    if (refusal) return respond(req, false, refusal)
  }
  const reason = `relaunched by ${asker?.tmuxName ?? 'the operator'} (hydra relaunch)`
  const r = await relaunchInThread({ tmuxName: info.tmuxName, sessionId: info.sessionId, threadId: info.threadId }, reason, 'quiet')
  if (!r.ok && r.kind === 'busy') { askRelaunch(info, reason); return respond(req, true, { waiting: info.tmuxName }) }
  return r.ok ? respond(req, true, { relaunched: info.tmuxName, as: r.tmuxName, method: r.method }) : respond(req, false, `${info.tmuxName} not relaunched: ${r.reason}`)
}

/** `hydra disown <name>`: the operator's shell may disown any session; from a session, only the one that spawned it (decideDisown). */
async function handleDisown(req: CLIRequestFor<'disown'>): Promise<CLIResponse> {
  const { name } = req.params
  if (!name) return respond(req, false, 'name is required')
  const caller = cliCaller(req)
  if (caller.kind === 'unverified') return respond(req, false, `cannot disown ${name} — ${caller.why}. Nothing was changed. Run it from the operator's shell, or ask the session that spawned it.`)
  const asker: Disowner = caller.kind === 'operator' ? 'operator' : (registry.get(caller.sessionId) ?? null)
  const r = await disown(asker, name, asker === 'operator' ? 'the operator' : (asker?.tmuxName ?? 'a session'))
  if (!r.ok) return respond(req, false, r.text)
  return respond(req, true, { disowned: r.session.tmuxName, ...(r.from && { from: r.from.tmuxName }) })
}

function handleHealth(req: CLIRequestFor<'health'>): CLIResponse {
  const sessions = [...registry.values()]
  const connected = sessions.filter(s => transport.has(s.sessionId)).length
  const disconnected = sessions.length - connected

  const refused = refusedLaunches()
  const macosGate = macosGateHealth()
  const slack = slackConversationHealth()
  const runs = runsInProgress()
  const permissionGaps = gateway.permissionGaps?.() ?? []
  const defaultModelIssues = defaultModelProblems()
  const cfg = currentHydraConfig()
  return respond(req, true, {
    // What `hydra move` reads: where this daemon's transcripts live, that its `kill` can keep a worktree, that it can hand over and take waits and take items, and which groups `--group` may name.
    claudeConfigDir: CLAUDE_CONFIG, keepWorktree: true, movesWaits: true, movesItems: true, groups: effectiveGroups(cfg.groups, cfg.slackApps).map(g => g.id),
    sessions: { total: sessions.length, connected, disconnected },
    tmux: tmuxServerState(),
    // Keys still guarding a spawn or a delivery.
    idempotency: { active: listIdempotencyEntries().length },
    ...loopHealth(),
    ...(refused.length ? { refusedLaunches: refused } : {}),
    ...(macosGate ? { macosGate } : {}),
    ...(slack ? { slack } : {}),
    ...(permissionGaps.length ? { permissionGaps } : {}),
    ...(defaultModelIssues.length ? { defaultModelProblems: defaultModelIssues } : {}),
    runs,
    ...(jobsClock() ? { jobs: jobsClock()!.health() } : {}),
  })
}

// `hydra jobs mark-done`: the latest slot is recorded as done without running anything.
function handleJobsMarkDone(req: CLIRequestFor<'jobs-mark-done'>): CLIResponse {
  const { name } = req.params
  if (!name) return respond(req, false, 'name is required')
  const clock = jobsClock()
  if (!clock) return respond(req, false, 'the schedule clock is not running in this daemon')
  const r = clock.requestMarkDone(name)
  return r.ok ? respond(req, true, { slot: r.slot }) : respond(req, false, r.error)
}

// `hydra jobs sync`: the clock loads jobs.toml now; answered with the jobs before and after, after a tick.
async function handleJobsSync(req: CLIRequestFor<'jobs-sync'>): Promise<CLIResponse> {
  const clock = jobsClock()
  if (!clock) return respond(req, false, 'the schedule clock is not running in this daemon')
  const r = await clock.requestSync()
  return r.ok ? respond(req, true, { before: r.before, after: r.after, hydraEntry: r.hydraEntry }) : respond(req, false, r.error)
}

/** Who proposed, for a caller with no session token: the operator's shell looks like this, and so does a session that cleared hydra's
 *  variables (shared/caller.ts), so the label claims neither, and all such callers share one proposer's limit. */
export const NO_TOKEN_PROPOSER = 'unverified: no session token'

// `hydra config propose`: who proposes is the session hydra verified by its token, never a name the caller gives.
async function handleConfigPropose(req: CLIRequestFor<'config-propose'>): Promise<CLIResponse> {
  const caller = cliCaller(req)
  if (caller.kind === 'unverified') return respond(req, false, `nothing was proposed: hydra can't tell which session is asking (${caller.why})`)
  const session = caller.kind === 'session' ? registry.get(caller.sessionId)! : undefined
  // Voiding needs a proven proposer: a caller with no token shares one label with every other, so it cannot replace (the operator rejects instead).
  if (req.params.replaces !== undefined && !session) return respond(req, false, `nothing was proposed: ${VOID_NEEDS_SESSION}`)
  const r = await proposeConfigChange({ by: session?.tmuxName ?? NO_TOKEN_PROPOSER, ...(session && { session: session.sessionId, thread: session.threadId }), why: req.params.why ?? '', text: req.params.text ?? '', ...(req.params.file && { file: req.params.file }), cites: (req.params.cites ?? '').split(',').map(c => c.trim()).filter(Boolean), ...(req.params.replaces !== undefined && { replaces: req.params.replaces }) })
  return r.ok ? respond(req, true, { id: r.id, attached: r.attached, ...(r.replaced && { replaced: r.replaced }), ...(r.notReplaced && { notReplaced: r.notReplaced }) }) : respond(req, false, r.error)
}

const VOID_NEEDS_SESSION = "only the session that proposed a change can void it, and hydra can tell which session is asking only by its token (HYDRA_SESSION_TOKEN); without one, only the operator can end a proposal, with Reject"

// `hydra config void <id>`: the session hydra verified by its token takes back a proposal it made (fail closed: no token, no void).
async function handleConfigVoid(req: CLIRequestFor<'config-void'>): Promise<CLIResponse> {
  const caller = cliCaller(req)
  if (caller.kind === 'unverified') return respond(req, false, `nothing was voided: hydra can't tell which session is asking (${caller.why})`)
  if (caller.kind !== 'session') return respond(req, false, `nothing was voided: ${VOID_NEEDS_SESSION}`)
  const id = req.params.id?.trim()
  if (!id) return respond(req, false, 'nothing was voided: name the proposal (hydra config void <id>)')
  const r = await voidProposal({ session: caller.sessionId, by: caller.record.tmuxName, id })
  return r.ok ? respond(req, true, { id, closed: r.closed, cards: r.cards }) : respond(req, false, `nothing was voided: ${r.error}`)
}

// `hydra progress`: the calling session's own progress, with nothing posted and no reply bookkeeping touched (setProgress, the one writer
// set_progress uses). Who it writes for is the session the token proves, if its kind may call set_progress; the HYDRA_SESSION_ID the CLI also sends must be that session, so a
// token cannot be used under another's id. A script writes and exits, so the record is kept at once (reply's debounce would lose it to a restart).
function handleProgress(req: CLIRequestFor<'progress'>): CLIResponse {
  const caller = cliCaller(req)
  if (caller.kind === 'operator') return respond(req, false, 'progress not changed: this is not a session. `hydra progress` sets the progress of the session whose shell runs it (HYDRA_SESSION_ID and HYDRA_SESSION_TOKEN in its environment)')
  if (caller.kind === 'unverified') return respond(req, false, `progress not changed: hydra can't tell which session is asking (${caller.why})`)
  if (req.params.sessionId === undefined || req.params.sessionId !== caller.sessionId) return respond(req, false, 'progress not changed: the token is not that session\'s: `hydra progress` writes only for the session whose token it presents')
  // The tool's own gate (main, and any kind of session not given set_progress, is refused here, as the bridge refuses the tool): a CLI is no way round it.
  if (!isToolAllowed(caller.sessionId, 'set_progress')) return respond(req, false, `progress not changed: ${refusalText(caller.sessionId, 'set_progress')}`)
  try {
    const text = setProgress(caller.sessionId, { progress: req.params.progress as ToolArgsMap['set_progress']['progress'] })
    registry.persist()
    return respond(req, true, text)
  } catch (err) {
    return respond(req, false, err instanceof Error ? err.message : String(err))
  }
}

// `hydra jobs run`: a manual dispatch through the clock. Answered after the spawn, with {id, pid, lstart}.
function handleJobsRun(req: CLIRequestFor<'jobs-run'>): CLIResponse {
  const { name } = req.params
  if (!name) return respond(req, false, 'name is required')
  const clock = jobsClock()
  if (!clock) return respond(req, false, 'the schedule clock is not running in this daemon')
  const r = clock.requestRun(name)
  return r.ok ? respond(req, true, r.reply) : respond(req, false, r.error)
}

function handleClearKey(req: CLIRequestFor<'clear-key'>): CLIResponse {
  const { key } = req.params
  if (!key) return respond(req, false, 'key is required')
  const cleared = clearIdempotency(key)
  if (!cleared) return respond(req, false, `key "${key}" not found`)
  return respond(req, true, { cleared: key })
}

function handleCheckKey(req: CLIRequestFor<'check-key'>): CLIResponse {
  const { key } = req.params
  if (!key) return respond(req, false, 'key is required')
  const entries = listIdempotencyEntries()
  const entry = entries.find(e => e.key === key)
  if (!entry) return respond(req, true, { key, status: 'not_found' })
  return respond(req, true, { key, status: entry.status, sessionId: entry.sessionId })
}

// ---------------------------------------------------------------------------
// Deliver — whisper channel: message to session context, not thread
// ---------------------------------------------------------------------------


async function handleDeliver(req: CLIRequestFor<'deliver'>): Promise<CLIResponse> {
  const { to, thread, session, specialist, message, initiator, idempotencyKey, idempotencyTtl, queue, revive, conversation, sessionName, files, bind, broadcast } = req.params

  if (!message) return respond(req, false, 'message is required')
  // A Slack conversation is not a target: the connector posts into it (below). Read before any target reading, which would call it malformed.
  if (to && namesConversation(to)) return deliverToConversation(req, to)
  if (files !== undefined || bind !== undefined || broadcast !== undefined) return respond(req, false, '--file, --bind and --broadcast go with --to a Slack conversation (slack:[<app>:]<channel>:<thread root ts>); a session takes a message only')
  const idempotencyTtlMs = idempotencyTtl === undefined ? undefined : parseIdempotencyTtl(idempotencyTtl)
  if (idempotencyTtlMs === null) return respond(req, false, `--idempotency-ttl "${idempotencyTtl}" must be a duration like 90m, 12h or 2d, at most 7d`)
  if (idempotencyTtl !== undefined && !idempotencyKey) return respond(req, false, '--idempotency-ttl needs --idempotency-key')
  const addresses = [to, thread, session, specialist].filter(Boolean).length
  if (addresses === 0) return respond(req, false, '--to, --thread, --session or --specialist is required')
  if (to && addresses > 1) return respond(req, false, '--to is the whole address: drop --thread/--session/--specialist')
  if (specialist && (thread || session)) return respond(req, false, '--specialist is its own address: drop --thread/--session')
  if (revive && !(to || (thread && !session))) return respond(req, false, '--revive takes --to or --thread (a specialist always revives)')
  // `--to` says its kind (`specialist:ops`, not `ops`); a conversation goes to a specialist, so it needs the name.
  const typed = to ? readTarget(to, name => !!getSpecialist(name)) : undefined
  if (typed && !typed.ok && typed.error) return respond(req, false, typed.error, { malformed: true }, 8)
  const named = typed?.ok ? typed.ref : undefined
  const toName = named?.kind === 'specialist' ? named.name : to
  // A conversation of a per-conversation specialist: its own session, opened for it if it has none (targets.ts).
  if (conversation !== undefined) {
    if (!to || !conversation) return respond(req, false, '--conversation <key> goes with --to specialist:<name>')
    if (!toName || currentHydraConfig().specialists[toName]?.sessions !== 'per-conversation') return respond(req, false, `${toName} isn't a per-conversation specialist in hydra.toml, so it has no conversations to open`)
  }
  if (sessionName !== undefined && conversation === undefined) return respond(req, false, '--session-name goes with --conversation: it names the session a conversation opens')
  const badName = sessionName === undefined ? undefined : renderedNameProblem(sessionName)
  if (badName) return respond(req, false, `--session-name ${badName}`)

  if (idempotencyKey) {
    const check = checkIdempotency(idempotencyKey)
    // Exit 7: a delivery with this key is still awaiting its adapter — retry once
    // it settles (it then answers 2 if it landed, or proceeds if it failed).
    if (check.blocked && check.entry.status === 'pending') {
      return respond(req, false, `delivery with key "${idempotencyKey}" still in flight — retry shortly`, { existing: check.entry }, 7)
    }
    if (check.blocked) {
      return respond(req, false, `already delivered with key "${idempotencyKey}"`, { existing: check.entry }, 2)
    }
  }

  const caller = cliCaller(req)
  const opts = { initiator: initiator ?? 'unknown', ...(caller.kind === 'session' && { sender: caller.sessionId }), ...(idempotencyKey && { idempotencyKey }), ...(idempotencyTtlMs && { idempotencyTtlMs }), ...(queue && { queue }) }
  let r: DeliverOutcome
  if (to && conversation) r = await deliverToTarget({ perConversation: toName!, conversation, ...(sessionName && { wantedName: sessionName }) }, message, opts)
  else if (to) r = await deliverToTarget({ to, ...(revive && { revive }) }, message, opts)
  else if (specialist) r = await deliverToTarget({ to: specialist }, message, opts)
  else if (session === 'main') r = await deliverToTarget({ to: 'main' }, message, opts)
  else if (thread && !session) r = await deliverVia(() => toThread(thread, message, opts, !!revive), message, opts)
  else {
    // A session being relaunched has no record for a while: the delivery waits for the new launch, or is refused with why.
    const held = session ? heldFor({ name: session, sessionId: session }) : undefined
    const refusedHeld = held && await held
    if (refusedHeld) return respond(req, false, refusedHeld, undefined, 6)
    const info = [...registry.values()].find(s => s.tmuxName === session || s.sessionId === session)
    if (info && thread && info.threadId !== thread) return respond(req, false, `session "${session}" is in thread ${info.threadId}, not ${thread}`)
    if (info) r = await deliverVia(() => toSession(info, message, opts), message, opts)
    else if (thread) r = await deliverVia(() => toThread(thread, message, opts, false), message, opts)
    else return respond(req, false, `session "${session}" not found`)
  }
  // A refusal's flags reach the caller as they are: `permanent` (drop it, never retry), `wait` (its turn comes), `malformed`, `uncertain`.
  if (!r.ok) {
    return { ...respond(req, false, r.failure.reason, deliverFailureFlags(r.failure), deliverFailureExit(r.failure)), result: deliverFailureWord(r.failure) }
  }
  return respond(req, true, {
    status: r.status, proof: r.proof, sessionId: r.sessionId, sessionName: r.sessionName, threadId: r.threadId,
    ...(named && { target: spelled(named) }),
    ...(r.specialist && { specialist: r.specialist, spawned: r.revived }),
    ...(revive && { revived: r.revived }),
  })
}

/**
 * `hydra deliver --to <Slack conversation>`: a keyed post into that thread, the operator's only (a session posts into its conversations with
 * `reply`). Every refusal comes before anything is read or posted, `--bind`'s included. Exit 0: posted now; 2: already delivered (found by its key,
 * nothing posted again), with the link in `data` as on 0; 75 (EX_TEMPFAIL): not confirmed, Slack may have posted it; 1: nothing was posted.
 * `--bind` binds the conversation once the post is in the thread (0 or 2), never on 75: there may be nothing to bind yet. A bind that fails after
 * the post (the table full, or changed since `checkBind`) is 1 too, saying it posted, with the link in `data`: a retry finds the post and binds.
 */
async function deliverToConversation(req: CLIRequestFor<'deliver'>, to: string): Promise<CLIResponse> {
  const { message, idempotencyKey: key, idempotencyTtl, thread, session, specialist, queue, revive, conversation, files = [], bind, broadcast } = req.params
  const nothing = (why: string) => respond(req, false, `nothing was posted: ${why}`)
  const caller = cliCaller(req)
  if (caller.kind !== 'operator') return nothing(`hydra deliver to a Slack conversation is the operator's: a session posts into its conversations with reply (idempotency_key)${caller.kind === 'unverified' ? ` (${caller.why})` : ''}`)
  if (idempotencyTtl !== undefined) return nothing('--idempotency-ttl is for a session\'s key, which the daemon remembers; a post\'s key lives in its thread, for as long as the thread does')
  const extra = [thread && '--thread', session && '--session', specialist && '--specialist', queue && '--queue', revive && '--revive', conversation !== undefined && '--conversation'].filter(Boolean)
  if (extra.length) return nothing(`${extra.join(', ')} ${extra.length === 1 ? 'is' : 'are'} for a session; a Slack conversation takes --idempotency-key, --file, --bind and --broadcast`)
  if (!key) return nothing('a post into a Slack conversation needs --idempotency-key: the key rides in the message, so a retry finds it instead of posting again')
  if (!Array.isArray(files) || !files.every(f => typeof f === 'string')) return nothing('files must be a list of paths')
  if (bind !== undefined) { try { checkBind(currentHydraConfig(), to, bind, undefined, (channel, ts) => getConversationTable().isHosted(channel, ts)) } catch (err) { return nothing(`--bind ${bind}: ${errText(err)}`) } }
  let posted: CLIConversationPost
  try { posted = await operatorPost(to, key, message!, files, broadcast === true) } catch (err) { return respond(req, false, errText(err), undefined, err instanceof NotConfirmed ? EX_TEMPFAIL : undefined) }
  if (bind !== undefined) {
    // operatorPost already verified via conversations.replies that `to` is the thread's root.
    try { posted = { ...posted, bound: await operatorBind(to, bind, undefined, 'operator', 'cli', true) } } catch (err) {
      return respond(req, false, `${posted.reused ? 'already delivered' : 'posted'}: ${posted.permalink}, but not bound to ${bind}: ${errText(err)}; a retry with the same key finds the post and binds it`, posted)
    }
  }
  // Exit 2 is an `error:` line in text mode: it says what --bind did too, or the operator would not see it.
  return posted.reused ? respond(req, false, `already delivered with key "${key}": ${posted.permalink}${posted.broadcast ? ', also sent to the channel' : ''}; nothing was posted again${posted.bound ? `; bound: ${posted.bound}` : ''}`, posted, 2) : respond(req, true, posted)
}

const errText = (err: unknown): string => err instanceof Error ? err.message : String(err)

/** Who a CLI caller is to held posts: the operator, or a session as its specialist, else as its own thread, its alerts where `boundAs` says; or why it is no one. */
function holderOf(req: CLIRequestFor<'held'>): Holder | string {
  const caller = cliCaller(req)
  if (caller.kind === 'operator') return { by: 'operator', owner: 'main' }
  if (caller.kind === 'unverified') return `hydra can't tell which session is asking (${caller.why})`
  const info = registry.get(caller.sessionId)!
  const bound = boundAs(info)
  return { by: bound && getSpecialist(bound) ? `specialist:${bound}` : `session:${info.threadId}`, owner: bound ?? 'main' }
}

/**
 * `hydra deliver --at`, `--cancel` and `--held` (the `held` command; connectors/slack/held.ts). Hold: a post Slack posts at its time, into a
 * Slack thread; the operator's, and a session's into a conversation it answers (`reply`'s rule). Exit 0: scheduled; 2: the key is held already,
 * waiting or posted (the held post in `data`, nothing asked of Slack); 75: not confirmed, and a retry with the key finds what Slack did; 1:
 * nothing was scheduled (a key whose post was cancelled, expired or failed among them: it will not post). Cancel and list: the caller's own held
 * posts, the operator's every one.
 */
async function handleHeld(req: CLIRequestFor<'held'>): Promise<CLIResponse> {
  const { action, to, message, key, at, notAfter } = req.params
  const who = holderOf(req)
  if (action === 'list') {
    if (typeof who === 'string') return respond(req, false, who)
    let all: ReturnType<typeof heldPosts>
    try { all = heldPosts() } catch (err) { return respond(req, false, errText(err)) }
    return respond(req, true, { heldPosts: all.filter(h => mayManage(who, h)).sort((a, b) => a.postAt - b.postAt).map(heldView) })
  }
  if (action === 'cancel') {
    if (typeof who === 'string') return respond(req, false, `nothing was cancelled: ${who}`)
    if (!key) return respond(req, false, 'nothing was cancelled: --cancel needs the key of a held post')
    // Whose it is is judged in the key's turn (held.ts), against the held post as it is then.
    try { return respond(req, true, { cancelled: heldView((await cancelHeldPost(key, h => mayManage(who, h))).cancelled) }) } catch (err) { return respond(req, false, errText(err), undefined, err instanceof NotConfirmed ? EX_TEMPFAIL : undefined) }
  }
  if (action !== 'hold') return respond(req, false, `held: no action "${action ?? ''}" (hold, cancel or list)`)
  const nothing = (why: string) => respond(req, false, `nothing was scheduled: ${why}`)
  if (!to || !namesConversation(to)) return nothing('--at goes with --to a Slack conversation (slack:[<app>:]<channel>:<thread root ts>); a held delivery to a session is not built (#1072)')
  if (!message) return nothing('the message is required')
  if (!key) return nothing('a held post needs --idempotency-key: it is the post\'s name, to find, cancel and list it by')
  if (!at) return nothing('a held post needs --at')
  if (typeof who === 'string') return nothing(who)
  const caller = cliCaller(req)
  if (caller.kind === 'session') { const no = ownConversationRefusal(caller.sessionId, to, 'a reply'); if (no) return nothing(no) }
  // Judged in the key's turn (held.ts), against the held posts as they are then.
  const terms = (all: readonly HeldPost[]) => {
    const t = heldTerms({ key, text: message, at, ...(notAfter !== undefined && { notAfter }) }, who, all, nowMs())
    if (!t.ok) throw new Error(t.error)
    return t.request
  }
  try {
    const r = await holdInConversation(to, key, terms)
    const h = r.held
    if (!r.already) return respond(req, true, { held: heldView(h) })
    if (h.state === 'cancelling') return nothing(`the key "${key}" is held by a post being cancelled: hydra will not post it, but Slack may still hold it; retry the cancel until it answers`)
    if (h.state === 'cancelled' || h.state === 'expired' || h.state === 'failed') return nothing(`the key "${key}" is held by a post that was ${h.state}${h.why ? ` (${h.why})` : ''}; it will not post, and the key stays taken ${KEEP_SETTLED_MS / 86_400_000} days: use a new key`)
    return respond(req, false, `already held with key "${key}": ${heldView(h).state}, at ${new Date(h.postAt).toISOString()}; nothing was asked of Slack again`, { held: heldView(h) }, 2)
  } catch (err) { return respond(req, false, errText(err), undefined, err instanceof NotConfirmed ? EX_TEMPFAIL : undefined) }
}

// ---------------------------------------------------------------------------
// Specialists — named, refillable addresses (see specialists.ts)
// ---------------------------------------------------------------------------

async function handleSpecialist(req: CLIRequestFor<'specialist'>): Promise<CLIResponse> {
  const p = req.params
  // hydra.toml's restricted (with the tools and servers a restricted specialist may use) and sessions mode, and maxSessions only where it applies (per-conversation).
  const mode = (name: string) => {
    const d = Object.hasOwn(currentHydraConfig().specialists, name) ? currentHydraConfig().specialists[name] : undefined
    return d && { ...(d.emoji && { emoji: d.emoji }), restricted: d.restricted, ...(d.restricted && { tools: d.tools, mcpServerNames: d.mcpServerNames }), sessions: d.sessions, ...(d.sessions === 'per-conversation' && { maxSessions: d.maxSessions }) }
  }
  const view = (name: string, s: Specialist & { invalid?: string }) => ({ name, ...s, ...mode(name), ...specialistStatus(name) })
  switch (p.action) {
    case 'list': return respond(req, true, listSpecialists().map(([name, s]) => view(name, s)))
    case 'show': {
      // The stored entry, as `rm` sees it: one saved under a name no longer allowed is shown, flagged, not "not found".
      const entry = listSpecialists().find(([name]) => name === p.name)
      return entry ? respond(req, true, view(entry[0], entry[1])) : respond(req, false, `specialist "${p.name ?? ''}" not found`)
    }
    case 'rm': {
      const name = p.name
      // Under the specialist's lock: a removal never lands in the middle of its refill.
      if (name && declaredInToml()) return respond(req, false, `specialists are declared in hydra.toml: remove [specialists.${name}] there`)
      if (!name || !(await withTargetLock(name, async () => removeSpecialist(name)))) return respond(req, false, `specialist "${name ?? ''}" not found`)
      pushChangedToolSurfaces() // its occupant loses the conversation tools
      return respond(req, true, { removed: name })
    }
    case 'set': {
      const name = p.name
      if (!name) return respond(req, false, 'specialist name is required')
      // Under the specialist's lock, so the record a refill writes its thread to is the one set here.
      return withTargetLock(name, async () => setSpecialistUnderLock(req, name, p, view))
    }
    default: return respond(req, false, 'specialist action must be set, show, rm or list')
  }
}

function setSpecialistUnderLock(
  req: CLIRequest, name: string,
  p: { thread?: string; channel?: string; kickoff?: string; kickoffFile?: string; model?: string; idle?: string },
  view: (name: string, s: Specialist) => unknown,
): CLIResponse {
  const existing = getSpecialist(name)
  // G: two sessions answering to one name is never allowed, so a live specialist moves only once it has stopped.
  const fromId = existing?.threadId && p.thread && p.thread !== existing.threadId ? registry.getByThread(existing.threadId) : undefined
  const from = fromId ? registry.get(fromId) : undefined
  if (from && occupied(occupancy(from))) return respond(req, false, `${name}: is live in ${existing!.threadId}; hydra kill ${name} first`, undefined, 3)
  // A thread is one specialist's: never another's pointer, and never where a running session acts for another specialist (its
  // messages would then reach that session, with that specialist's access).
  if (p.thread && p.thread !== existing?.threadId) {
    const pointed = specialistForThread(p.thread)
    if (pointed !== undefined && pointed !== name) return respond(req, false, `${name}: thread ${p.thread} is specialist ${pointed}'s; point ${pointed} elsewhere first`, undefined, 3)
    const home = registry.get(registry.getByThread(p.thread) ?? '')
    const actual = home && occupied(occupancy(home)) ? actsFor(home) : undefined
    if (actual !== undefined && actual !== name) return respond(req, false, `${name}: ${home!.tmuxName} is running in thread ${p.thread} and acts for specialist ${actual}; end it first (hydra kill ${home!.tmuxName})`, undefined, 3)
  }
  if (declaredInToml()) {
    // hydra.toml holds the recipe; here only the pointer moves.
    const recipe = (['channel', 'kickoff', 'kickoffFile', 'model', 'idle'] as const).filter(k => p[k] !== undefined)
    if (recipe.length) return respond(req, false, `specialists are declared in hydra.toml: set ${recipe.join(', ')} under [specialists.${name}] there (only --thread is set here)`)
    if (!existing) return respond(req, false, `no such specialist: ${name}; declare [specialists.${name}] in hydra.toml`, undefined, 8)
    if (!p.thread) return respond(req, false, '--thread is required')
    try {
      const specialist = setSpecialistThread(name, p.thread)
      pushChangedToolSurfaces()
      return respond(req, true, view(name, specialist))
    } catch (err) {
      return respond(req, false, err instanceof Error ? err.message : String(err))
    }
  }
  const threadId = p.thread ?? existing?.threadId
  if (!threadId && !(p.channel ?? existing?.channel)) return respond(req, false, '--channel (where to open its thread) or --thread is required for a new specialist')
  if (p.kickoffFile && !existsSync(p.kickoffFile)) return respond(req, false, `kickoff file not found: ${p.kickoffFile}`)
  const refused = p.model ? modelRefusal(p.model) : undefined
  if (refused) return respond(req, false, refused)
  if (p.idle && parseIdleTtl(p.idle) === null) return respond(req, false, `--idle "${p.idle}" is not a duration like 30m, 4h or 1d (at most 7d)`)
  // Fields not passed keep their current value, so re-pointing a specialist's thread leaves its kickoff alone.
  const { updatedAt: _t, ...rest } = existing ?? { updatedAt: 0 }
  try {
    const specialist = setSpecialist(name, {
      ...rest,
      ...(threadId && { threadId }),
      ...(p.channel && { channel: p.channel }),
      ...(p.kickoff && { kickoff: p.kickoff }),
      ...(p.kickoffFile && { kickoffFile: p.kickoffFile }),
      ...(p.model && { model: p.model }),
      ...(p.idle && { idle: p.idle }),
    })
    pushChangedToolSurfaces() // the specialist's occupant may have just gained or lost the conversation tools
    return respond(req, true, view(name, specialist))
  } catch (err) {
    return respond(req, false, err instanceof Error ? err.message : String(err))
  }
}

// ---------------------------------------------------------------------------
// Conversations and routing: the operator's view
// ---------------------------------------------------------------------------

async function handleConversations(req: CLIRequestFor<'conversations'>): Promise<CLIResponse> {
  const p = req.params
  try {
    switch (p.action ?? 'list') {
      case 'list': return respond(req, true, { conversations: formatConversations(), entries: conversationRows(), health: slackConversationHealth() })
      case 'bind':
        if (!p.conversation || !p.to) return respond(req, false, 'a conversation and a specialist are required')
        return respond(req, true, { bound: await operatorBind(p.conversation, p.to, p.why) })
      case 'unbind':
        if (!p.conversation) return respond(req, false, 'a conversation is required')
        return respond(req, true, { unbound: operatorUnbind(p.conversation) })
      default: return respond(req, false, 'conversations action must be list, bind or unbind')
    }
  } catch (err) { return respond(req, false, err instanceof Error ? err.message : String(err)) }
}

function handleRoute(req: CLIRequestFor<'route'>): CLIResponse {
  const r = routeFor(currentHydraConfig(), req.params, placeAliases)
  return r.ok ? respond(req, true, { fate: r.fate, ...(r.to && { to: r.to }), report: r.report }) : respond(req, false, r.error)
}

async function handleWorktrees(req: CLIRequestFor<'worktrees'>): Promise<CLIResponse> {
  const rows = await worktreeRows()
  return respond(req, true, { report: formatWorktrees(rows), rows })
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export async function handleCLIRequest(raw: unknown): Promise<CLIResponse> {
  const parsed = parseCLIRequest(raw)
  if (!parsed.ok) {
    process.stderr.write(`daemon: cli ${parsed.command || '(invalid)'} failed: ${parsed.error}\n`)
    return respond({ command: parsed.command, id: parsed.id }, false, parsed.error)
  }
  const req = parsed.request
  process.stderr.write(`daemon: cli ${req.command} (id: ${req.id})\n`)
  return timed(`cli ${req.command}`, () => runCLIRequest(req))   // by command, a fixed set: a stall in it, after an await too, is charged to it
}

async function runCLIRequest(req: CLIRequest): Promise<CLIResponse> {
  try {
    let response: CLIResponse
    switch (req.command) {
      case 'spawn': response = await handleSpawn(req); break
      case 'list': response = await handleList(req); break
      case 'status': response = handleStatus(req); break
      case 'kill': response = await handleKill(req); break
      case 'disown': response = await handleDisown(req); break
      case 'relaunch': response = await handleRelaunch(req); break
      case 'import': response = await handleImport(req); break
      case 'waits-pause': response = await handleWaitsPause(req); break
      case 'health': response = handleHealth(req); break
      case 'clear-key': response = handleClearKey(req); break
      case 'check-key': response = handleCheckKey(req); break
      case 'deliver': response = withResult(await handleDeliver(req)); break
      case 'held': response = withResult(await handleHeld(req)); break
      case 'specialist': response = await handleSpecialist(req); break
      case 'conversations': response = await handleConversations(req); break
      case 'route': response = handleRoute(req); break
      case 'worktrees': response = await handleWorktrees(req); break
      case 'jobs-run': response = handleJobsRun(req); break
      case 'jobs-mark-done': response = handleJobsMarkDone(req); break
      case 'jobs-sync': response = await handleJobsSync(req); break
      case 'config-propose': response = await handleConfigPropose(req); break
      case 'config-void': response = await handleConfigVoid(req); break
      case 'progress': response = handleProgress(req); break
    }
    if (!response.ok) {
      process.stderr.write(`daemon: cli ${req.command} failed: ${response.error}\n`)
    }
    return response
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`daemon: cli ${req.command} error: ${msg}\n`)
    return respond(req, false, msg)
  }
}
