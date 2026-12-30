/** What the classic Slack Home tab says of each specialist hydra.toml declares besides its live sessions: its next run and its last one. */

import { registry, threadRegistry, type SessionInfo, type ThreadMetadata } from '../sessions/registry.js'
import { actsFor } from '../sessions/specialists.js'
import { STATE_DIR } from '../infra/config.js'
import { currentHydraConfig } from '../infra/hydra-config.js'
import { clockJobs } from '../infra/schedule-source.js'
import { nextSlot } from '../shared/cron-local.js'
import type { Job } from '../shared/jobs.js'
import { readTarget, spelledTo } from '../shared/target-kind.js'
import { declaredSpecialist, type HydraConfig, type Specialist } from '../config/types.js'
import type { ClassicSpecialist } from '../shared/home-board-classic.js'

const NO_EMOJI = '🧩'

/** The declared specialist whose row a session belongs on; undefined for a protocol guest, who only sits in its thread, and for one hydra.toml no longer declares. */
export function homeSpecialistOf(s: Partial<Pick<SessionInfo, 'threadId' | 'tmuxName' | 'policy' | 'conversation' | 'sessionType'>>, h: HydraConfig = currentHydraConfig()): string | undefined {
  const id = s.sessionType === 'thread_guest' ? undefined : actsFor(s, h)
  return id !== undefined && Object.hasOwn(h.specialists, id) ? id : undefined
}

/** The declared specialist a thread is for, read from its history, which outlives the session's record. */
function threadSpecialist(t: ThreadMetadata, h: HydraConfig): string | undefined {
  const last = t.sessionHistory.at(-1)
  return homeSpecialistOf({ threadId: t.threadId, tmuxName: last?.tmuxName, policy: last?.policy, conversation: t.sessionHistory.find(e => e.conversation)?.conversation }, h)
}

/** Every thread by the declared specialist it is for; under undefined, the ordinary ones. */
export function threadsBySpecialist(h: HydraConfig = currentHydraConfig()): Map<string | undefined, ThreadMetadata[]> {
  return Map.groupBy(threadRegistry.values(), t => threadSpecialist(t, h))
}

/** The declared specialist a job delivers to. */
function jobSpecialist(j: Job, h: HydraConfig): string | undefined {
  if (!j.target || !('to' in j.target)) return undefined
  const r = readTarget(spelledTo(j.target.to), () => true)
  return r.ok && r.ref.kind === 'specialist' ? declaredSpecialist(h, r.ref.name)?.id : undefined
}

function nextRun(jobs: Job[], now: number): ClassicSpecialist['next'] {
  const running = jobs.filter(j => !j.paused)
  if (running.length === 0) return jobs.length > 0 ? 'paused' : undefined
  const slots = running.flatMap(j => nextSlot(j.schedule, new Date(now), j.timezone)?.at.getTime() ?? [])
  return slots.length > 0 ? Math.min(...slots) : undefined
}

/** When a thread was last sent a message. One recorded before `lastHeard` existed falls back to its session's last message or end, or its last start. */
function lastActive(t: ThreadMetadata): number {
  if (t.lastHeard !== undefined) return t.lastHeard
  const live = registry.get(registry.getByThread(t.threadId) ?? '')
  return Math.max(t.lastActive, live?.lastActive ?? t.sessionHistory.at(-1)?.endedAt ?? 0)
}

/** A per-conversation specialist's newest thread, by when it began (a reply in an old one is not a run); a shared one's thread last sent a message. */
function lastRun(s: Specialist, threads: ThreadMetadata[]): ClassicSpecialist['last'] {
  const perConversation = s.sessions === 'per-conversation'
  const at = (t: ThreadMetadata) => perConversation ? t.sessionHistory[0]!.startedAt : lastActive(t)
  const newest = threads.filter(t => t.sessionHistory.length > 0).sort((a, b) => at(b) - at(a))[0]
  return newest && { kind: perConversation ? 'run' : 'active', at: at(newest), url: newest.threadUrl ?? '' }
}

/** Every declared specialist in hydra.toml's order, without its live sessions. */
export function specialistFacts(threads: Map<string | undefined, ThreadMetadata[]>, now: number): Omit<ClassicSpecialist, 'sessions' | 'more'>[] {
  const h = currentHydraConfig()
  const declared = Object.values(h.specialists)
  if (declared.length === 0) return []
  const jobs = Map.groupBy(clockJobs(STATE_DIR, h), j => jobSpecialist(j, h))
  return declared.map(s => ({
    name: s.id,
    emoji: s.emoji ?? NO_EMOJI,
    next: nextRun(jobs.get(s.id) ?? [], now),
    last: lastRun(s, threads.get(s.id) ?? []),
  }))
}
