// What spawn_session's `fork_from` names: the conversation a fork copies, found by session name, by Claude's sessionId, or as the caller's predecessor.

import { existsSync } from 'fs'
import { registry, threadRegistry, type Predecessor, type SessionInfo, type ThreadSessionEntry } from '../sessions/registry.js'
import { CLAUDE_CONFIG } from '../infra/config.js'
import { claudeTrusts } from '../infra/claude-trust.js'
import { shq } from '../infra/exported-file.js'
import { transcriptPathFor } from '../infra/usage.js'
import { resolveEngine } from '../sessions/engine-instances.js'
import { occupancy } from '../sessions/session-reachability.js'
import { UUID } from '../shared/constants.js'
import { ENGINE_PROFILES, type EngineName } from '../shared/engines/index.js'
import { claudeLaunchCwd, predecessorOf } from './session-lifecycle.js'

/** What a session is looked up by, kept both on its record and in thread history. */
type SessionKeys = Pick<ThreadSessionEntry, 'sessionId' | 'tmuxName' | 'claudeSessionId' | 'codexThreadId'>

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

/** A fork source rebuilt from a history entry, whose record is gone. History keeps no cwd: a Claude transcript names it. */
function forkSourceOfHistory(h: ThreadSessionEntry): Predecessor | undefined {
  const { engine } = h
  const fork = resolveEngine(engine).recoveryPlan({ tmuxName: h.tmuxName, claudeSessionId: h.claudeSessionId, codexThreadId: h.codexThreadId, codexHomeName: h.codexHomeName }).fork
  if (!fork) return undefined
  // An engine that cannot fork is refused before this, so its missing cwd never matters.
  const cwd = fork.claudeSessionId ? claudeLaunchCwd(fork.claudeSessionId) : process.env.SPAWN_CWD
  if (!cwd) throw goneError(h.tmuxName)
  return { engine, fork, cwd, ...(h.model ? { model: h.model } : {}) }
}

/** Throws when the engine's profile says its sessions cannot be forked. */
function refuseUnforkable(engine: EngineName, name: string): void {
  const { forkable, label } = ENGINE_PROFILES[engine]
  if (!forkable) throw new Error(`fork_from: ${name} runs on the ${label} engine, and ${label} sessions cannot be forked — spawn fresh with read_thread instead`)
}

/** A found session's fork source. Its engine is asked first: one that cannot fork has no plan, and "no conversation id" would blame the wrong thing. */
function forkSourceOf(found: NonNullable<ReturnType<typeof findSession>>): Predecessor {
  const { engine, tmuxName } = 'record' in found ? found.record : found.history
  refuseUnforkable(engine, tmuxName)
  const source = 'record' in found ? predecessorOf(found.record) : forkSourceOfHistory(found.history)
  if (!source) throw new Error(`fork_from: ${tmuxName} has no conversation id to fork — spawn fresh with read_thread instead`)
  return source
}

/** The exact form of a Claude conversation's sessionId: fork_from reads a value in it as an id, never as a name. */
const CONVERSATION_ID = new RegExp(`^${UUID}$`, 'i')

/** The live session that is in this conversation now, as a record of it: after a `/clear` the stored id is the old one until the bridge reconnects. */
function sessionNowIn(id: string): { record: SessionInfo } | undefined {
  const live = [...registry.values()].find(s => occupancy(s) !== 'dead' && resolveEngine(s.engine).conversationNow?.(s) === id)
  return live && { record: { ...live, claudeSessionId: id } }
}

/** The fork source of one Claude conversation: hydra's own record of it, else its transcript, which names the folder but no session or model. */
function forkSourceOfConversation(id: string): Predecessor {
  const found = findSession(s => s.claudeSessionId === id) ?? sessionNowIn(id)
  if (found) {
    const source = forkSourceOf(found)
    // A record outlives its transcript, and the launch would resume a file that is not there.
    if (!transcriptPathFor(id)) throw goneError(source.fork.parentName)
    return source
  }
  const cwd = claudeLaunchCwd(id)
  if (cwd) {
    // A launch marks its folder as trusted for good, which lets the folder's own Claude settings and hooks run: a copy must not be what grants that.
    if (existsSync(cwd) && !claudeTrusts(cwd, CLAUDE_CONFIG)) {
      throw new Error(`fork_from: hydra has no record of conversation ${id}, and Claude does not trust the folder it ran in, ${cwd} — a fork would trust it for good. If it should be trusted, the operator runs \`CLAUDE_CONFIG_DIR=${shq(CLAUDE_CONFIG)} claude\` there once and accepts the trust question`)
    }
    return { engine: 'claude', fork: { claudeSessionId: id, parentName: `conversation ${id.slice(0, 8)}` }, cwd }
  }
  const other = findSession(s => s.sessionId === id || s.codexThreadId === id)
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
export function resolveForkSource(from: string, callerSessionId: string | undefined): Predecessor {
  let source: Predecessor | undefined
  if (from === 'predecessor') {
    const caller = callerSessionId ? registry.get(callerSessionId) : undefined
    source = caller?.predecessor
    if (!source) throw new Error(`fork_from="predecessor": ${caller?.tmuxName ?? 'this session'} has no predecessor — only a session that took over by handoff has one`)
    refuseUnforkable(source.engine, source.fork.parentName)
  } else if (CONVERSATION_ID.test(from)) {
    source = forkSourceOfConversation(from.toLowerCase())
  } else {
    const found = findSession(s => s.tmuxName === from)
    if (!found) throw new Error(`fork_from: no session named "${from}" — call list_sessions for live names`)
    source = forkSourceOf(found)
  }
  // Checked here, before doSpawnSession creates a thread; its own check is the backstop for resumes.
  if (!existsSync(source.cwd)) throw new Error(`cannot fork: the source's launch directory ${source.cwd} no longer exists`)
  return source
}
