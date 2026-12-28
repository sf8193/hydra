// `[threads] latest_status`: the closing words of a turn, as each engine reads them from its own log, and the one rule for showing them.
// The engines report facts; only `decideClosingStatus` says show or hide, for every platform (app/latest-status.ts).

export type ClosingTurn = {
  /** Names these words, the same on every read of the log. */
  id: string
  /** ISO, when they were said. */
  at: string
  text: string
  /** The turn posted (reply, a decision card, a report, advance). */
  posted?: true
  /** The session's own timer started the turn (Claude: CronCreate, ScheduleWakeup, /loop; agy: schedule), or a wait of its thread (shared/waits.ts). */
  timer?: true
  /** The turn was cut short: an interrupt, a cancel or a failure. */
  interrupted?: true
}

type ClosingOpts = {
  /** `[threads] latest_status`. */
  enabled: boolean
  /** Nobody but the operator is heard where the words would show. */
  operatorOnly: boolean
  /** The thread's own unconfined session, not main, a visitor or a guest. */
  ownSession: boolean
  /** ms: words said up to then have gone to the chat, or will, by the reply guard (app/reply-guard.ts). */
  sentUntil: number
}

/** Whether anything of this session's may show here; asked before a log is read for it. */
export const mayShowClosing = (o: ClosingOpts): boolean => o.enabled && o.operatorOnly && o.ownSession

/** The turn whose words to show, or null. */
export function decideClosingStatus(turn: ClosingTurn | null | undefined, opts: ClosingOpts): ClosingTurn | null {
  return turn && mayShowClosing(opts) && !turn.posted && !turn.timer && !turn.interrupted && Date.parse(turn.at) > opts.sentUntil && turn.text.trim() ? turn : null
}

/** For a reader of a log: the closing turn once `turn` has ended. A timer's check never takes the place of the words before it. */
export const closingAfter = (before: ClosingTurn | undefined, turn: ClosingTurn): ClosingTurn => (turn.timer && before ? before : turn)
