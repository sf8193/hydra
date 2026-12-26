/**
 * Codex runtime — the CodexEngine's events wired into the daemon
 * (bindCodexRuntime) and the boot sweep (startCodexRuntime); daemon.ts calls
 * both at boot.
 *
 * Codex app-servers outlive their replaceable tmux TUIs. This module owns the
 * engine event plumbing and reconnects transiently lost daemon connections.
 */

import type { ReconciledTurn } from '../engines/codex-engine.js'
import { codexEngine } from '../sessions/engine-instances.js'
import { codexReconnecting as reconnecting } from '../engines/codex-reconnecting.js'
import { markDead, markRevived, registry, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { dispatchDisconnect } from '../sessions/protocol-registry.js'
import { handleSilenceEvent, noteActivityForSession } from '../app/reply-guard.js'
import { appendFileSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from '../infra/config.js'
import { safeSend } from '../infra/util.js'
import { noteCodexMessage, noteCodexTurnState } from '../engines/codex-observation.js'
import { codexPiggyback } from '../sessions/codex-piggyback.js'
import { refreshSessionVisual } from '../sessions/anchor-state.js'
import { notifyParentOfEnd } from './parent-notice.js'
import type { EngineAdapter } from '../engines/engine-adapter.js'
import type { CodexEngineAdapter } from '../engines/codex-engine-adapter.js'
import { markAttention } from '../infra/home-status.js'
import { noteDeferredWorkStarted } from '../sessions/message-tally.js'
import { nowDate, nowMs } from '../shared/clock.js'

// The reconnect attempts are Codex-internal: not on EngineAdapter, but on every Codex record's adapter.
// A typed guard rather than instanceof: test fixtures stand in duck-typed adapters.
type Reconnectable = Pick<CodexEngineAdapter, 'reachable' | 'resumeThread' | 'connectNewThread'>
const isReconnectable = (a: EngineAdapter): a is EngineAdapter & Reconnectable =>
  typeof (a as Partial<Reconnectable>).reachable === 'function'

/** How long a failed resume waits before the session is started on a new thread. Tests shorten it. */
export const resumeRetry = { ms: 2000 }

/**
 * One reconnect of a Codex record: resume its thread; if that fails, wait, then start a new thread and say the
 * history was lost. The adapter makes each single attempt; the order, the wait and the notice are decided here.
 */
export async function reconnectSession(info: SessionInfo): Promise<boolean> {
  const adapter = info.adapter
  if (!isReconnectable(adapter)) {
    process.stderr.write(`codex-runtime: ${info.tmuxName} has no reconnectable adapter (${adapter.provider}); skipped\n`)
    return false
  }
  if (!await adapter.reachable(info)) return false
  const hadPriorThread = !!info.codexThreadId
  if (hadPriorThread) {
    const resumed = await adapter.resumeThread(info)
    if (resumed === 'connected') return true
    if (resumed === 'lost') return false
    await new Promise(r => setTimeout(r, resumeRetry.ms))
  }
  const started = await adapter.connectNewThread(info)
  if (started === 'failed') return false
  if (hadPriorThread) void safeSend(info.threadId, `⚠️ Session resumed but conversation history was lost. The agent is starting fresh.`)
  return started === 'connected'
}

// ---------------------------------------------------------------------------
// Surface repair
// ---------------------------------------------------------------------------

export const CODEX_SURFACE_REPAIR_DELAYS_MS = [1_000, 3_000] as const

export function scheduleCodexSurfaceRepairs(
  sessionId: string,
  deps = {
    get: (id: string) => registry.get(id),
    ensure: (info: NonNullable<ReturnType<typeof registry.get>>) => !!info.adapter && info.adapter.surface(info) !== null,
    schedule: (fn: () => void, delay: number) => setTimeout(fn, delay),
  },
): void {
  for (const delay of CODEX_SURFACE_REPAIR_DELAYS_MS) {
    deps.schedule(() => {
      const current = deps.get(sessionId)
      if (!current || current.deadAt) return
      deps.ensure(current)
    }, delay)
  }
}

// ---------------------------------------------------------------------------
// Event handlers and helpers — Codex engine events → daemon protocol dispatch (bindCodexRuntime binds them)
// ---------------------------------------------------------------------------

// After a restart or reconnect: record what thread/resume says the last turn
// did, for the reply guard. Observation only — no surface repair, key flush or
// silence handling; the scheduler stays RPC-owned.
export function onTurnReconciled(sessionId: string, t: ReconciledTurn): void {
  if (!registry.get(sessionId)) return
  noteCodexTurnState(sessionId, true)
  // completedAt is epoch SECONDS, so `at` is floored: a turn that finished less
  // than 1s after the message was delivered reads as older than it and is
  // deliberately not relayed — erring toward never relaying a stale answer.
  // No completedAt → at 0: an answer of unknown age is never relayed as new.
  if (t.lastAgentText) noteCodexMessage(sessionId, t.lastAgentText, t.completedAt ? t.completedAt * 1000 : 0)
}

// Append-only samples, one per turn (contextUsage fires once per completed
// turn). Registry only ever keeps the latest snapshot per session, so there's
// no history to compute turn-over-turn token growth from — this is that
// history, so "does turn count or payload size actually drive codex token
// cost" (open question from tonight's reviews) has real data to answer it
// from, instead of staying an assumption indefinitely.
const CONTEXT_USAGE_LOG = join(STATE_DIR, 'context-usage-samples.jsonl')
function logContextUsageSample(sessionId: string, tmuxName: string, usage: { usedTokens: number; contextWindow: number; percent: number }): void {
  try {
    appendFileSync(CONTEXT_USAGE_LOG, JSON.stringify({ ts: nowMs(), sessionId, tmuxName, ...usage }) + '\n')
  } catch (err) {
    process.stderr.write(`daemon: failed to log context usage sample: ${err}\n`)
  }
}

// The one place a Codex record dies (reconnect exhaustion, or a failed boot probe).
// After it, liveness is 'dead' and deadAt records the verdict. Queued input is dropped
// with a notice (Sam, 2026-09-28); piggyback items may be lost.
export function finaliseCodexDeath(info: SessionInfo): void {
  reconnecting.delete(info.sessionId)
  const freshDeath = markDead(info, 'died from crash')
  codexPiggyback.clear(info.sessionId)
  const { queued, unknown } = codexEngine.discardSession(info.sessionId)
  process.stderr.write(`codex-bootstrap: ${info.tmuxName} is dead (app-server unreachable); dropped ${queued} queued, ${unknown} unknown\n`)
  if (freshDeath) notifyParentOfEnd(info, 'died from crash', 'app-server unreachable')
  if (info.ephemeral) return
  refreshSessionVisual(info.threadId, { state: 'crashed' })
  const lost = [
    queued ? `${queued} queued message(s) were not delivered.` : '',
    unknown ? 'Delivery of 1 message is unknown.' : '',
  ].filter(Boolean).join(' ')
  void safeSend(info.threadId, `⚠️ \`${info.tmuxName}\` (Codex) lost its app-server and could not reconnect — it is dead.${lost ? ` ${lost}` : ''} Type \`resume\` or \`respawn\`.`)
}

type ReconnectDeps = {
  get: (id: string) => SessionInfo | undefined
  wait: (ms: number) => Promise<unknown>
  persist: () => void
  failed: (id: string) => void
  finalise: (info: SessionInfo) => void
  reconnect: (info: SessionInfo) => Promise<boolean>
}
export const reconnectDeps: ReconnectDeps = {
  get: (id: string) => registry.get(id),
  wait: (ms: number) => new Promise(resolve => setTimeout(resolve, ms)),
  persist: () => registry.persist(),
  failed: (id: string) => dispatchDisconnect(id),
  finalise: finaliseCodexDeath,
  reconnect: reconnectSession,
}

export async function reconnectCodexAfterDisconnect(
  sessionId: string,
  overrides: Partial<ReconnectDeps> = {},
): Promise<boolean> {
  const deps = { ...reconnectDeps, ...overrides }
  const delays = [250, 750, 1_500]
  for (const delay of delays) {
    await deps.wait(delay)
    const info = deps.get(sessionId)
    // suppressAutoRecover: its end was deliberate (a keepRecord kill), so a late disconnect event does not bring it back.
    if (!info || !info.codexThreadId || !info.adapter || info.suppressAutoRecover) return false
    try {
      const ok = await deps.reconnect(info)
      if (deps.get(sessionId) !== info) return false // replaced/removed meanwhile (invariant 10)
      if (!ok) continue
      markRevived(info)
      deps.persist()
      info.adapter.surface(info)
      process.stderr.write(`codex-bootstrap: restored app-server connection for ${info.tmuxName}\n`)
      return true
    } catch (err) {
      process.stderr.write(`codex-bootstrap: reconnect attempt failed for ${info.tmuxName}: ${err}\n`)
    }
  }

  // Terminal: release the grace first, so everything told of the death below
  // (protocol runs via failed) already sees the session as not alive.
  reconnecting.delete(sessionId)
  const info = deps.get(sessionId)
  if (info && !info.deadAt) deps.finalise(info)
  deps.failed(sessionId)
  return false
}

/** Binds the Codex engine's events to the daemon; daemon.ts calls it once at boot. */
export function bindCodexRuntime(): void {
  codexEngine.on('message', (sessionId: string, text: string) => {
    const info = registry.get(sessionId)
    if (!info) return
    info.lastActive = nowMs()
    noteActivityForSession(info.tmuxName) // idempotent: sets a flag on this session's pending entries
    noteCodexMessage(sessionId, text)
    noteCodexTurnState(sessionId, false) // still producing — not the final answer yet
  })

  codexEngine.on('autoApproved', (sessionId: string, method: string) => {
    const info = registry.get(sessionId)
    if (info?.spawnLogPath) {
      try { appendFileSync(info.spawnLogPath, `[${nowDate().toISOString()}] auto-approved: ${method}\n`) } catch {}
    }
  })

  codexEngine.on('turnCompleted', (sessionId: string) => {
    const info = registry.get(sessionId)
    if (!info) return
    noteCodexTurnState(sessionId, true)
    // The remote TUI may exit with the completed turn. Repair its tmux surface
    // immediately so the next protocol turn/keys command has somewhere to land.
    info.adapter?.surface(info)
    // The remote TUI may disappear just after turn/completed. Recheck after that
    // teardown window; the provider is idempotent when the surface stayed alive.
    scheduleCodexSurfaceRepairs(sessionId)
    handleSilenceEvent(info.tmuxName)
  })

  codexEngine.on('deferredTurnStarted', (sessionId: string, text: string) => {
    noteDeferredWorkStarted(sessionId, text)
  })

  codexEngine.on('turnReconciled', onTurnReconciled)

  codexEngine.on('turnStalled', (sessionId: string, reason: string) => {
    const info = registry.get(sessionId)
    if (!info) return
    markAttention(info, info.threadId)
    registry.debouncedPersist()
    void safeSend(info.threadId, `⚠️ Codex needs attention: ${reason || 'turn progress is unresolved.'}`)
  })

  codexEngine.on('turnDeliveryUnknown', (sessionId: string, _text: string, err: unknown) => {
    const info = registry.get(sessionId)
    if (!info) return
    void safeSend(info.threadId, `⚠️ Codex input delivery is uncertain; retaining it while checking thread history. ${String(err)}`)
  })

  codexEngine.on('usageWarning', (sessionId: string, usedPercent: number) => {
    const info = registry.get(sessionId)
    if (!info) return
    void safeSend(info.threadId, `⚠️ Codex usage at **${usedPercent}%** of weekly limit.`)
  })

  codexEngine.on('contextUsage', (sessionId: string, usage: { usedTokens: number; contextWindow: number; percent: number }) => {
    const info = registry.get(sessionId)
    if (!info) return
    info.contextUsage = { ...usage, updatedAt: nowMs() }
    registry.persist()
    logContextUsageSample(sessionId, info.tmuxName, usage)
  })

  codexEngine.on('disconnected', (sessionId: string) => {
    if (reconnecting.has(sessionId)) return
    reconnecting.add(sessionId)
    void reconnectCodexAfterDisconnect(sessionId).finally(() => reconnecting.delete(sessionId))
  })
}

// ---------------------------------------------------------------------------
// Reconnection — on daemon startup, reconnect persisted codex sessions
// ---------------------------------------------------------------------------

// records: the Codex records at boot. Only live ones reconnect, one at a time; a
// record dead before the restart stays dead (recovery is `resume`).
export async function reconnectCodexSessions(records: readonly SessionInfo[]): Promise<void> {
  const codexSessions = records.filter(s => !s.deadAt)
  if (codexSessions.length === 0) return

  // Until its turn in the sweep, a record is alive in grace (isCodexReconnecting),
  // not dead: the sweep is sequential and each attempt can take tens of seconds.
  for (const info of codexSessions) reconnecting.add(info.sessionId)
  let reconnected = 0
  for (const info of codexSessions) {
    // Everything per record sits in one try/finally: an exception anywhere (the
    // reconnect, finalising, the surface) must neither abort the sweep nor leave
    // this record alive in grace forever.
    try {
      if (!info.adapter) continue
      let connected = false
      try {
        connected = await reconnectDeps.reconnect(info)
      } catch (err) {
        process.stderr.write(`codex-bootstrap: reconnect threw for ${info.tmuxName}: ${err}\n`)
      }
      reconnecting.delete(info.sessionId)
      if (registry.get(info.sessionId) !== info) continue // replaced during the sweep: not ours to finalise
      if (info.deadAt) continue // ended while it waited its turn (the idle reaper's keepRecord kill): its death is already written
      if (!connected) {
        finaliseCodexDeath(info)
        continue
      }
      const entry = threadRegistry.get(info.threadId)?.sessionHistory.find(e => e.sessionId === info.sessionId)
      if (entry) {
        entry.codexThreadId = info.codexThreadId
        entry.codexHomeName = info.codexHomeName ?? info.tmuxName
        entry.model = info.sessionMetadata?.model
        threadRegistry.persist()
      }
      reconnected++
      info.adapter.surface(info)
    } catch (err) {
      process.stderr.write(`codex-bootstrap: sweep failed for ${info.tmuxName}: ${err}\n`)
    } finally {
      reconnecting.delete(info.sessionId)
    }
  }
  registry.persist()
  if (reconnected > 0) process.stderr.write(`codex-bootstrap: reconnected ${reconnected} codex session(s)\n`)
}

/** The boot sweep, logging how it ended. Never rejects. Call bindCodexRuntime() first: the sweep connects sessions whose events need its handlers. */
export function startCodexRuntime(records: readonly SessionInfo[]): Promise<void> {
  return reconnectCodexSessions(records).then(() => {
    process.stderr.write('daemon: codex reconnection sweep complete\n')
  }).catch(err => {
    process.stderr.write(`daemon: codex reconnection failed: ${err}\n`)
  })
}
