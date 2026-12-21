// The one place wall-clock time is read. Production code calls nowMs() / nowDate(); a test sets the time with bun's `setSystemTime`.
// scripts/check-clock.ts refuses a raw `Date.now` or `new Date()` anywhere else, so a new file cannot read the clock on its own.

/** Milliseconds since the epoch. */
export const nowMs = (): number => Date.now()

/** The same instant as a Date. `new Date(ms)` with an argument is a conversion, not a read, and stays allowed. */
export const nowDate = (): Date => new Date()
