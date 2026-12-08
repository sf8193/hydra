// The program an engine's sessions run (shared/engines: `program`), and whether the daemon can find it. One owner of the command each
// engine launches, so the engines that start it and the check that runs before anything is created cannot disagree on its name.

import { engineProfile, type EngineName } from '../shared/engines/index.js'

/** The command to launch for the engine: the file its variable names, else its program's name. Read per call, so a changed variable takes effect. Absent: the engine runs no program of its own. */
export function engineCommand(engine: EngineName | undefined): string | undefined {
  const program = engineProfile(engine).program
  return program && ((program.envVar && process.env[program.envVar]) || program.bin)
}

/**
 * Why a session of this engine cannot start here, or undefined when its program is found. One plain line: which program was looked for and where, and what to do.
 * `model` is what the person asked for, so the line answers in their words.
 */
export function engineProgramRefusal(engine: EngineName | undefined, model?: string): string | undefined {
  const profile = engineProfile(engine)
  const command = engineCommand(engine)
  if (!profile.program || !command) return undefined
  const { bin, envVar, install } = profile.program
  const set = envVar && process.env[envVar]
  // The launch line runs it from the session's directory, so only an absolute path means the same file there as here.
  if (set && !set.startsWith('/')) return `${envVar}=${set} must be an absolute path to \`${bin}\`. Fix it, or pick another model.`
  // An explicit PATH: Bun.which would otherwise read the one the daemon started with, not the one it has now.
  if (Bun.which(command, { PATH: process.env.PATH ?? '' })) return undefined
  if (set) return `${envVar}=${set} is not an executable file. Fix it, or pick another model.`
  const where = envVar ? `on the daemon's PATH or at ${envVar}` : `on the daemon's PATH`
  return `${model ?? profile.label} needs \`${bin}\`, which was not found ${where}. ${install ? `Install it (${install})` : 'Install it'}, or pick another model.`
}
