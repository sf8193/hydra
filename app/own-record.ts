// What a session writes onto its own record, or its own thread's, and nothing else: its description (set_description), its progress
// (set_progress), its waits (app/waits.ts) and its holds (app/holds.ts). None posts; each refreshes what draws it.
import { registry } from '../sessions/registry.js'
import { refreshSessionVisual } from '../sessions/anchor-state.js'
import type { ParsedToolCall, ToolArgsMap } from '../shared/tool-args.js'
import { HOLD_TOOL } from '../shared/holds.js'
import { WAIT_TOOL } from '../shared/waits.js'
import { refreshDashboard } from './dashboard.js'
import { holdTool } from './holds.js'
import { applyProgress, refusalLead } from './progress.js'
import { waitTool } from './waits.js'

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

type OwnRecordCall = Extract<ParsedToolCall, { name: 'set_description' | 'set_progress' | typeof WAIT_TOOL | typeof HOLD_TOOL }>
export const isOwnRecordTool = (call: ParsedToolCall): call is OwnRecordCall => call.name === 'set_description' || call.name === 'set_progress' || call.name === WAIT_TOOL || call.name === HOLD_TOOL

/** Runs one of them, and returns what the session is told. */
export function runOwnRecordTool(call: OwnRecordCall, callerSessionId: string | undefined): string {
  switch (call.name) {
    case 'set_description': return setDescription(call.args)
    case 'set_progress': return setProgress(callerSessionId, call.args)
    case WAIT_TOOL: return waitTool(callerSessionId, call.args)
    case HOLD_TOOL: return holdTool(callerSessionId, call.args)
  }
}
