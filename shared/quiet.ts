// What Later, Mute, Unmute and Done leave put off and muted: hydra stores it, and the page shows it before hydra answers. Pure.

import { ATTENTION_NEED, type BoardNeed } from './home-board.js'
import type { Quiet, QuietRequest } from './web-api.js'

/** Whether Done clears this line: a plain reminder or hydra's bare call, never an item, a card or another state. */
export const doneClears = (n: BoardNeed): boolean => !n.key && (!n.state || n.label === ATTENTION_NEED.label) && !n.decision && !n.cards?.length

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
