// What Later, Mute, Unmute and Done leave put off and muted: hydra stores it, and the page shows it before hydra answers. Pure.

import { ATTENTION_NEED, type BoardNeed } from './home-board.js'
import type { Quiet, QuietRequest } from './web-api.js'

/** The furthest ahead a time may be; past it a question would be as good as gone. */
export const LATER_MAX_MS = 7 * 24 * 3600_000

/** Whether a snooze or mute timestamp is finite, in the future, and within LATER_MAX_MS. */
export const isQuietTime = (ms: number, now: number): boolean => Number.isFinite(ms) && ms > now && ms <= now + LATER_MAX_MS

/** Whether Done clears this line: a plain reminder or hydra's bare call, never an item, a card or another state. */
export const doneClears = (n: BoardNeed): boolean => !n.key && (!n.state || n.label === ATTENTION_NEED.label) && !n.decision && !n.cards?.length

export function quietAfter(quiet: Quiet, change: QuietRequest, now: number): Quiet {
  if (change.kind === 'clear') {
    const asks = Object.fromEntries(Object.entries(quiet.later[change.thread] ?? {}).filter(([ask]) => !change.asks.includes(ask)))
    const { [change.thread]: _was, ...others } = quiet.later
    const later = Object.keys(asks).length ? { ...others, [change.thread]: asks } : others
    const { [change.session]: _forgotten, ...rest } = quiet.done?.[change.thread] ?? {}
    const sessions = change.last ? rest : { ...rest, [change.session]: { ...quiet.done?.[change.thread]?.[change.session], ...Object.fromEntries(change.asks.map(ask => [ask, now])) } }
    const { [change.thread]: _cleared, ...others2 } = quiet.done ?? {}
    return { ...quiet, later, done: Object.keys(sessions).length ? { ...others2, [change.thread]: sessions } : others2 }
  }
  if (change.kind === 'done') {
    const { [change.thread]: _answered, ...later } = quiet.later
    const { [change.thread]: _cleared, ...done } = quiet.done ?? {}
    return { ...quiet, later, ...(quiet.done && { done }) }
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
