// What spawn_session's `fork_from` names: the conversation a fork copies, found by session name, by Claude's sessionId, or as the caller's predecessor.

import { existsSync } from 'fs'
import { registry, threadRegistry, type Predecessor, type SessionInfo, type ThreadSessionEntry } from '../sessions/registry.js'
import { hosts } from '../infra/host/pool.js'
import { shq } from '../infra/exported-file.js'
import type { HostName, InspectForkErrorKind } from '../shared/host-protocol.js'
import { resolveEngine } from '../sessions/engine-instances.js'
import { conversationIdOf } from '../sessions/conversation-id.js'
import { conversationsOf } from '../infra/conversations.js'
import { occupancy } from '../sessions/session-reachability.js'
import { UUID } from '../shared/constants.js'
import { ENGINE_PROFILES, type EngineName } from '../shared/engines/index.js'
import { claudeLaunchCwd, predecessorOf } from './session-lifecycle.js'

/** Fork source with `host` normalized via `hosts.nameOf(...)` so `SpawnOpts.host` is never ambiguously undefined. */
export type ResolvedForkSource = Predecessor & { host: HostName }

/** What a session is looked up by, kept both on its record and in thread history. */
type SessionKeys = Pick<ThreadSessionEntry, 'sessionId' | 'tmuxName' | 'engine' | 'claudeSessionId' | 'codexThreadId'>

/**
 * The session a name or an id matches: the live record, else the latest dead record,
 * else the latest thread-history entry. Never its successor — that is a different conversation.
 */
function findSession(matches: (s: SessionKeys) => boolean): { record: SessionInfo } | { history: ThreadSessionEntry } | undefined {
  const records = [...registry.values()].filter(matches)
  const record = records.find(s => occupancy(s) !== 'dead') ?? records.sort((a, b) => (b.deadAt ?? 0) - (a.deadAt ?? 0))[0]
  if (record) return { record }
  let latest: ThreadSessionEntry | undefined
  for (const thread of threadRegistry.threads.values()) {
    for (const h of thread.sessionHistory) {
      if (matches(h) && (h.endedAt ?? h.startedAt) >= (latest ? latest.endedAt ?? latest.startedAt : -Infinity)) latest = h
    }
  }
  return latest && { history: latest }
}

const goneError = (name: string) => new Error(`fork_from: no transcript found for ${name} — its conversation is gone; spawn fresh with read_thread instead`)

const inspectFailure = (name: string, res: { kind: InspectForkErrorKind; reason: string }): Error =>
  res.kind === 'cwd_missing' ? new Error(`cannot fork: ${res.reason}`) : goneError(name)

const noIdError = (name: string) => new Error(`fork_from: ${name} has no conversation id to fork — spawn fresh with read_thread instead`)

async function inspectForkOrThrow(host: HostName, name: string, claudeSessionId: string, cwd?: string): Promise<string> {
  const inspected = await hosts.of({ host }).runTask({ kind: 'inspect_fork', claudeSessionId, ...(cwd !== undefined && { cwd }) })
  if (!inspected.ok) throw inspectFailure(name, inspected)
  return inspected.cwd
}

/** A fork source rebuilt from a history entry, whose record is gone. History keeps no cwd: a Claude transcript names it. */
async function forkSourceOfHistory(h: ThreadSessionEntry): Promise<{ source: ResolvedForkSource; inspectedRemote?: true } | undefined> {
  const { engine } = h
  const fork = resolveEngine(engine).recoveryPlan({ tmuxName: h.tmuxName, claudeSessionId: h.claudeSessionId, codexThreadId: h.codexThreadId, codexHomeName: h.codexHomeName }).fork
  if (!fork) return undefined
  const host = hosts.nameOf(h)
  const isLocal = host === hosts.localName
  let cwd: string | undefined
  let inspectedRemote: true | undefined
  if (fork.claudeSessionId) {
    if (isLocal) {
      cwd = claudeLaunchCwd(fork.claudeSessionId)
    } else {
      cwd = await inspectForkOrThrow(host, h.tmuxName, fork.claudeSessionId)
      inspectedRemote = true
    }
  } else {
    cwd = process.env.SPAWN_CWD
  }
  if (!cwd) throw goneError(h.tmuxName)
  return { source: { engine, fork, cwd, host, ...(h.model ? { model: h.model } : {}) }, inspectedRemote }
}

/** Throws when the engine's profile says its sessions cannot be forked. */
function refuseUnforkable(engine: EngineName, name: string): void {
  const { forkable, label } = ENGINE_PROFILES[engine]
  if (!forkable) throw new Error(`fork_from: ${name} runs on the ${label} engine, and ${label} sessions cannot be forked — spawn fresh with read_thread instead`)
}

/** A found session's fork source. Its engine is asked first: one that cannot fork has no plan, and "no conversation id" would blame the wrong thing. */
async function forkSourceOf(found: NonNullable<ReturnType<typeof findSession>>): Promise<{ source: ResolvedForkSource; inspectedRemote?: true }> {
  const { engine, tmuxName } = 'record' in found ? found.record : found.history
  refuseUnforkable(engine, tmuxName)
  if ('record' in found) {
    const raw = predecessorOf(found.record)
    if (!raw) throw noIdError(tmuxName)
    return { source: { ...raw, host: hosts.nameOf(raw) } }
  }
  const built = await forkSourceOfHistory(found.history)
  if (!built) throw noIdError(tmuxName)
  return built
}

/** The exact form of a Claude conversation's sessionId: fork_from reads a value in it as an id, never as a name. */
const CONVERSATION_ID = new RegExp(`^${UUID}$`, 'i')

/** The live session that is in this conversation now, as a record of it: after a `/clear` the stored id is the old one until the bridge reconnects. */
function sessionNowIn(id: string): { record: SessionInfo } | undefined {
  const live = [...registry.values()].find(s => occupancy(s) !== 'dead' && resolveEngine(s.engine).conversationNow?.(s) === id)
  return live && { record: { ...live, claudeSessionId: id } }
}

/** The fork source of one Claude conversation: hydra's own record of it, else its transcript, which names the folder but no session or model. */
async function forkSourceOfConversation(id: string): Promise<ResolvedForkSource> {
  const found = findSession(s => s.claudeSessionId === id) ?? sessionNowIn(id)
  if (found) {
    const { source, inspectedRemote } = await forkSourceOf(found)
    if (!inspectedRemote) await inspectForkOrThrow(source.host, source.fork.parentName, id, source.cwd)
    return source
  }
  const inspected = await hosts.local.runTask({ kind: 'inspect_fork', claudeSessionId: id })
  if (inspected.ok) {
    // A launch marks its folder as trusted for good, which lets the folder's own Claude settings and hooks run: a copy must not be what grants that.
    if (!inspected.trusted) {
      throw new Error(`fork_from: hydra has no record of conversation ${id}, and Claude does not trust the folder it ran in, ${inspected.cwd} — a fork would trust it for good. If it should be trusted, the operator runs \`CLAUDE_CONFIG_DIR=${shq(inspected.claudeConfigDir)} claude\` there once and accepts the trust question`)
    }
    return { engine: 'claude', fork: { claudeSessionId: id, parentName: `conversation ${id.slice(0, 8)}` }, cwd: inspected.cwd, host: hosts.localName }
  }
  if (inspected.kind === 'cwd_missing') throw new Error(`cannot fork: ${inspected.reason}`)
  const other = findSession(s => s.sessionId === id || s.codexThreadId === id || conversationsOf(s.sessionId).includes(id))
    ?? findSession(s => registry.has(s.sessionId) && conversationIdOf(s) === id)
  if (other) {
    const { engine, tmuxName } = 'record' in other ? other.record : other.history
    refuseUnforkable(engine, tmuxName)
    throw new Error(`fork_from: ${id} is hydra's own session id for ${tmuxName} — pass the Claude conversation's sessionId, the name of its transcript file`)
  }
  throw new Error(`fork_from: no Claude conversation ${id} — no session has it, and no transcript on disk with that id names the folder it ran in`)
}

/**
 * spawn_session fork_from: a session name, a Claude conversation's sessionId, or "predecessor" for the caller's own.
 *
 * Reads are universal, authority is the spawner's. Any session can fork any other, by name or by id:
 * every session runs as the same user and can already read any transcript on disk, so a
 * fork grants no new information access. Control of the fork (kill, peek, death notice)
 * belongs to the spawner — see isParentOf.
 */
export async function resolveForkSource(from: string, callerSessionId: string | undefined): Promise<ResolvedForkSource> {
  let source: ResolvedForkSource
  let inspectedRemote = false
  if (from === 'predecessor') {
    const caller = callerSessionId ? registry.get(callerSessionId) : undefined
    const raw = caller?.predecessor
    if (!raw) throw new Error(`fork_from="predecessor": ${caller?.tmuxName ?? 'this session'} has no predecessor — only a session that took over by handoff has one`)
    refuseUnforkable(raw.engine, raw.fork.parentName)
    source = { ...raw, host: hosts.nameOf(raw) }
  } else if (CONVERSATION_ID.test(from)) {
    return forkSourceOfConversation(from.toLowerCase())
  } else {
    const found = findSession(s => s.tmuxName === from)
    if (!found) throw new Error(`fork_from: no session named "${from}" — call list_sessions for live names`)
    const built = await forkSourceOf(found)
    source = built.source
    inspectedRemote = !!built.inspectedRemote
  }
  // Checked on the owning host before doSpawnSession creates a thread; Spawn Stage 3 / Host.launch backstop resumes.
  if (inspectedRemote) return source
  if (source.host !== hosts.localName && source.fork.claudeSessionId) {
    await inspectForkOrThrow(source.host, source.fork.parentName, source.fork.claudeSessionId, source.cwd)
  } else if (source.host === hosts.localName && !existsSync(source.cwd)) {
    throw new Error(`cannot fork: the source's launch directory ${source.cwd} no longer exists`)
  }
  return source
}
