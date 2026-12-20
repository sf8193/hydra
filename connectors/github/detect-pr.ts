import { WATCH_ERRORS, type DetectResult } from '../../infra/detect-pr.js'
import { hosts } from '../../infra/host/pool.js'
import type { SessionInfo } from '../../sessions/registry.js'

/** The PR a `watch` names: the given URL, else the one open on the branch checked out in `cwd`, found by the host that runs the session. */
export async function resolvePrUrl(url: string | undefined, session: SessionInfo | undefined): Promise<DetectResult> {
  if (url) return { ok: true, url }
  const cwd = session?.sessionMetadata?.cwd
  if (!session || !cwd) return { ok: false, reason: WATCH_ERRORS.NO_CWD }
  return hosts.of(session).runTask({ kind: 'detect_pr', cwd })
}
