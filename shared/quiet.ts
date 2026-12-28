// What Later, Mute, Unmute and Done leave put off and muted: hydra stores it, and the page shows it before hydra answers. Pure.

import type { Quiet, QuietRequest } from './web-api.js'

export function quietAfter(quiet: Quiet, change: QuietRequest, now: number): Quiet {
  if (change.kind === 'done') {
    const { [change.thread]: _answered, ...later } = quiet.later
    return { ...quiet, later }
  }
  if (change.kind === 'later') {
    const asks = { ...quiet.later[change.thread] }
    for (const ask of change.asks) if (change.until > now) asks[ask] = change.until; else delete asks[ask]
    const { [change.thread]: _was, ...others } = quiet.later
    return { ...quiet, later: Object.keys(asks).length ? { ...others, [change.thread]: asks } : others }
  }
  const muted = { ...quiet.muted }
  if (change.kind === 'mute') muted[change.thread] = change.until
  else delete muted[change.thread]
  return { ...quiet, muted }
}
