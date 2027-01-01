// Who sent a CLI request (shared/caller.ts has the model). Each launch is issued a token; its session's record keeps only the hash, so the
// state files hold nothing a caller could present.

import { createHash, randomBytes, timingSafeEqual } from 'crypto'
import { registry, type SessionInfo } from './registry.js'
import { occupancy } from './session-reachability.js'
import type { CLICommand } from '../shared/cli-protocol.js'
import type { HostName } from '../shared/host-protocol.js'
import { hosts } from '../infra/host/pool.js'

export function issueSessionToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('hex')
  return { token, hash: sessionTokenHash(token) }
}

export const sessionTokenHash = (token: string): string => createHash('sha256').update(token).digest('hex')

/** Constant-time check that `token` hashes to `expectedHash` (hex sha256). */
export function verifySessionToken(token: string | undefined, expectedHash: string): boolean {
  if (!token) return false
  const got = Buffer.from(sessionTokenHash(token), 'utf8')
  const want = Buffer.from(expectedHash, 'utf8')
  return got.length === want.length && timingSafeEqual(got, want)
}

// Holds token hashes, hosts and tmux names for sessions between adapter.launch() and registry.set(), so a fast bridge registering during
// startup is authenticated without getting premature tools or flushes, and a transcript pushed meanwhile is the new session's.
const pendingSessions = new Map<string, { hash: string; host: HostName; tmuxName?: string }>()
// Sessions whose bridge registered before registry.set() ran; finalizeBridgeRegistration drains this once.
const earlyRegisteredSessions = new Map<string, { claudeSessionId?: string }>()

export function notePendingSessionToken(sessionId: string, hash: string, host: HostName = hosts.localName, tmuxName?: string): void {
  pendingSessions.set(sessionId, { hash, host, tmuxName })
}

export function clearPendingSessionToken(sessionId: string): void {
  pendingSessions.delete(sessionId)
}

export function pendingSession(sessionId: string): { sessionTokenHash: string; host: HostName } | undefined {
  const entry = pendingSessions.get(sessionId)
  return entry ? { sessionTokenHash: entry.hash, host: entry.host } : undefined
}

/** The session being launched under `tmuxName` on `host`, before it has a record. */
export function pendingSessionIdOn(host: HostName, tmuxName: string): string | undefined {
  for (const [sessionId, p] of pendingSessions) if (p.host === host && p.tmuxName === tmuxName) return sessionId
  return undefined
}

export function noteEarlyBridgeRegistered(sessionId: string, claudeSessionId?: string): void {
  const prev = earlyRegisteredSessions.get(sessionId)
  const resolved = claudeSessionId || prev?.claudeSessionId
  earlyRegisteredSessions.set(sessionId, { ...(resolved && { claudeSessionId: resolved }) })
}

export const hasEarlyBridgeRegistered = (sessionId: string): boolean => earlyRegisteredSessions.has(sessionId)

export function takeEarlyBridgeRegistered(sessionId: string): { claudeSessionId?: string } | undefined {
  const entry = earlyRegisteredSessions.get(sessionId)
  earlyRegisteredSessions.delete(sessionId)
  return entry
}

export function bridgeRegistrationPolicy(sessionId: string): { expectedHash?: string; requireToken: boolean } {
  const record = registry.get(sessionId)
  if (record) {
    return {
      expectedHash: record.sessionTokenHash,
      requireToken: Boolean(record.sessionTokenHash && record.bridgeToken),
    }
  }
  const pending = pendingSessions.get(sessionId)
  if (pending) return { expectedHash: pending.hash, requireToken: true }
  return { expectedHash: undefined, requireToken: false }
}

/**
 * Authenticate a bridge's `register` message against the session's stored token hash.
 * - Sessions spawned with token-aware bridges (`requireToken: true`) must present the matching token.
 * - Pre-deploy live sessions that already have a `sessionTokenHash` but no `bridgeToken` flag
 *   keep their old bridge alive across a rolling restart (missing token accepted), while a wrong
 *   token is still refused.
 * - Records without a hash (`main`, stray bridges, pre-token legacy records) remain accepted.
 */
export function verifyBridgeRegistration(opts: {
  sessionToken?: string
  expectedHash?: string
  requireToken: boolean
}): { ok: true } | { ok: false; reason: string } {
  if (!opts.expectedHash) return { ok: true }
  if (!opts.sessionToken) {
    return opts.requireToken ? { ok: false, reason: 'missing session token' } : { ok: true }
  }
  if (!verifySessionToken(opts.sessionToken, opts.expectedHash)) return { ok: false, reason: 'session token does not match' }
  return { ok: true }
}

/**
 * Who sent a CLI request: the operator's shell (no claim), the session whose token it presented, or a session that could not show which
 * (`unverified`: a session's environment without a token, a token no session holds or one whose session has ended, or an older CLI's
 * self-reported `callerSessionId`).
 * `hydra kill` refuses `unverified`, with or without `--destroy`; from a session it answers to the kill_session tool's authority
 * (callerRefusal), and a `--destroy` then waits on the thread's open decisions (killDecisions, for an ended thread destroyEndedWithDecisions); a plain kill withdraws nothing and is not held. `hydra spawn` makes a session's spawn its child, as
 * spawn_session does, and treats `unverified` as a session that spawned nothing. `unverified` is never the operator.
 * `hydra deliver` to a Slack conversation takes only the operator, except a held post (`--at`), which a session
 * may hold into a conversation it answers; `--held` and `--cancel` show and cancel the caller's own. No other command reads the caller. It is a cooperative gate (shared/caller.ts says why): it keeps a session
 * to its own tools, not a process that sets out to look like the operator.
 */
/** `main`: the shell main runs in, the operator's for every command, except that main is a session whose destroy waits on open decisions. */
export type CLICaller = { kind: 'operator'; main?: true } | { kind: 'session'; sessionId: string; record: SessionInfo } | { kind: 'unverified'; why: string }

export function cliCaller(req: { caller?: unknown; params: Record<string, unknown> }): CLICaller {
  const claim = req.caller as { token?: unknown; inSession?: unknown; main?: unknown } | undefined
  if (claim && typeof claim === 'object') {
    if (typeof claim.token === 'string' && claim.token) {
      const hash = sessionTokenHash(claim.token)
      const s = [...registry.values()].find(i => i.sessionTokenHash === hash)
      if (!s) return { kind: 'unverified', why: 'the session token it presented belongs to no session hydra knows' }
      // A process that outlived its session (a crash leaves the record behind) does not act as it.
      if (occupancy(s) === 'dead') return { kind: 'unverified', why: `the session token it presented is ${s.tmuxName}'s, which has ended` }
      return { kind: 'session', sessionId: s.sessionId, record: s }
    }
    if (claim.inSession) return { kind: 'unverified', why: 'it runs in a hydra session\'s environment but presented no session token (a session launched before tokens, or one that dropped HYDRA_SESSION_TOKEN)' }
  }
  if (claim && typeof claim === 'object' && claim.main === true) return { kind: 'operator', main: true }
  // An older CLI named its session itself, unchecked: not to be believed, nor read as the operator.
  if (req.params.callerSessionId !== undefined) return { kind: 'unverified', why: 'it named its session (callerSessionId) instead of presenting a session token; update the hydra CLI it runs' }
  return { kind: 'operator' }
}

export type RemoteGate = { ok: true } | { ok: false; reason: string }

/**
 * A `register` that came in on a host's own listener (not the local socket): that host's bridge for one of its own sessions, and nothing else.
 * It needs the session's token (checked against the record, not leniently as `verifyBridgeRegistration` does for older local bridges), a record that names
 * this host, and not `main`. No record (a stray bridge, or a session not yet recorded) refuses: it can retry, and no host may claim an id the daemon has not given it.
 */
export function remoteRegisterGate(msg: { sessionId: string; sessionToken?: string }, sourceHost: HostName, record: { host?: HostName; sessionTokenHash?: string } | undefined): RemoteGate {
  if (msg.sessionId === 'main') return { ok: false, reason: `a remote host (${sourceHost}) cannot register as main` }
  if (!record) return { ok: false, reason: `no session ${msg.sessionId} on record for host ${sourceHost}` }
  if (hosts.nameOf(record) !== sourceHost) return { ok: false, reason: `session ${msg.sessionId} runs on ${hosts.nameOf(record)}, not ${sourceHost}` }
  if (!record.sessionTokenHash || !verifySessionToken(msg.sessionToken, record.sessionTokenHash)) return { ok: false, reason: 'missing or wrong session token' }
  return { ok: true }
}

/** Whether a connection came in on a host's own listener rather than the daemon's local socket. */
export const isRemoteConn = (conn: { sourceHost: HostName }): boolean => conn.sourceHost !== hosts.localName

/**
 * Commands a remote host's listener may forward for one of its own sessions.
 * Everything else (spawn, kill, relaunch, deliver, …) stays on the daemon's local socket.
 */
export const REMOTE_CLI_COMMANDS: ReadonlySet<string> = new Set<CLICommand>(['progress', 'held', 'config-propose', 'config-void'])

const REMOTE_CLI_ALLOWED_LIST = [...REMOTE_CLI_COMMANDS].join(', ')

/**
 * A `cli` request that came in on a host's own listener: never the operator. It must run an allowed command, present the token of a live session
 * that runs on this host, and then has that session's own authority (the same `cliCaller` answer a local session gets). Only the token is read: no `inSession`
 * claim or `callerSessionId` can stand in for it.
 *
 * It runs `cliCaller` -> `occupancy` -> `hosts.of(record)` outside handleCLIRequest's catch, so the SSH-host slice, which adds a second host, must make
 * `hosts.of` answer for every host a record can name.
 */
export function remoteCliGate(req: { command?: unknown; caller?: unknown }, sourceHost: HostName): RemoteGate {
  if (typeof req.command !== 'string') {
    return { ok: false, reason: `command ${req.command === undefined ? '(missing)' : `(non-string ${typeof req.command})`} is not allowed from a remote host (allowed: ${REMOTE_CLI_ALLOWED_LIST})` }
  }
  if (!REMOTE_CLI_COMMANDS.has(req.command)) {
    return { ok: false, reason: `command ${JSON.stringify(req.command)} is not allowed from a remote host (allowed: ${REMOTE_CLI_ALLOWED_LIST})` }
  }
  const caller = cliCaller({ caller: req.caller, params: {} })
  if (caller.kind !== 'session') return { ok: false, reason: caller.kind === 'unverified' ? caller.why : 'a remote host must present a session token' }
  const host = hosts.nameOf(caller.record)
  if (host !== sourceHost) return { ok: false, reason: `session ${caller.sessionId} runs on ${host}, not ${sourceHost}` }
  return { ok: true }
}
