// Single owner for post-register side effects when a non-main session bridge finishes registering
// (called live from `app/bridge-server.ts`, or once from `recordAndAnnounceSpawn` when a fast bridge beat `registry.set`).
import { registry, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { transport } from '../sessions/bridge-transport.js'
import { dispatchReconnect } from '../sessions/protocol-registry.js'
import { resumeIdleLimit } from '../sessions/idle-limit.js'
import { refreshSessionVisual } from '../sessions/anchor-state.js'
import { emit } from '../infra/event-bus.js'
import { engineProfile } from '../shared/engines/index.js'
import type { HostName } from '../shared/host-protocol.js'
import { notePendingFromQueue } from './reply-guard.js'
import { dropsNotificationsNow, landsAsTurn } from './delivery-expectation.js'
import { logCorrelation } from '../sessions/observability.js'

function recordRegisteredClaudeId(
  info: SessionInfo,
  claudeSessionId: string | undefined,
  discover?: (tmuxName: string, host?: HostName) => string | null | undefined,
): void {
  if (!engineProfile(info.engine).recordsClaudeSessionId) return
  const resolved = claudeSessionId || discover?.(info.tmuxName, info.host)
  if (resolved) {
    if (!info.holdsToldConvId) info.holdsToldConvId = info.claudeSessionId || resolved
    info.claudeSessionId = resolved
    registry.persist()
    const thread = threadRegistry.get(info.threadId)
    if (thread) {
      const histEntry = thread.sessionHistory.find(h => h.sessionId === info.sessionId)
      if (histEntry) histEntry.claudeSessionId = resolved
      threadRegistry.persist()
    }
  }
  if (info.sessionId !== 'main') logCorrelation(info)
}

export function finalizeBridgeRegistration(
  sessionId: string,
  info: SessionInfo,
  opts: { claudeSessionId?: string; discover?: (tmuxName: string, host?: HostName) => string | null | undefined } = {},
): void {
  recordRegisteredClaudeId(info, opts.claudeSessionId, opts.discover)
  notePendingFromQueue(sessionId, transport.messageQueues.get(sessionId))
  if (info.adapter && dropsNotificationsNow(info)) transport.settleThenFlush(sessionId, () => landsAsTurn(info.adapter!.turn(info, 0)))
  else transport.flushQueue(sessionId)
  dispatchReconnect(sessionId)
  if (info.sessionType !== 'thread_guest') refreshSessionVisual(info.threadId)
  resumeIdleLimit(sessionId)
  emit('session:bridge-registered', { sessionId, threadId: info.threadId })
}
