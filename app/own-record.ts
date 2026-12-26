// What a session writes onto its own record and nothing else: its description (set_description) and its progress
// (set_progress). Neither posts; each refreshes what draws it.
import { registry } from '../sessions/registry.js'
import { refreshSessionVisual } from '../sessions/anchor-state.js'
import type { ToolArgsMap } from '../shared/tool-args.js'
import { refreshDashboard } from './dashboard.js'
import { applyProgress, refusalLead } from './progress.js'

export function setDescription({ session_id: sessionId, description }: ToolArgsMap['set_description']): string {
  if (!sessionId || !description) throw new Error('session_id and description are required')
  const info = registry.get(sessionId)
  if (!info) throw new Error('session not found')
  info.description = description.slice(0, 120)
  registry.persist()
  refreshSessionVisual(info.threadId)
  refreshDashboard()
  return `description set for ${info.tmuxName}`
}

/** Progress with nothing posted: no reply bookkeeping (reply marks, the reply guard, lastReplyId) moves, so it answers no one. */
export function setProgress(callerSessionId: string | undefined, { progress }: ToolArgsMap['set_progress']): string {
  const info = registry.get(callerSessionId ?? '')
  if (!info) throw new Error('set_progress: no session record to keep progress on')
  const r = applyProgress(info, progress)
  if (r.kind === 'invalid') throw new Error(`progress not changed: ${r.why}`)
  if (r.kind === 'keep') throw new Error('progress not changed: null keeps what you last said; send { in_flight, next, needs_you, holder } to change it')
  refreshDashboard()
  // A refused overview is an error, not a note: the call did not do what was asked, and an error is what a caller (the model, or `hydra progress`'s exit code) reads as one.
  if (r.refused) throw new Error(`${refusalLead(r)}${r.note ? `\n${r.note}` : ''}`)
  return `progress set, nothing posted${r.note ? `\n${r.note}` : ''}`
}
