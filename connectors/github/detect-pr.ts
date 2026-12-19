import { WATCH_ERRORS, type DetectResult } from '../../infra/detect-pr.js'
import type { LocalHost } from '../../infra/host/local-host.js'

/** The PR a `watch` names: the given URL, else the one open on the branch checked out in `cwd`, found by the host that runs the session. */
export async function resolvePrUrl(url: string | undefined, cwd: string | undefined, host: Pick<LocalHost, 'runTask'>): Promise<DetectResult> {
  if (url) return { ok: true, url }
  if (!cwd) return { ok: false, reason: WATCH_ERRORS.NO_CWD }
  return host.runTask({ kind: 'detect_pr', cwd })
}
