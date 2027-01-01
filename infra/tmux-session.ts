// Creating a tmux session, the one way hydra does it (a test pins this file as the only one). A tmux server freezes its
// environment at first launch and hands it to every session for that server's life, so the scrubbed names are swept
// from the server first, and the session gets the scrubbed env (shared/spawn-env.ts).

import * as childProcess from 'child_process'
import { scrubbedSpawnEnv, scrubbedSpawnVars } from '../shared/spawn-env.js'
import { metered } from '../shared/loop-watch.js'

// Both the env sweep and new-session are killed at this unless the caller names its own bound: the daemon creates
// sessions on its one event loop, and a hung tmux server would otherwise hold it for good. Longer than a read:
// new-session forks a shell, and a busy restart can queue several sweeps at once.
export const NEW_SESSION_TIMEOUT_MS = 5_000

// tmux exits 1 for a cold start and for a real error alike; only the text differs.
const NO_SERVER = /no server running|error connecting to/

const sweepArgvFor = (vars: readonly string[]): string[] =>
  vars.flatMap((v, i) => (i === 0 ? [] : [';']).concat('set-environment', '-gr', v))

type ExecFn = typeof childProcess.execFileSync

type TmuxOpts = Omit<childProcess.ExecFileSyncOptions, 'env'> & { env?: NodeJS.ProcessEnv }

/** Thrown when the secret env sweep fails before `new-session` runs, so no session was created. */
export class TmuxEnvSweepError extends Error {
  override name = 'TmuxEnvSweepError'
}

export function tmuxNewSession(
  args: string[],
  opts: TmuxOpts = {},
  exec: ExecFn = childProcess.execFileSync,
  os = process.platform,
): void {
  const run = { stdio: 'pipe' as const, timeout: NEW_SESSION_TIMEOUT_MS, killSignal: 'SIGKILL' as const, ...opts, env: scrubbedSpawnEnv(opts.env) }
  try {
    // Metered here, where every new session passes, as tmuxSync meters the daemon's other tmux calls.
    metered('tmux set-environment', () => exec('tmux', sweepArgvFor(scrubbedSpawnVars()), {
      ...run,
      timeout: run.timeout || NEW_SESSION_TIMEOUT_MS,
    }))
  } catch (err) {
    const e = err as { stderr?: unknown; message?: string; status?: number | null; code?: string; signal?: string | null }
    const stderr = String(e.stderr ?? '').trim()
    if (!(e.status === 1 && NO_SERVER.test(stderr))) {
      const cause = [stderr, e.code, e.signal, e.status == null ? '' : `exit ${e.status}`, e.message]
        .filter(Boolean).join(' ')
      const msg = `hydra: tmux env sweep failed (${cause}) — refusing to create session; a pane may inherit ${scrubbedSpawnVars().join(', ')}`
      process.stderr.write(`${msg}\n`)
      throw new TmuxEnvSweepError(msg, { cause: err })
    }
  }
  // A running server's PATH may predate setup, or resolve bun through a directory-specific shim.
  const path = os === 'linux' && run.env.PATH ? ['-e', `PATH=${run.env.PATH}`] : []
  metered('tmux new-session', () => exec('tmux', ['new-session', ...path, ...args], run))
}
