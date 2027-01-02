// The program an engine's sessions run (shared/engines: `program`), and whether the place that launches it can find it. One owner of the command each
// engine launches, so the engines that start it and the check that runs before anything is created cannot disagree on its name.

import { tmuxSync } from '../infra/tmux.js'
import { engineProfile, type EngineName } from '../shared/engines/index.js'

/** The command to launch for the engine: the file its variable names, else its program's name. Read per call, so a changed variable takes effect. Absent: the engine runs no program of its own. */
export function engineCommand(engine: EngineName | undefined): string | undefined {
  const program = engineProfile(engine).program
  return program && ((program.envVar && process.env[program.envVar]) || program.bin)
}

/** The PATH a new pane gets: the tmux server's own, frozen when it first started (a pane does not take the daemon's). Undefined when no server answers. Injectable for tests. */
export const paneEnv = {
  path: (): string | undefined => {
    // `PATH=/a:/b`, or `-PATH` when the server has none set (no directory is named by it). A short timeout: this runs on the way to a refusal, never on a launch that already has its program.
    try {
      const line = tmuxSync(['show-environment', '-g', 'PATH'], { ignoreHold: true, timeout: 1500 }).trim()
      return line.startsWith('PATH=') ? line.slice('PATH='.length) || undefined : undefined
    } catch { return undefined }
  },
}

export type ResolvedEngineProgram = { readonly command: string; readonly resolved: string; readonly panePath?: string }

/**
 * Locate the engine's executable across the daemon's PATH and (for `runsIn: 'pane'`) the tmux server's PATH.
 * Returns `undefined` when the engine runs no program of its own, `{ refusal }` when missing/invalid, else the resolved path.
 */
export function resolveEngineProgram(engine: EngineName | undefined, model?: string): ResolvedEngineProgram | { readonly refusal: string } | undefined {
  const profile = engineProfile(engine)
  const command = engineCommand(engine)
  if (!profile.program || !command) return undefined
  const { bin, envVar, install, runsIn } = profile.program
  const set = envVar && process.env[envVar]
  // A name with a slash that is not absolute means another file from the session's directory than from here; a bare name is looked up on PATH, as the shell will.
  if (set && set.includes('/') && !set.startsWith('/')) return { refusal: `${envVar}=${set} must be an absolute path to \`${bin}\`, or a name on the PATH. Fix it, or pick another model.` }
  // An explicit PATH: Bun.which would otherwise read the one the daemon started with, not the one it has now. The daemon's first; tmux is asked only on a miss.
  const daemonResolved = Bun.which(command, { PATH: process.env.PATH ?? '' })
  if (daemonResolved) return { command, resolved: daemonResolved }
  if (runsIn === 'pane') {
    const pane = paneEnv.path()
    const paneResolved = pane ? Bun.which(command, { PATH: pane }) : null
    if (paneResolved) return { command, resolved: paneResolved, panePath: pane }
  }
  if (set) return { refusal: `${envVar}=${set} is not an executable file. Fix it, or pick another model.` }
  const path = runsIn === 'pane' ? "the daemon's or tmux's PATH" : "the daemon's PATH"
  const where = envVar ? `on ${path} or at ${envVar}` : `on ${path}`
  return { refusal: `${model ?? profile.label} needs \`${bin}\`, which was not found ${where}. ${install ? `Install it (${install})` : 'Install it'}, or pick another model.` }
}

/** Why a session of this engine cannot start here, or undefined when its program is found. One plain line: which program was looked for and where, and what to do. */
export function engineProgramRefusal(engine: EngineName | undefined, model?: string): string | undefined {
  const program = resolveEngineProgram(engine, model)
  return program && 'refusal' in program ? program.refusal : undefined
}
