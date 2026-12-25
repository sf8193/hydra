// The panel beside a web chat: what hydra knows of the chat's running session, and its terminal. Read-only.

import { getWatchesBySession } from '../connectors/github/pr-watch.js'
import type { CheckStatusType } from '../connectors/github/pr-checks.js'
import { boardLinks } from '../infra/artifacts.js'
import { hosts } from '../infra/host/pool.js'
import { resolveEngine } from '../sessions/engine-instances.js'
import { occupied } from '../sessions/occupancy.js'
import { registry, threadRegistry, type SessionInfo } from '../sessions/registry.js'
import { occupancy } from '../sessions/session-reachability.js'
import type { PanelResponse, ScreenResponse } from '../shared/web-api.js'

const CHECK_STATE: Record<CheckStatusType, string | undefined> = { success: 'checks passed', failure: 'checks failed', pending: 'checks running', unknown: undefined }

/** The session the thread is bound to while anything of it runs: starting and not connected included, when its terminal says why. */
function running(thread: string): SessionInfo | undefined {
  const session = registry.get(registry.getByThread(thread) ?? '')
  return session && occupied(occupancy(session)) ? session : undefined
}

export function panelOf(thread: string): PanelResponse | undefined {
  const s = running(thread)
  if (!s) return undefined
  const memory = resolveEngine(s.engine).usage(s)?.percent
  // Every link: one left out without a word looks like it does not exist.
  const links = boardLinks({ watches: getWatchesBySession(s.sessionId), artifacts: s.artifacts ?? [], contextLinks: s.contextLinks ?? [], max: Infinity })
  return {
    startedAt: threadRegistry.get(thread)?.sessionHistory[0]?.startedAt ?? s.createdAt,
    ...(memory !== undefined && { memory }),
    links: links.flatMap(link => {
      if (!('url' in link)) return []   // a Slack channel has no address
      const repo = /github\.com\/[^/]+\/([^/]+)\/pull\/\d+/.exec(link.url)?.[1]
      const state = link.kind === 'watch' ? CHECK_STATE[link.check as CheckStatusType] : undefined
      return [{ title: link.label, url: link.url, ...(repo && { repo }), ...(state && { state }) }]
    }),
  }
}

/** The terminal as it is now; `unread` when a session runs and its pane cannot be read; undefined when nothing runs. */
export async function screenOf(thread: string): Promise<ScreenResponse | { unread: string } | undefined> {
  const s = running(thread)
  if (!s) return undefined
  try {
    // Not the engine's surface(): that one may start a terminal, and this is read once a second.
    return { text: await hosts.of(s).screen({ tmuxName: s.tmuxName, window: resolveEngine(s.engine).window }, { ansi: true }) }
  } catch (err) {
    return { unread: `the terminal could not be read: ${err instanceof Error ? err.message : err}` }
  }
}
