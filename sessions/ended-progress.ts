/**
 * What the last session of a thread had said of its work when it ended, kept on the thread (threads.json) so the next session there is
 * compared with it: a handoff or a fresh start goes on with the same items, and they are not new because the session is.
 */
import { drawsChats } from '../infra/config.js'
import { nowMs } from '../shared/clock.js'
import { standingProgress } from '../infra/home-status.js'
import { mergeArtifacts } from '../infra/artifacts.js'
import type { FeedState } from '../shared/feed.js'
import type { SessionInfo, SessionProgress, ThreadMetadata } from './registry.js'

/** `items` is there until a session of the thread speaks of its items: one that has not said which it carries has not dropped any. */
export type EndedProgress = Pick<SessionProgress, 'holder' | 'next' | 'phase'> & { items?: SessionProgress['overview']; endedAt: number }

/** How long it stands: after a week, a session in the thread is a new piece of work. */
export const ENDED_PROGRESS_MS = 7 * 24 * 60 * 60_000

/** The links of a thread's ended sessions, for its web chat. A merged PR stays: it is still the chat's link. */
export type KeptLinks = { artifacts?: string[]; contextLinks?: string[] }

const expired = (e: EndedProgress): boolean => nowMs() - e.endedAt >= ENDED_PROGRESS_MS

/** The session of `thread` ended: keeps what it last said (standing, so an answered "you" turn is not carried over), and the items an earlier one left if it never spoke of its own. One that said nothing leaves what is there. Adds the session's links to the thread's. Drops the expired of `all`. The caller persists. */
export function keepEndedProgress(
  all: Iterable<ThreadMetadata>,
  thread: ThreadMetadata,
  info: Pick<SessionInfo, 'progress' | 'lastOperatorMessageAt' | 'lastUserMessageAt' | 'artifacts' | 'contextLinks'>,
  endedAt: number,
): void {
  if (drawsChats() && (info.artifacts?.length || info.contextLinks?.length)) thread.links = { artifacts: mergeArtifacts(thread.links?.artifacts, info.artifacts ?? []).next, contextLinks: mergeArtifacts(thread.links?.contextLinks, info.contextLinks ?? []).next }
  for (const t of all) if (t.endedProgress && expired(t.endedProgress)) delete t.endedProgress
  const p = standingProgress(info)
  if (!p) return
  const items = p.overview ?? thread.endedProgress?.items
  thread.endedProgress = { endedAt, next: p.next, ...(p.holder ? { holder: p.holder } : {}), ...(p.phase ? { phase: p.phase } : {}), ...(items ? { items } : {}) }
}

/**
 * What a session's new progress is compared with: its own last one, else the turn the thread's last session ended on. `items`: those that session
 * left, on the one report where this session first speaks of its items (`speaksOfItems`), which uses them up.
 * Not persisted here: until the next write of the thread file, the copy on disk is one the session's own progress stands before.
 */
export function progressBefore(thread: ThreadMetadata | undefined, own: SessionProgress | undefined, speaksOfItems: boolean): { was?: FeedState; items?: FeedState['overview'] } {
  const ended = thread?.endedProgress && !expired(thread.endedProgress) ? thread.endedProgress : undefined
  if (thread && speaksOfItems) delete thread.endedProgress
  const was = own ?? (ended && { next: ended.next, ...(ended.holder ? { holder: ended.holder } : {}), ...(ended.phase ? { phase: ended.phase } : {}) })
  return { ...(was ? { was } : {}), ...(speaksOfItems && !own?.overview && ended?.items ? { items: ended.items } : {}) }
}
