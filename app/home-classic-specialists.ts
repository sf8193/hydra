/** What the classic Slack Home tab says of each specialist hydra.toml declares besides its live sessions: its next run and its last one. */

import { registry, threadRegistry, type SessionInfo, type ThreadMetadata } from '../sessions/registry.js'
import { actsFor } from '../sessions/specialists.js'
import { STATE_DIR } from '../infra/config.js'
import { currentHydraConfig } from '../infra/hydra-config.js'
import { readDaemonState } from '../infra/job-files.js'
import { schedulesAreSource } from '../infra/schedule-source.js'
import { nextSlot } from '../shared/cron-local.js'
import type { HydraConfig, Schedule, Specialist } from '../config/types.js'
import type { ClassicSpecialist } from '../shared/home-board-classic.js'

const NO_EMOJI = '🧩'

/** The declared specialist whose row a session belongs on; undefined for a protocol guest, who only sits in its thread, and for one hydra.toml no longer declares. */
export function homeSpecialistOf(s: Partial<Pick<SessionInfo, 'threadId' | 'tmuxName' | 'policy' | 'conversation' | 'sessionType'>>, h: HydraConfig = currentHydraConfig()): string | undefined {
  const id = s.sessionType === 'thread_guest' ? undefined : actsFor(s, h)
  return id !== undefined && Object.hasOwn(h.specialists, id) ? id : undefined
}

/** The declared specialist a thread is for, read from its history, which outlives the session's record. */
export function threadSpecialist(t: ThreadMetadata): string | undefined {
  const last = t.sessionHistory.at(-1)
  return homeSpecialistOf({ threadId: t.threadId, tmuxName: last?.tmuxName, policy: last?.policy, conversation: t.sessionHistory.find(h => h.conversation)?.conversation })
}

function nextRun(schedules: Schedule[], now: number): ClassicSpecialist['next'] {
  const running = schedules.filter(s => !s.paused)
  if (running.length === 0) return schedules.length > 0 ? 'paused' : undefined
  const slots = running.flatMap(s => nextSlot(s.cron, new Date(now), s.timezone)?.at.getTime() ?? [])
  return slots.length > 0 ? Math.min(...slots) : undefined
}

/** When a thread last moved: its live session's last message, else its last session's end (the thread's own `lastActive` is only its last start). */
function lastActive(t: ThreadMetadata): number {
  const live = registry.get(registry.getByThread(t.threadId) ?? '')
  return Math.max(t.lastActive, live?.lastActive ?? t.sessionHistory.at(-1)?.endedAt ?? 0)
}

/** A per-conversation specialist's newest thread, by when it began (a reply in an old one is not a run); a shared one's only thread, by its last activity. */
function lastRun(s: Specialist, threads: ThreadMetadata[]): ClassicSpecialist['last'] {
  const perConversation = s.sessions === 'per-conversation'
  const at = (t: ThreadMetadata) => perConversation ? t.sessionHistory[0]!.startedAt : lastActive(t)
  const newest = threads.filter(t => t.sessionHistory.length > 0).sort((a, b) => at(b) - at(a))[0]
  return newest && { kind: perConversation ? 'run' : 'active', at: at(newest), url: newest.threadUrl ?? '' }
}

/** Every declared specialist in hydra.toml's order, without its live sessions. */
export function specialistFacts(now: number): Omit<ClassicSpecialist, 'sessions' | 'more'>[] {
  const h = currentHydraConfig()
  const declared = Object.values(h.specialists)
  if (declared.length === 0) return []
  const threads = Map.groupBy(threadRegistry.values(), threadSpecialist)
  const schedules = schedulesAreSource(STATE_DIR, readDaemonState(STATE_DIR).state) ? Object.values(h.schedules) : []
  return declared.map(s => ({
    name: s.id,
    emoji: s.emoji ?? NO_EMOJI,
    next: nextRun(schedules.filter(c => c.target === s.id), now),
    last: lastRun(s, threads.get(s.id) ?? []),
  }))
}
