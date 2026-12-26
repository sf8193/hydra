// Where a session's checklist is kept: on its thread, so a handoff or a resume goes on with it.

import { drawsChats } from '../infra/config.js'
import { threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { readPlan } from '../shared/plan.js'

/** What a stored progress does to its thread's list, `raw` being its `plan`. A string says why a list was not kept. */
export function keepPlan(info: Pick<SessionInfo, 'threadId' | 'sessionType'>, raw: unknown, at: number): string | undefined {
  // A guest's thread is its host's.
  const thread = drawsChats() && info.sessionType !== 'thread_guest' ? threadRegistry.get(info.threadId) : undefined
  if (!thread) return undefined
  if (raw === undefined) {
    if (!thread.plan || thread.plan.stale) return undefined
    thread.plan.stale = true
  } else {
    const read = readPlan(raw)
    if ('why' in read) return `plan not kept: ${read.why}`
    if (read.steps.length) thread.plan = { steps: read.steps, at }
    else delete thread.plan
  }
  threadRegistry.persist()
  return undefined
}
