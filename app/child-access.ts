import { registry, isParentOf, type SessionInfo } from '../sessions/registry.js'

/** Refuses a non-main session that did not spawn `target`. `verb` names the refused act ("peek", "review"). */
export function assertChildOf(callerSessionId: string | undefined, target: SessionInfo, verb: string): void {
  if (!callerSessionId || callerSessionId === 'main') return
  const caller = registry.get(callerSessionId)
  if (caller && !isParentOf(caller, target)) throw new Error(`${verb} denied — "${target.tmuxName}" is not a child of your session`)
}
