// Pure path & active state-dir helpers for mirrored remote transcripts.
// Separated from infra/remote-transcripts.ts so infra/usage.ts and far-side workers never pull in the mirror writer or STATE_WRITABLE.

import { existsSync, lstatSync } from 'fs'
import { dirname, join } from 'path'
import { HOST_NAME_RE, LOCAL_HOST, type HostName } from '../shared/host-protocol.js'
import { isSafeClaudeSessionId } from '../shared/host-wire.js'
import { isUnder } from './path-containment.js'
import { STATE_DIR } from './state-dir.js'

let activeStateDir = STATE_DIR
/** Sets the mirror state dir once when `startHosts` configures an explicit `stateDir` (not reset on `stopHosts` so offline reads keep working). */
export const setRemoteTranscriptStateDir = (dir: string): void => { activeStateDir = dir }
export const remoteTranscriptStateDir = (): string => activeStateDir

/** Rejects symlinked intermediate directories under `root` and verifies `target` resolves inside the deepest subdir. */
export function isContainedNoParentSymlinks(target: string, root: string, subdirs: readonly string[]): boolean {
  for (const rel of subdirs) {
    try {
      if (lstatSync(join(root, rel)).isSymbolicLink()) return false
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false
    }
  }
  const leafRoot = subdirs.length > 0 ? join(root, subdirs[subdirs.length - 1]!) : root
  // Resolve the parent dir when `target` does not exist yet so macOS `/var` -> `/private/var` matches `leafRoot`.
  return isUnder(existsSync(target) ? target : dirname(target), leafRoot, { realpath: true })
}

function assertValidTranscriptKey(host: HostName, claudeSessionId: string): void {
  if (!HOST_NAME_RE.test(host) || host === LOCAL_HOST) {
    throw new Error(`invalid remote transcript host "${host}"`)
  }
  if (!isSafeClaudeSessionId(claudeSessionId)) {
    throw new Error(`invalid transcript session id "${claudeSessionId}"`)
  }
}

/** Local mirror path for a remote host's Claude transcript. */
export function remoteTranscriptPath(host: HostName, claudeSessionId: string, stateDir = activeStateDir): string {
  assertValidTranscriptKey(host, claudeSessionId)
  return join(stateDir, 'remote-transcripts', host, `${claudeSessionId}.jsonl`)
}

/** Safe mirror lookup: returns the path only when valid, present, non-symlinked (including parent dirs), and under `stateDir`. */
export function remoteTranscriptPathFor(host: HostName, claudeSessionId: string | undefined, stateDir = activeStateDir): string | undefined {
  if (!claudeSessionId || !HOST_NAME_RE.test(host) || host === LOCAL_HOST || !isSafeClaudeSessionId(claudeSessionId)) return undefined
  const path = join(stateDir, 'remote-transcripts', host, `${claudeSessionId}.jsonl`)
  try {
    const st = lstatSync(path)
    if (st.isSymbolicLink() || !st.isFile()) return undefined
  } catch {
    return undefined
  }
  if (!isContainedNoParentSymlinks(path, stateDir, ['remote-transcripts', join('remote-transcripts', host)])) return undefined
  return path
}
