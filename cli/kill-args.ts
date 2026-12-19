// `hydra kill <name> [--destroy | +d | +destroy] [--drop-decisions]`: its argv, read in one place so a test can drive it.

const DESTROY = ['--destroy', '+d', '+destroy']
const DROP = '--drop-decisions'

export type KillArgs = { name: string; destroy: boolean; dropDecisions: boolean } | { error: string }

/** The session to kill and what to do with its thread. `--drop-decisions` skips the wait on the operator's questions that only a destroy has (a
 *  plain `hydra kill` is never held), so without `--destroy` it would do nothing: refused, not accepted silently. */
export function parseKillArgs(rest: string[]): KillArgs {
  const destroy = rest.some(a => DESTROY.includes(a))
  const dropDecisions = rest.includes(DROP)
  const name = rest.find(a => !DESTROY.includes(a) && a !== DROP)
  if (!name) return { error: 'session name required' }
  if (dropDecisions && !destroy) return { error: `${DROP} goes with --destroy: only a destroy waits on the thread's decisions` }
  return { name, destroy, dropDecisions }
}
