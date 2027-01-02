// The links of a thread's ended sessions, kept on the thread for its web chat. A merged PR stays: it is still the chat's link.
import { mergeArtifacts } from '../infra/artifacts.js'
import { drawsChats } from '../infra/config.js'
import type { SessionInfo, ThreadMetadata } from './registry.js'

export type KeptLinks = { artifacts?: string[]; contextLinks?: string[] }

/** A session of `thread` ended: adds its links to the thread's. The caller persists. */
export function keepThreadLinks(thread: ThreadMetadata, info: Pick<SessionInfo, 'artifacts' | 'contextLinks'>): void {
  if (drawsChats() && (info.artifacts?.length || info.contextLinks?.length)) thread.links = { artifacts: mergeArtifacts(thread.links?.artifacts, info.artifacts ?? []).next, contextLinks: mergeArtifacts(thread.links?.contextLinks, info.contextLinks ?? []).next }
}
