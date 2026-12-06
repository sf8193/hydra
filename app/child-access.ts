import { registry, isParentOf, type SessionInfo } from '../sessions/registry.js'

/** Refuses a non-main session that did not spawn `target`, for a read (peek). An act on a child uses callerRefusal (destroy.ts), which also refuses an unknown caller. */
export function assertMayPeek(callerSessionId: string | undefined, target: SessionInfo): void {
  if (!callerSessionId || callerSessionId === 'main') return
  const caller = registry.get(callerSessionId)
  if (caller && !isParentOf(caller, target)) throw new Error(`peek denied — "${target.tmuxName}" is not a child of your session`)
}
