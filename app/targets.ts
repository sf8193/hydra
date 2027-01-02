/**
 * Where a message goes, and how it lands: one vocabulary for the CLI, jobs, Slack and PR watch.
 *
 * A target names an address (a specialist, `main`, a thread, or one conversation's own session of a specialist) or
 * a recipe (a fresh session each time). Each resolves to a session, and every delivery lands through `deliverToSession`: occupancy decides
 * dead (3), orphaned (4) and booting (5), a session stuck on a dialog, connected or not, is a failure (5, `stuck:`), and the engine's adapter (a rejection it marks retryable is 5, deferred)
 * carries the message. Healing a dead session is the specialist's rule (specialist-deliver.ts) or, for a thread
 * id, an explicit `revive`.
 */
import { registry, threadRegistry, type SessionConversation, type SessionInfo } from '../sessions/registry.js'
import { heldFor } from '../sessions/relaunch-hold.js'
import { transport, deliverToAdapter } from '../sessions/bridge-transport.js'
import { gateway } from '../infra/config.js'
import { hosts } from '../infra/host/pool.js'
import { occupancy } from '../sessions/session-reachability.js'
import { occupied, ORPHAN_GRACE_MS, bridgeWaitMs, senderRefusal } from '../sessions/occupancy.js'
import type { DeliveryResult } from '../engines/engine-adapter.js'
import { checkIdempotency, clearIdempotency, registerIdempotency, DELIVER_IDEMPOTENCY_TTL_MS } from '../infra/idempotency.js'
import { DELIVER_MAX_MESSAGE_BYTES, parseIdleTtl } from '../shared/constants.js'
import { conversationOf, conversationSessionName, getSpecialist, isOwnSessionOf, listSpecialists, specialistForThread, withTargetLock, type Specialist } from '../sessions/specialists.js'
import { currentHydraConfig } from '../infra/hydra-config.js'
import { conversationRecipe, ensureSpecialist, SpecialistError } from './specialist-deliver.js'
import { lastOwnSession } from './revive-identity.js'
import { untilKilled } from './session-lifecycle.js'
import { aboutToRevive, currentRecoveryDeps, reviveThreadForDelivery } from './recovery.js'
import { noteHeard } from './recover-idle.js'
import { readTarget, spelledTo, TARGET_FORMS, type TargetValue } from '../shared/target-kind.js'
import { STUCK_PREFIX, WITHDRAWN, deliverFailureExit, deliverFailureFlags, deliverFailureWord, isUncertainDeliverFailure, type DeliverExit, type DeliverFailure, type DeliverFailureFlags } from '../shared/exit-codes.js'
export { deliverFailureExit, deliverFailureFlags, deliverFailureWord, isUncertainDeliverFailure, type DeliverExit, type DeliverFailure, type DeliverFailureFlags }
import { markOperatorWrote } from '../infra/home-status.js'
import { SESSION_NAMES } from '../shared/session-catalog.js'
import { sessionNameForms } from '../shared/session-name.js'

export type Recipe = { channel: string; kickoff?: string; kickoffFile?: string; model?: string; idle?: string }
export type Target =
  | { to: string; revive?: boolean }   // `main`, `specialist:<name>` or `thread:<id>`; hydra's own callers pass the stored form (a name, a thread id)
  | { spawn: Recipe }
  /**
   * `sessions = "per-conversation"`: the conversation's own session, made from the specialist's recipe and never stored,
   * at most hydra.toml's `max_sessions` at once (past that: exit 5 with `wait`). `wantedName`: the name it opens under when it
   * has none yet (a schedule's rendered session_name), else `<specialist>_<conversation>`.
   */
  | { perConversation: string; conversation: string; wantedName?: string }
/**
 * A delivery's result at the target level, one shape from here to every reader: the Slack connector and the PR watch read
 * it unchanged, and `hydra deliver` sends `deliverFailureExit(r.failure)`, `r.failure.reason` and `deliverFailureFlags(r.failure)`
 * as its reply's `exitCode`, `error` and `data`. The engine level below it is `DeliveryResult` (engine-adapter.ts): what one
 * engine did with one notification, which `outcomeOf` reads into this.
 */
export type DeliverOutcome =
  /** `duplicate`: this idempotency key already landed; a sender counts it as sent (the CLI's exit 2). */
  | { ok: true; sessionName: string; threadId: string; revived: boolean; sessionId: string; status: 'delivered' | 'queued'; proof?: string; duplicate?: true; specialist?: string }
  | { ok: false; failure: DeliverFailure }

/** `lowPriority`: an engine where every delivery is a priced turn (Codex) may hold it for the next turn. `wanted`: a sender
 *  that can withdraw (a PR watch ended by a kill, a wait cancelled), asked under the thread's lock just before a revive or a specialist's
 *  fill, and again just before the message lands; false is exit 3. `whenConnected`: a landing is only on a session that is connected, never in
 *  the queue of one that is starting, unreachable or not yet at its first idle, which may never read it: that is exit 5, for a sender that keeps the message and tries again.
 *  `fromOperator`: the operator wrote a message (not a reaction) in it, which the Slack connector knows from its senders; landed, it answers what waits on them. */
export type DeliverOpts = { initiator: string; sender?: string; idempotencyKey?: string; idempotencyTtlMs?: number; queue?: boolean; source?: string; lowPriority?: boolean; wanted?: () => boolean; whenConnected?: boolean; fromOperator?: boolean }

/**
 * What a `to` names, for delivery. Typed values (hydra.toml, the CLI) say their kind through `readTarget`: `main`, `specialist:<name>`,
 * `thread:<id>`. A caller inside hydra holds the stored form (`refOfBare`: a specialist's name, a thread id), which this also takes.
 * Anything else is unknown, with the reason (exit 8).
 */
export function resolveTo(to: string): TargetValue | { kind: 'unknown'; reason: string; malformed: boolean } {
  const r = readTarget(spelledTo(to), name => !!getSpecialist(name))
  return r.ok ? r.ref : { kind: 'unknown', reason: r.error ?? `no such specialist: ${r.undeclared}`, malformed: r.error !== undefined }
}

export { conversationSessionName }

function parseRecipe(raw: unknown, where: string): Recipe {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${where}: a recipe is a table: { channel, kickoff | kickoffFile, model, idle }`)
  const r = raw as Record<string, unknown>
  const known = new Set(['channel', 'kickoff', 'kickoffFile', 'model', 'idle'])
  for (const k of Object.keys(r)) if (!known.has(k)) throw new Error(`${where}: unknown recipe field "${k}"`)
  if (typeof r.channel !== 'string' || !r.channel) throw new Error(`${where}: channel is required`)
  for (const k of ['kickoff', 'kickoffFile', 'model', 'idle'] as const) {
    if (r[k] !== undefined && typeof r[k] !== 'string') throw new Error(`${where}: ${k} must be a string`)
  }
  if (!r.kickoff && !r.kickoffFile) throw new Error(`${where}: kickoff or kickoffFile is required`)
  if (r.idle !== undefined && parseIdleTtl(r.idle as string) === null) throw new Error(`${where}: idle "${r.idle}" is not a duration like 30m, 4h or 1d (at most 7d)`)
  return r as Recipe
}

/** Exactly one of `to`, `spawn`. Throws a message naming `where`. A conversation's own session is routing's to name, never a config's. */
export function parseTarget(raw: unknown, where: string): Target {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${where}: a target is { to } or { spawn }`)
  const r = raw as Record<string, unknown>
  const kinds = (['to', 'spawn'] as const).filter(k => r[k] !== undefined)
  if (kinds.length !== 1) throw new Error(`${where}: give exactly one of to, spawn (got ${kinds.length ? kinds.join(', ') : 'none'})`)
  if (kinds[0] === 'to') {
    if (typeof r.to !== 'string' || !r.to.trim()) throw new Error(`${where}: to must be ${TARGET_FORMS}`)
    if (r.revive !== undefined && typeof r.revive !== 'boolean') throw new Error(`${where}: revive must be true or false`)
    return { to: r.to.trim(), ...(r.revive === true && { revive: true }) }
  }
  if (r.revive !== undefined) throw new Error(`${where}: revive goes with to`)
  return { spawn: parseRecipe(r.spawn, `${where}.spawn`) }
}

/**
 * The engine's part of a `DeliverOutcome`: what its `DeliveryResult` means at the target level, before the session's identity
 * is added. `queued` is whether the caller expected the message to
 * wait for a bridge: Claude's contract fails (exit 6) unless the write hit the socket or the caller asked for the queue.
 */
export function outcomeOf(result: DeliveryResult, queued: boolean):
  | { ok: true; status: 'delivered' | 'queued'; proof: 'socket_write' | 'persisted' | 'adapter' }
  | { ok: false; failure: Extract<DeliverFailure, { kind: 'gone' | 'deferred' | 'failed' }> } {
  const via = result.status === 'accepted' ? result.via : undefined
  // A rejection the engine says may clear is `deferred` (exit 5, "busy, try again later"); one that cannot is `gone` (exit 3).
  if (result.status === 'rejected') return result.retryable
    ? { ok: false, failure: { kind: 'deferred', reason: `delivery rejected: ${result.reason} — transient, retry`, cause: result.reason } }
    : { ok: false, failure: { kind: 'gone', reason: `delivery rejected: ${result.reason}`, cause: result.reason, ...(result.mayHaveLanded && { uncertain: true as const }) } }
  if (result.status === 'unknown') return { ok: false, failure: { kind: 'failed', reason: `delivery outcome unknown: ${result.reason} — transient, retry`, cause: result.reason, uncertain: true } }
  if (via === 'requeued' && !queued) return { ok: false, failure: { kind: 'failed', reason: 'bridge write failed (socket destroyed) — transient, retry' } }
  if (via === 'requeued') return { ok: true, status: 'queued', proof: 'persisted' }
  if (via === 'queued' && !queued) return { ok: false, failure: { kind: 'failed', reason: 'bridge unexpectedly absent after reachability check' } }
  if (via === 'queued') return { ok: true, status: 'queued', proof: 'persisted' }
  if (via === 'bridge-socket') return { ok: true, status: 'delivered', proof: 'socket_write' }
  return { ok: true, status: 'delivered', proof: 'adapter' }
}

/**
 * Land one message on a session. A session that cannot take it (`deliverable`) is refused, with exit 3 (gone) or 4 (orphaned);
 * a booting or unreachable one is refused (5) unless `queue` (its bridge flushes the queue when it connects); a session stuck on a dialog or prompt,
 * connected or still starting, is never a landing (5, `stuck:`). `whenConnected` refuses a booting or unreachable one whatever `queue` says.
 */
export async function deliverToSession(info: SessionInfo, text: string, opts: { initiator?: string; sender?: string; queue?: boolean; source?: string; meta?: Record<string, string>; lowPriority?: boolean; whenConnected?: boolean }): Promise<
  | { ok: true; status: 'delivered' | 'queued'; proof?: string }
  | Extract<DeliverOutcome, { ok: false }>
> {
  const occ = occupancy(info)
  const refused = senderRefusal(info, occ)
  if (refused) {
    if (refused.exit === 5) return { ok: false, failure: { kind: refused.reason.startsWith(STUCK_PREFIX) ? 'stuck' : 'deferred', reason: refused.reason, ...(refused.cause && { cause: refused.cause }) } }
    return { ok: false, failure: { kind: refused.exit === 4 ? 'orphaned' : 'gone', reason: refused.reason } }
  }
  // Like a booting one, an unreachable session (its host cannot answer) takes a `queue` send: its bridge flushes the queue on connect.
  const mayWait = opts.queue && !opts.whenConnected
  if (occ === 'unreachable' && !mayWait) {
    const host = hosts.nameOf(info)
    return { ok: false, failure: { kind: 'deferred', reason: host === hosts.localName
      ? `${info.tmuxName} is unreachable (its host cannot be reached): retry later; do not kill or revive it`
      : `session ${info.tmuxName} waits for ${host}: that host is not answering, so nothing is known of the session; retry later; do not kill or revive it` } }
  }
  if ((occ === 'starting' && !mayWait) || (opts.whenConnected && transport.isSettling(info.sessionId))) return { ok: false, failure: { kind: 'deferred', reason: `${info.tmuxName} is still booting — retry in ~${Math.max(1, Math.ceil((ORPHAN_GRACE_MS - bridgeWaitMs(info.createdAt)) / 1000))}s` } }

  const notification = {
    type: 'notification' as const, content: text,
    meta: { source: opts.source ?? 'cli-deliver', ...(opts.initiator && { initiator: opts.initiator }), ...opts.meta },
    ...(opts.lowPriority && { lowPriority: true }),
    // Its bridge can close between the check above and the write: refused then too, never left in a queue beside the copy its sender keeps.
    ...(opts.whenConnected && { neverQueue: true }),
    // The session that sent it, when one did: its send is counted where the message lands (sessions/message-tally.ts).
    ...(opts.sender && { sender: opts.sender }),
  }
  let result: DeliveryResult
  try {
    result = await deliverToAdapter(info, notification, transport.bridgeState(info.sessionId))
  } catch (err) {
    result = { status: 'unknown', reason: String(err) }
  }
  const outcome = outcomeOf(result, !!opts.queue)
  if (!outcome.ok) return outcome
  // Queued behind a session that died after it was chosen: nobody will drain that queue.
  if (outcome.status === 'queued' && occupancy(info) === 'dead') return { ok: false, failure: { kind: 'failed', reason: `${info.tmuxName} died during delivery` } }
  noteHeard(info.threadId)   // in use: boot recovery measures idle from this
  return { ok: true, status: outcome.status, proof: outcome.proof }
}

/** Deliver to a target, healing it by its rule. */
export function deliverToTarget(t: Target, text: string, opts: DeliverOpts): Promise<DeliverOutcome> {
  return deliverVia(() => route(t, text, opts), text, opts)
}

/**
 * The size cap and the idempotency key around one delivery: the key is reserved while in flight and kept only on a
 * landing. `land` resolves the address and lands the message.
 */
export async function deliverVia(land: () => Promise<DeliverOutcome>, text: string, opts: DeliverOpts): Promise<DeliverOutcome> {
  const bytes = Buffer.byteLength(text)
  if (bytes > DELIVER_MAX_MESSAGE_BYTES) return { ok: false, failure: { kind: 'permanent', reason: `message too large (${bytes} bytes, max ${DELIVER_MAX_MESSAGE_BYTES})` } }

  const key = opts.idempotencyKey
  const ttl = opts.idempotencyTtlMs ?? DELIVER_IDEMPOTENCY_TTL_MS
  if (key) {
    const check = checkIdempotency(key)
    if (check.blocked && check.entry.status === 'pending') return { ok: false, failure: { kind: 'in-flight', reason: `delivery with key "${key}" still in flight — retry shortly` } }
    if (check.blocked) {
      const s = registry.get(check.entry.sessionId)
      return { ok: true, duplicate: true, status: 'delivered', revived: false, sessionId: check.entry.sessionId, sessionName: s?.tmuxName ?? check.entry.sessionId, threadId: s?.threadId ?? '' }
    }
    // Reserved without a session id, so a death's bookkeeping can't claim an in-flight key. Never shorter than the
    // default: a short TTL that lapsed mid-delivery would let a retry deliver a second time.
    registerIdempotency(key, '', Math.max(ttl, DELIVER_IDEMPOTENCY_TTL_MS), 'pending')
  }
  const r = await land().catch((err): DeliverOutcome => ({
    ok: false, failure: failureForExit(err instanceof SpecialistError && isExit(err.exit) ? err.exit : 6, err instanceof Error ? err.message : String(err)),
  }))
  if (key) {
    if (r.ok) registerIdempotency(key, r.sessionId, ttl, 'completed')
    else clearIdempotency(key)
  }
  return r
}

const isExit = (n: unknown): n is 3 | 4 | 5 | 6 | 8 => n === 3 || n === 4 || n === 5 || n === 6 || n === 8

function failureForExit(exit: 3 | 4 | 5 | 6 | 8, reason: string): DeliverFailure {
  switch (exit) {
    case 3: return { kind: 'gone', reason }
    case 4: return { kind: 'orphaned', reason }
    case 5: return { kind: 'deferred', reason }
    case 6: return { kind: 'failed', reason }
    case 8: return { kind: 'no-specialist', reason }
  }
}

async function route(t: Target, text: string, opts: DeliverOpts): Promise<DeliverOutcome> {
  if ('spawn' in t) {
    const info = await spawnFresh(t.spawn, opts.initiator)
    return land(info, text, { ...opts, queue: true }, true)
  }
  if ('perConversation' in t) return toConversation(t.perConversation, t.conversation, text, opts, t.wantedName)

  const to = resolveTo(t.to)
  switch (to.kind) {
    case 'main': return toMain(text, opts)
    case 'specialist': return toSpecialist(to.name, text, opts)
    case 'unknown': return { ok: false, failure: { kind: to.malformed ? 'malformed' : 'no-specialist', reason: to.reason } }
    case 'thread': return toThread(to.threadId, text, opts, !!t.revive)
  }
}

/** A thread id: whoever is in it. `revive` heals it first (a specialist's thread as that specialist), and always queues. */
export async function toThread(threadId: string, text: string, opts: DeliverOpts, revive: boolean): Promise<DeliverOutcome> {
  const refused = await relaunchSettled(threadId)
  if (refused) return refused
  // A specialist's thread revives as the specialist: its name, its kickoff for a fresh start, its back-off.
  const owner = revive ? specialistForThread(threadId) : undefined
  if (owner) return toSpecialist(owner, text, opts)
  let revived = false
  if (revive) {
    const r = await reviveThreadForDelivery(threadId, opts.initiator, opts.wanted)
    if (!r.ok) return { ok: false, failure: failureForExit(r.exit, r.reason) }
    revived = r.revived
  }
  const info = occupantOf(threadId)
  if (!info) return { ok: false, failure: { kind: 'gone', reason: threadRegistry.get(threadId) ? `thread ${threadId}'s session is gone — deliver --revive to restart it` : `thread ${threadId} not found` } }
  return land(info, text, { ...opts, queue: opts.queue || revive }, revived)
}

/** A session by name or id (`deliver --session`): never healed. */
export async function toSession(info: SessionInfo, text: string, opts: DeliverOpts): Promise<DeliverOutcome> {
  return land(info, text, opts, false)
}

/** A thread held for a relaunch (sessions/relaunch-hold.ts) has no session for a while: wait for it to settle; a refusal says why. */
async function relaunchSettled(threadId: string): Promise<Extract<DeliverOutcome, { ok: false }> | undefined> {
  const refused = await heldFor({ threadId })
  return refused ? { ok: false, failure: { kind: 'failed', reason: refused } } : undefined
}

async function land(info: SessionInfo, text: string, opts: DeliverOpts, revived: boolean, specialist?: string): Promise<DeliverOutcome> {
  // Its session was relaunched while this message was on its way: it lands on the new launch.
  if (heldFor({ threadId: info.threadId })) {
    const refused = await relaunchSettled(info.threadId)
    if (refused) return refused
    info = occupantOf(info.threadId) ?? info
  }
  if (opts.wanted && !opts.wanted()) return { ok: false, failure: { kind: 'gone', reason: WITHDRAWN.reason } }
  const r = await deliverToSession(info, text, { ...opts, ...(specialist && { meta: { specialist } }) })
  if (!r.ok) return r
  if (opts.fromOperator) { markOperatorWrote(info); registry.debouncedPersist() }
  return { ok: true, status: r.status, ...(r.proof && { proof: r.proof }), sessionId: info.sessionId, sessionName: info.tmuxName, threadId: info.threadId, revived, ...(specialist && { specialist }) }
}

/** `main` (the platform's byte) has no registry record, is reached by its bridge id, and is never revived: `hydra up` owns it.
 *  Its queue is in memory and does not survive a daemon restart. */
function toMain(text: string, opts: DeliverOpts): DeliverOutcome {
  const connected = transport.has('main')
  if (!connected && !opts.queue) return { ok: false, failure: { kind: 'orphaned', reason: 'main not connected — use --queue to queue for later' } }
  transport.sendOrQueue('main', { type: 'notification', content: text, meta: { source: opts.source ?? 'cli-deliver', ...(opts.initiator && { initiator: opts.initiator }) } })
  return { ok: true, status: connected ? 'delivered' : 'queued', sessionId: 'main', sessionName: 'main', threadId: '', revived: false }
}

/** The conversation's own session that runs now. A dead predecessor's record may still be listed, so only a live one counts. */
const liveOwnSession = (to: string, conversation: string): SessionInfo | undefined =>
  [...registry.values()].find(i => isOwnSessionOf(i, to, conversation) && occupied(occupancy(i)))

/** Whether this conversation's own session is running now. */
export const conversationSessionRunning = (to: string, conversation: string): boolean => !!liveOwnSession(to, conversation)

/** How many more conversation sessions `to` may start now: `max_sessions` less those it counts. Infinity without a max_sessions. */
export function placesFree(to: string): number {
  const s = currentHydraConfig().specialists[to]
  return s ? Math.max(0, s.maxSessions - placesTaken(to)) : Infinity
}

/**
 * The conversation sessions counted against `to`'s `max_sessions`, by whose they are (conversationOf, an old id's through
 * `renamed_from`): those running, the cold spawns already decided, and those boot recovery is about to revive. `except` is the
 * asking conversation's own session's name.
 */
function placesTaken(to: string, except?: string): number {
  const ours = (s: Pick<SessionInfo, 'tmuxName' | 'conversation'>) => conversationOf(s)?.specialist === to
  const live = new Set([...registry.values()].filter(i => ours(i) && occupied(occupancy(i))).map(i => i.tmuxName))
  const reviving = [...aboutToRevive().values()].filter(ours).map(i => i.tmuxName)
  const pending = new Set([...(reserved.get(to)?.keys() ?? []), ...reviving].filter(n => n !== except && !live.has(n)))
  return live.size + pending.size
}

/** Cold spawns decided but not yet settled, per specialist: they count against `max_sessions` like a running session. */
const reserved = new Map<string, Map<string, number>>()
const reserve = (to: string, name: string, by: 1 | -1) => {
  const r = reserved.get(to) ?? new Map<string, number>()
  const n = (r.get(name) ?? 0) + by
  if (n > 0) r.set(name, n); else r.delete(name)
  if (r.size) reserved.set(to, r); else reserved.delete(to)
}

/**
 * The name a conversation's session starts under: the one it last ran under (lastOwnSession), so a revive finds its thread; else
 * `wanted` (a schedule's session_name), or its first form no one holds; else `<specialist>_<conversation>`. Held: a session's
 * record, live or dead, with what the registry holds besides (tmux, worktree branches, Codex homes); a specialist's id; a catalog
 * name; or one another conversation has just decided on. A name only in an ended session's history is free again: the thread is
 * found by the conversation, never by the name, so last year's review-w49 is not this year's.
 */
function nameFor(to: string, conversation: string, wanted: string | undefined): string {
  const last = lastOwnSession({ specialist: to, id: conversation })
  if (last) return last.name
  if (!wanted) return conversationSessionName(to, conversation)
  const specialists = new Set([...listSpecialists().map(([id]) => id), ...Object.values(currentHydraConfig().specialists).flatMap(s => [s.id, ...s.renamedFrom])])
  const deciding = new Set([...reserved.values()].flatMap(r => [...r.keys()]))
  const records = registry.usedNames()
  const held = (n: string) => records.has(n) || specialists.has(n) || SESSION_NAMES.includes(n) || deciding.has(n)
  const free = sessionNameForms(wanted).find(n => !held(n))
  if (!free) throw new SpecialistError(`session name ${wanted} is held, and so are ${wanted}-2 to ${wanted}-99, by sessions that are running or recorded: wait for some to end, or change the schedule's session_name`, 3)
  return free
}

/**
 * A conversation's own session of a per-conversation specialist, healed by the rule under its own name: the specialist's
 * recipe (kickoff, model, channel or its thread's channel, its idle else hydra.toml's), a fresh thread, never stored.
 * At most `max_sessions` run at once, counted by placesTaken. Only that decision takes the specialist's lock: a conversation
 * whose session runs goes straight to it, and the spawn and the landing happen outside, so one slow start holds up no one else.
 * `wantedName`: the name a new one opens under (nameFor).
 */
async function toConversation(to: string, conversation: string, text: string, opts: DeliverOpts, wantedName?: string): Promise<DeliverOutcome> {
  const r = await ensureConversation(to, conversation, opts.initiator, wantedName)
  if ('ok' in r) return r
  return land(r.info, text, { ...opts, queue: true }, r.spawned, r.name)
}

/**
 * The conversation's own session, running now: the one that runs (`spawned: false`), else one started by the rule (toConversation's
 * recipe, name, `max_sessions` and lock), in the thread it last ran in while the platform has it. A refusal is returned, not thrown:
 * no such specialist (exit 8), or no place free (exit 5 with `wait`). A start that fails throws, as ensureSpecialist's does.
 * `name`: the name it runs under, which a delivery reports as the specialist it reached.
 */
export async function ensureConversation(to: string, conversation: string, initiator: string, wantedName?: string): Promise<{ info: SessionInfo; spawned: boolean; name: string } | Extract<DeliverOutcome, { ok: false }>> {
  const recipe = await conversationRecipe(to)
  if (!recipe) return { ok: false, failure: { kind: 'no-specialist', reason: `no such specialist: ${to}` } }
  const s = currentHydraConfig().specialists[to]
  // Running already: straight to that very session (a name lookup could find a dead predecessor's record first). One being killed
  // (a kill_and_respawn mid-swap) still reads as running, and a message written to it now is lost with it: wait for its end, as
  // ensureSpecialist does, then look again (the fresh session, or none yet: the start below waits on the swap's thread lock).
  let live = liveOwnSession(to, conversation)
  if (live) {
    if (!await untilKilled(live.sessionId)) return { ok: false, failure: { kind: 'deferred', reason: `${live.tmuxName} is still ending` } }
    live = liveOwnSession(to, conversation)
  }
  if (live) return { info: live, spawned: false, name: live.tmuxName }

  const decided = await withTargetLock(`max:${to}`, async (): Promise<{ name: string } | { live: SessionInfo } | Extract<DeliverOutcome, { ok: false }>> => {
    const now = liveOwnSession(to, conversation)
    if (now) return { live: now }
    const name = nameFor(to, conversation, wantedName)
    if (s) {
      const n = placesTaken(to, name)
      if (n >= s.maxSessions) {
        return { ok: false, failure: { kind: 'wait', reason: `${to} already runs ${n} conversation session${n === 1 ? '' : 's'} (max_sessions ${s.maxSessions}); ${conversation} waits for one to end${s.idleMs ? '' : ', and none ends on its own: give the specialist an idle'}` } }
      }
    }
    reserve(to, name, 1)
    return { name }
  })
  if ('ok' in decided) return decided
  if ('live' in decided) return { info: decided.live, spawned: false, name: decided.live.tmuxName }
  try {
    const { info, spawned } = await ensureSpecialist(decided.name, initiator, recipe, { specialist: to, id: conversation })
    return { info, spawned, name: decided.name }
  } finally {
    reserve(to, decided.name, -1)
  }
}

/** A specialist always queues: whoever is home (or is filled now, by the rule) gets it once its bridge is up. */
async function toSpecialist(name: string, text: string, opts: DeliverOpts): Promise<DeliverOutcome> {
  const { info, spawned } = await ensureSpecialist(name, opts.initiator, undefined, undefined, opts.wanted)
  return land(info, text, { ...opts, queue: true }, spawned, name)
}

function occupantOf(threadId: string): SessionInfo | undefined {
  const id = registry.getByThread(threadId)
  return id ? registry.get(id) : undefined
}

async function spawnFresh(r: Recipe, initiator: string): Promise<SessionInfo> {
  const kickoff = r.kickoffFile ? (await Bun.file(r.kickoffFile).text()).trim() : r.kickoff!
  const idle = r.idle ? parseIdleTtl(r.idle) : null
  const result = await currentRecoveryDeps().doSpawnSession(kickoff, r.channel, undefined, {
    initiator, ...(r.model && { model: r.model }), ...(idle && { ephemeral: true, idleTtlMs: idle }),
  })
  const info = registry.get(result.sessionId)
  if (!info) throw new Error(`spawned session ${result.sessionId} is gone before delivery`)
  return info
}

/**
 * The session a verb (`status`, `kill`, `peek`, `attach`) names: a session name or id (a live one first), a
 * specialist's name (whoever is in its thread), or a thread id (whoever is in it).
 */
export function sessionByName(raw: string): SessionInfo | undefined {
  const named = [...registry.values()].filter(s => s.tmuxName === raw || s.sessionId === raw)
  const live = named.find(s => occupancy(s) !== 'dead')
  if (live ?? named[0]) return live ?? named[0]
  const s = getSpecialist(raw)
  if (s?.threadId) return occupantOf(s.threadId)
  return occupantOf(raw)
}
