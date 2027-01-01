// What Later, Mute, Unmute and Done leave put off and muted: hydra stores it, and the page shows it before hydra answers. Pure.

import { ATTENTION_NEED, mergePrUrl, plain, type BoardNeed } from './home-board.js'
import type { Quiet, QuietRequest, ShownItem } from './web-api.js'

/** The furthest ahead a time may be; past it a question would be as good as gone. */
export const LATER_MAX_MS = 7 * 24 * 3600_000

/** Whether a quiet timestamp is inside the allowed future snooze/mute window. */
export const isQuietTime = (ms: number, now: number): boolean => Number.isFinite(ms) && ms > now && ms <= now + LATER_MAX_MS

/** Whether Done clears this line: a plain reminder, an overview item in its session's own words or hydra's bare call, never a card, a merge, a builder's step or another state. */
export const doneClears = (n: BoardNeed): boolean => (!n.state || n.label === ATTENTION_NEED.label) && !n.decision && !n.cards?.length && !n.follows && !n.folded?.length && !mergePrUrl(n)

/** Whether Done clears this overview item: one the page showed, in the words it showed. */
export const clearsItem = (n: BoardNeed, shown: readonly ShownItem[]): boolean =>
  doneClears(n) && shown.some(i => n.session?.sessionId === i.session && n.key === i.key && plain(n.text) === plain(i.ask))

function laterWithout(quiet: Quiet, thread: string, cleared: readonly string[]): Quiet['later'] {
  const asks = Object.fromEntries(Object.entries(quiet.later[thread] ?? {}).filter(([ask]) => !cleared.includes(ask)))
  const { [thread]: _was, ...others } = quiet.later
  return Object.keys(asks).length ? { ...others, [thread]: asks } : others
}

export function quietAfter(quiet: Quiet, change: QuietRequest, now: number): Quiet {
  if (change.kind === 'clear-item') return { ...quiet, later: laterWithout(quiet, change.thread, [change.ask]) }
  if (change.kind === 'clear') {
    const later = laterWithout(quiet, change.thread, change.asks)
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
