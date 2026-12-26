import { nowMs } from '../shared/clock.js'

/** How long ago, as short as a row's age column. */
export function ago(iso: string): string {
  const minutes = Math.max(0, Math.round((nowMs() - Date.parse(iso)) / 60_000))
  return minutes < 60 ? `${minutes}m` : minutes < 48 * 60 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / (24 * 60))}d`
}

/** `ago` of a time in ms, in words. */
export const since = (at: number): string => `${ago(new Date(at).toISOString())} ago`
