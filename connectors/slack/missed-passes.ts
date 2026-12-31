/**
 * Passes that find messages the socket never delivered, while it held and with no live event since, before the
 * connector says Slack has switched the app's events off. One such pass is a quiet stretch of a split stream as often as not;
 * three are at least half an hour of messages that all came by catch-up and none live.
 */
export const EVENTS_OFF_AFTER_PASSES = 3

/** What passes that found missed messages say. `off`: nothing at all comes live. `lost`: events are on, and people's messages are being missed. `unsure`: too few to tell. */
export type Verdict = 'off' | 'lost' | 'unsure'

/** Counts the catch-up passes that found messages the socket never delivered while it held, against what did arrive live. Pure: the listener feeds it and acts on what it says. */
export class MissedPasses {
  /** Since the last live event of any kind. */
  silent = 0
  /** Since the last live event that was not the app's own message: its own show that events are on, not that people's messages arrive. */
  private missed = 0
  private othersAt = 0

  /** A pass found some. `windowStart`: when what it found began to be posted. `trying`: a switch-on waits for proof, so one silent pass is enough. */
  found(windowStart: number, trying: boolean): Verdict {
    if (this.othersAt >= windowStart) return 'lost'
    this.missed++
    if (++this.silent >= EVENTS_OFF_AFTER_PASSES || trying) return 'off'
    return this.missed >= EVENTS_OFF_AFTER_PASSES ? 'lost' : 'unsure'
  }

  heard(own: boolean, now: number): void {
    this.silent = 0
    if (!own) { this.missed = 0; this.othersAt = now }
  }
}
