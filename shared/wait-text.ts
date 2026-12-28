// How a board says when a waiting item is checked again. Pure.

type WaitFormatters = { day: Intl.DateTimeFormat; time: Intl.DateTimeFormat; weekday: Intl.DateTimeFormat; weekdayDate: Intl.DateTimeFormat }
const waitFormatters = new Map<string, WaitFormatters>()
function formattersFor(timeZone?: string): WaitFormatters {
  const key = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  let f = waitFormatters.get(key)
  if (!f) {
    const tz = { timeZone: key }
    f = {
      day: new Intl.DateTimeFormat('en-US', { ...tz, year: 'numeric', month: '2-digit', day: '2-digit' }),
      time: new Intl.DateTimeFormat('en-US', { ...tz, hour: 'numeric', minute: '2-digit', hour12: true }),
      weekday: new Intl.DateTimeFormat('en-US', { ...tz, weekday: 'short' }),
      weekdayDate: new Intl.DateTimeFormat('en-US', { ...tz, weekday: 'short', month: 'short', day: 'numeric' }),
    }
    waitFormatters.set(key, f)
  }
  return f
}

/** At or past this horizon (7 days), a bare weekday is ambiguous so the calendar date is included. */
const FAR_WAIT_MS = 7 * 24 * 60 * 60 * 1000

/** A clock time in the daemon's timezone: "5:23 PM" on the same calendar day as `now`, "Fri 9:45 AM" within 7 days, else "Fri Jan 15 9:45 AM". Pure. */
export function waitClock(at: number, now: number, timeZone?: string): string {
  const f = formattersFor(timeZone)
  const d = new Date(at)
  const time = f.time.format(d).replace(/[\u202f\u00a0]/g, ' ')
  if (f.day.format(d) === f.day.format(new Date(now))) return time
  if (Math.abs(at - now) >= FAR_WAIT_MS) return `${f.weekdayDate.format(d).replace(/,\s*/g, ' ')} ${time}`
  return `${f.weekday.format(d)} ${time}`
}

/** The wait status line while `waitUntil` has not passed: "⏰ checks again 5:23 PM", with " · woken 4:46 PM" beside it when known. Undefined once passed or absent. */
export function waitStatusText(waitUntil: number | undefined, wokenAt: number | undefined, now: number | undefined, timeZone?: string): string | undefined {
  if (waitUntil === undefined || now === undefined || waitUntil <= now) return undefined
  return `⏰ checks again ${waitClock(waitUntil, now, timeZone)}${wokenAt !== undefined ? ` · woken ${waitClock(wokenAt, now, timeZone)}` : ''}`
}
