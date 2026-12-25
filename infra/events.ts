// The daemon's event stream: routing and binding decisions, appended one JSON line each to `<state dir>/events/YYYY-MM-DD.jsonl`.
// Only the daemon writes (`STATE_WRITABLE`); `hydra events` reads. A write never throws into the caller: a failure is logged once and swallowed.

import { eventLine, type EventBody } from '../shared/events.js'
import { nowMs } from '../shared/clock.js'
import { createDayLog } from './day-log.js'

const log = createDayLog({ subdir: 'events', label: 'event stream', notRecorded: 'events are not being recorded' })

/** Deletes the day files older than `[events] keep_days`; a file that is not a day file is left alone. Run at boot and when the UTC day turns. */
export const pruneEvents = (now = nowMs()): void => log.prune(now)

/** Appends one event. Never throws. */
export const recordEvent = (e: EventBody, now = nowMs()): void => log.append([eventLine(e, now)], now)

export const _resetEventsForTesting = (): void => log.resetForTesting()
