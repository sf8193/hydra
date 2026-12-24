/** A protocol run still going, as `hydra health` lists it and `hydra restart` names it. The daemon builds it; the CLI only prints it. */
export type RunInProgress = {
  /** The protocol's display name, lower case (`adversarial review`). */
  what: string
  thread: string
  /** The thread's link; absent when the platform gave none, or from an older daemon. */
  url?: string
  owner: string
  /** `round 2 of 3`, or the prelude's `the check before round 1`. */
  where: string
  /** Who has the turn: a session's name, or `the operator` while the run awaits them. */
  turn: string
  minutes: number
}

export function describeRunInProgress(r: RunInProgress): string {
  const owner = r.url ? `[${r.owner}](${r.url})` : `${r.owner} (thread ${r.thread})`
  return `${r.what}: ${owner}'s, ${r.where}, ${r.turn} has the turn, ${r.minutes}m in`
}

/** What `hydra restart` says when runs are in progress and `--force` was not given. */
export function restartRefusal(platform: string, runs: RunInProgress[]): string {
  return [
    `refusing to restart: ${runs.length === 1 ? 'a run is' : `${runs.length} runs are`} in progress, and a restart cuts the turn its holder is in the middle of.`,
    ...runs.map(r => `  ${describeRunInProgress(r)}`),
    `The daemon takes each run up again when it boots. To restart anyway: hydra restart ${platform} --force`,
  ].join('\n')
}

/** A guest session the state dir holds: a review's critic is one. */
export type GuestHeld = { name: string; thread: string }

/**
 * What `hydra restart` says when the daemon it would replace does not report its runs (a build from before runs were kept) and
 * holds guest sessions: that daemon's successor ends every guest, so a restart would end a run's critic with no word to its owner.
 */
export function guestsRefusal(platform: string, guests: GuestHeld[]): string {
  return [
    `refusing to restart: the running daemon does not report its runs, and it holds ${guests.length === 1 ? 'a guest session' : `${guests.length} guest sessions`} (a review's critic is one) that this restart would end.`,
    ...guests.map(g => `  ${g.name} in thread ${g.thread}`),
    `To restart anyway: hydra restart ${platform} --force`,
  ].join('\n')
}
