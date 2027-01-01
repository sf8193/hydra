// sessions/conversation-id.ts
//
// Single lookup owner for a session's conversation id: live/hook engine state wins over persisted record fields.

import type { ProviderId } from '../engines/engine-adapter.js'
import type { SessionInfo } from './registry.js'
import { resolveEngine } from './engine-instances.js'

export function conversationIdOf(
  rec: { sessionId: string; engine: ProviderId; claudeSessionId?: string; codexThreadId?: string },
  live?: Pick<SessionInfo, 'tmuxName' | 'host'>,
): string | undefined {
  const adapter = resolveEngine(rec.engine)
  return adapter.conversationOfSession?.(rec.sessionId)
    ?? (live ? adapter.conversationNow?.(live) : undefined)
    ?? rec.claudeSessionId ?? rec.codexThreadId
}
