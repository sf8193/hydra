// Where a session's checklist is kept: on its thread, so a handoff or a resume goes on with it.

import { drawsChats } from '../infra/config.js'
import { threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { hasOwnPlan, readPlan } from '../shared/plan.js'

/** What a stored progress does to its thread's list, `raw` being its `plan`. A string says why a list was not kept. */
export function keepPlan(info: Pick<SessionInfo, 'threadId' | 'sessionType'>, raw: unknown, at: number): string | undefined {
  const thread = drawsChats() && hasOwnPlan(info) ? threadRegistry.get(info.threadId) : undefined
  // Left out, as "omit it to keep the last" asks: its age says how long ago it was sent.
  if (!thread || raw === undefined || raw === null) return undefined
  const read = readPlan(raw)
  if ('why' in read) return `plan not kept: ${read.why}`
  if (read.steps.length) thread.plan = { steps: read.steps, at }
  else delete thread.plan
  threadRegistry.persist()
  return undefined
}
