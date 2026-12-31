import { AUTO_ENABLE_EVENTS, slackAppUrl } from './config-token.js'
import type { CountReading } from './connection-count.js'
import type { SwitchOn } from './auto-enable-events.js'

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
function nothingLiveAlert(app: string, passes: number, f: Facts): string {
  const r = f.reading
  const found = `${passes} catch-up passes found messages the socket never delivered while it stayed connected`
  if (r && r.count > 1) return `⚠️ Nothing is arriving live for ${app}: ${found}. ${counted(f, r)}: the other one may be taking every event, so stop it first. If nothing arrives live after that, open Event Subscriptions in the app's settings at api.slack.com/apps and turn **Enable Events** back on. Until then nothing is lost, but every message arrives through catch-up, up to ${f.late} minutes late.`
  const ifOn = r ? alone(f, r) : 'If it is already on, another process is probably connected to this app and taking its events.'
  return `⚠️ Slack has probably switched off live events for ${app}: ${found}, and nothing has arrived live since before the first. Slack does this after too many failed deliveries. Fix: in the app's settings at api.slack.com/apps, open Event Subscriptions and turn **Enable Events** back on (Socket Mode needs no Request URL). Until then nothing is lost, but every message arrives through catch-up, up to ${f.late} minutes late. ${ifOn}`
}

/** Live events are off and the operator is needed: today's alert where hydra did not try, else what to do by hand and why hydra could not. */
export function eventsOffAlert(app: string, appId: string | undefined, passes: number, f: Facts, did: Exclude<SwitchOn, { did: 'waiting' }>): string {
  if (did.did === 'extra-connection' || (did.did === 'not-set-up' && f.reading && f.reading.count > 1)) return nothingLiveAlert(app, passes, f)
  if (did.did === 'not-set-up') return `${nothingLiveAlert(app, passes, f)}\nTo have hydra turn them back on by itself, run \`hydra slack ${AUTO_ENABLE_EVENTS}\` once.`
  const why = did.did === 'token-refused' ? 'the token hydra uses for this no longer works' : did.why
  const page = (name: string, path: string) => `[${name}](${appId ? `${slackAppUrl(appId)}/${path}` : 'https://api.slack.com/apps'})`
  const events = page('Event Subscriptions', 'event-subscriptions')
  const missing = did.did === 'failed' ? did.turnOn : undefined
  const fix = missing === 'events' ? `open ${events}, add the events the app needs under **Subscribe to bot events** (\`hydra slack manifest\` lists them), switch **Enable Events** on and save.`
    : missing === 'socket-mode' ? `open ${page('Socket Mode', 'socket-mode')} and switch **Enable Socket Mode** on. Then open ${events}, switch **Enable Events** on and save.`
    : `open ${events}, switch **Enable Events** on and save. If it is already on, another program is probably connected to this app and taking its events.`
  return [
    `⚠️ **Live events are off for ${app}, and hydra couldn't turn them back on.**`,
    `- **Why:** ${why}.`,
    `- **Turn them on:** ${fix}`,
    ...(did.did === 'token-refused' ? [`- **So hydra can next time:** run \`hydra slack ${AUTO_ENABLE_EVENTS}\`. It says how to make a new token.`] : []),
    `\nNothing is lost: until then, messages arrive up to ${f.late} minutes late.`,
  ].join('\n')
}

/** A live event proved hydra's switch-on. */
export const eventsBackOnAlert = (app: string): string =>
  `✅ **Live events are back on for ${app}.** Slack had probably switched them off. Hydra switched them back on, and a live event has just arrived.`
