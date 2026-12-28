import type { CountReading } from './connection-count.js'

// What the operator is told when live events do not all arrive. Words only: the listener decides when, and hands over what it knows.

/** `late`: the longest a message waits for catch-up, in minutes. `reading`: Slack's last sure count of the app's connections, null when there is none. */
type Facts = { late: number; now: number; reading: CountReading | null }

const ago = (f: Facts, r: CountReading) => `${Math.round((f.now - r.at) / 60_000)} min ago, when this daemon last connected`
const alone = (f: Facts, r: CountReading) => `Slack counted only this daemon's connection ${ago(f, r)}, so an extra one is not the cause unless it came later.`
const counted = (f: Facts, r: CountReading) => `Slack counted ${r.count} connections to this app ${ago(f, r)}, and this daemon has one`

/** Slack counts a connection that is not this daemon's. */
export const extraConnectionAlert = (app: string, count: number, late: number): string =>
  `⚠️ **Slack counts ${count} connections to ${app}, and this daemon has one.** Slack splits events between them, so some messages arrive up to ${late} minutes late. Find the other hydra daemon or bot that uses this app's socket token, on this machine or another, and stop it.`

/** Some messages arrive live and some do not. `suffix`: ` for <app>` where there is more than one app to tell apart. */
export function missedMessagesAlert(suffix: string, found: number, f: Facts): string {
  const r = f.reading
  const why = !r ? 'Another process is probably connected to this Slack app (another Bolt server, for instance): stop it, since Slack splits events across connections.'
    : r.count <= 1 ? alone(f, r)
    : `${counted(f, r)}: stop the other one, since Slack splits events across connections.`
  return `⚠️ The Slack catch-up pass${suffix} found ${found} message(s) the live stream never delivered, though the connection stayed up since the previous complete pass began. ${why} Nothing is lost, but it arrives up to ${f.late} minutes late.`
}

/** Nothing arrives live. Slack having switched the app's events off is the likely cause, unless Slack counted an extra connection. */
export function nothingLiveAlert(app: string, passes: number, f: Facts): string {
  const r = f.reading
  const found = `${passes} catch-up passes found messages the socket never delivered while it stayed connected`
  if (r && r.count > 1) return `⚠️ Nothing is arriving live for ${app}: ${found}. ${counted(f, r)}: the other one may be taking every event, so stop it first. If nothing arrives live after that, open Event Subscriptions in the app's settings at api.slack.com/apps and turn **Enable Events** back on. Until then nothing is lost, but every message arrives through catch-up, up to ${f.late} minutes late.`
  const ifOn = r ? alone(f, r) : 'If it is already on, another process is probably connected to this app and taking its events.'
  return `⚠️ Slack has probably switched off live events for ${app}: ${found}, and nothing has arrived live since before the first. Slack does this after too many failed deliveries. Fix: in the app's settings at api.slack.com/apps, open Event Subscriptions and turn **Enable Events** back on (Socket Mode needs no Request URL). Until then nothing is lost, but every message arrives through catch-up, up to ${f.late} minutes late. ${ifOn}`
}
