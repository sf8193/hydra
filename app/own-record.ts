// What a session writes onto its own record, or its own thread's, and nothing else: its description (set_description), its progress
// (set_progress), its waits (app/waits.ts) and its holds (app/holds.ts). None posts; each refreshes what draws it.
import { applySessionItems } from '../sessions/items.js'
import { registry, sessionItemsOf, type SessionInfo } from '../sessions/registry.js'
import { refreshSessionVisual } from '../sessions/anchor-state.js'
import { usesV5ItemsApi } from '../sessions/tool-surface.js'
import { nowMs } from '../shared/clock.js'
import { formatOpenEcho, openItems } from '../shared/items.js'
import { parseToolCall, PROGRESS_IGNORED, progressArgs, saysItems, type ItemsArgs, type ParsedToolCall, type ToolArgsMap } from '../shared/tool-args.js'
import { HOLD_TOOL } from '../shared/holds.js'
import { WAIT_TOOL } from '../shared/waits.js'
import { refreshDashboard } from './dashboard.js'
import { holdTool } from './holds.js'
import { clearSaid } from './legacy-progress-adapter.js'
import { keepPlan } from './plan.js'
import { applyProgress, recordProgress, refusalLead } from './progress.js'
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

/** Told to a session that stops with work still its own. */
const IDLE_WITH_WORK = 'you are idle, but these are still on "me": go on with them, or set on to who each waits on'

/**
 * Stores what a session says of its work with `now`, `items` and `plan`, and returns what it is told: what was not taken, and its open items.
 * `refused`: why it, or its items, were not stored. `context`: the reply that carried them, when it is in the session's own conversation.
 */
function sayItems(info: SessionInfo, { now, items, plan }: ItemsArgs, context: { contextMsgId?: string; contextMsgUrl?: string } = {}): { told: string; refused?: string } {
  const nowRead = now === null || typeof now === 'string', listed = Array.isArray(items)
  const r = applySessionItems(info, nowRead ? now : info.now ?? null, listed ? items : [], context)
  if ('refused' in r) return { told: '', refused: `${PROGRESS_IGNORED} ${r.refused}` }
  const planNote = keepPlan(info, plan, nowMs())
  // What it said before stands until a change is taken, or its `now` is read with words in it or an empty list beside it.
  const cleared = listed && (r.accepted || (nowRead && (!items.length || info.now !== undefined))) && clearSaid(info)
  const open = openItems(sessionItemsOf(info))
  const mine = nowRead && info.now === undefined && !open.some(i => i.on.kind === 'operator') ? open.filter(i => i.on.kind === 'me') : []
  const told = [
    ...r.notes, planNote, cleared,
    !nowRead && 'now was not read, so it stays: send what you are doing, or null when idle',
    formatOpenEcho(open, nowMs()), mine.length && `${IDLE_WITH_WORK} (${mine.map(i => i.key).join(', ')})`,
  ].filter(Boolean).join('\n')
  return { told, ...(!listed && { refused: 'items ignored: they must be a list of what changed, [] when nothing did' }) }
}

/** Whether a call is to be read as `now` and `items`: it has them, or its session's tools have no `progress` it could have left out. */
const isItemsCall = (info: SessionInfo, { progress, ...said }: ToolArgsMap['set_progress']): boolean => progress === undefined && (saysItems(said) || usesV5ItemsApi(info.sessionId))

/** What a posted reply says of its session's work, and what the result tells the session: `lead` before the post's own line, `note` after it. Nothing here fails the reply. */
export function recordReply(info: SessionInfo, said: ToolArgsMap['set_progress'], post?: { id: string; url?: string }): { lead: string; note: string } {
  if (!isItemsCall(info, said)) return recordProgress(info, said.progress, post ? { askUrl: post.url, askId: post.id } : {})
  const { told, refused } = sayItems(info, said, post && { contextMsgId: post.id, contextMsgUrl: post.url })
  return { lead: '', note: [refused, told].filter(Boolean).map(l => `\n${l}`).join('') }
}

/** Progress with nothing posted: no reply bookkeeping (reply marks, the reply guard, lastReplyId) moves, so it answers no one. */
export function setProgress(callerSessionId: string | undefined, said: ToolArgsMap['set_progress']): string {
  const info = registry.get(callerSessionId ?? '')
  if (!info) throw new Error('set_progress: no session record to keep progress on')
  if (isItemsCall(info, said)) {
    if (!Array.isArray(said.items) || !(said.now === null || typeof said.now === 'string')) throw new Error('nothing was changed: send now (what you are doing, or null when idle) and items (a list of what changed, [] when nothing did)')
    const { told, refused } = sayItems(info, said)
    refreshDashboard()
    if (refused) throw new Error(`${refused}${told && `\n${told}`}`)
    return `set, nothing posted${told && `\n${told}`}`
  }
  const r = applyProgress(info, said.progress)
  if (r.kind === 'invalid') throw new Error(`progress not changed: ${r.why}`)
  if (r.kind === 'keep') throw new Error(`progress not changed: null keeps what you last said; send ${usesV5ItemsApi(info.sessionId) ? '{ now, items }' : '{ in_flight, next, needs_you, holder }'} to change it`)
  refreshDashboard()
  // A refused overview is an error, not a note: the call did not do what was asked, and an error is what a caller (the model, or `hydra progress`'s exit code) reads as one.
  if (r.refused) throw new Error(`${refusalLead(r)}${r.note ? `\n${r.note}` : ''}`)
  return `progress set, nothing posted${r.note ? `\n${r.note}` : ''}`
}

/** set_progress for `hydra progress`: `sent` is the object the script gave. */
export function setProgressByScript(sessionId: string, sent: unknown): string {
  const parsed = parseToolCall('set_progress', progressArgs(sent))
  if (!parsed.ok) throw new Error(`progress not changed: ${parsed.error}`)
  return setProgress(sessionId, parsed.call.args as ToolArgsMap['set_progress'])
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
