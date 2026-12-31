// Turning a Slack app's live events back on after Slack switched them off. Slack has no call for the switch, but sending an app its own settings
// back (`apps.manifest.update` with what `apps.manifest.export` just gave) turns events on. An `ok` proves nothing: only a live event does.
// This file decides and acts; the listener says when events look off and when one arrives, and live-alerts.ts has the words.
import { existsSync, mkdirSync, readFileSync } from 'fs'
import { dirname, join } from 'path'
import { nowMs } from '../../shared/clock.js'
import { redactSlackSecrets } from '../../shared/slack-secrets.js'
import { callSlack, configTokenPath, RATE_LIMITED, SlackConfigToken, type Fetch, type TokenHealth } from './config-token.js'

export type { TokenHealth }

const DAY_MS = 24 * 60 * 60_000
/** Tries in 24 hours, per app: past it the cause is still there, and it is the operator's. */
export const MAX_TRIES_A_DAY = 2
/** A message posted sooner after a try may have come before Slack applied it. How long Slack takes is not documented. */
export const SETTLE_MS = 2 * 60_000
/** A message catch-up finds sooner than this after it was posted may still be on its way to the socket, so it is no evidence against a try. */
export const IN_FLIGHT_MS = 60_000

/**
 * What is remembered of one app, across restarts. `tries`: when each switch-on was sent, but for one Slack turned away unread. `lastTry`: `sent`, it waits for a live event to prove it;
 * `failed`, with why, so the operator is needed; null, nothing has been tried since events last came live.
 */
type AppRecord = { tries: number[]; lastTry: 'sent' | { failed: string } | null }

/** What came of a shutoff. `waiting`: nothing to say yet. `not-set-up`: no token, so hydra does not try. The rest are for the operator to do by hand. */
export type SwitchOn =
  | { did: 'waiting' }
  | { did: 'not-set-up' }
  | { did: 'extra-connection' }
  | { did: 'token-refused' }
  /** `turnOn`: the setting to turn on first, without which switching events on does nothing. */
  | { did: 'failed'; why: string; turnOn?: 'events' | 'socket-mode' }

export type Shutoff = {
  /** Slack's id for the app, from the `hello` of its connection. */
  appId: string | undefined
  /** Slack's last sure count of the app's connections; null when there is none. */
  connections: number | null
  /** When the newest message that only catch-up found was posted, leaving out those that may still be on their way (IN_FLIGHT_MS). */
  missedAt: number
  /** No more passes to wait for a call Slack did not answer. */
  lastChance: boolean
  /** Whether nothing has arrived live since this was asked. */
  stillOff: () => boolean
}

type Manifest = { settings?: { event_subscriptions?: { bot_events?: string[]; user_events?: string[] }; socket_mode_enabled?: boolean } }

/** Why these settings are not to be sent back: sending them would not turn events on. */
function manifestRefusal(m: Manifest | undefined): Extract<SwitchOn, { did: 'failed' }> | null {
  if (!m) return { did: 'failed', why: 'Slack returned no settings for the app' }
  const events = m.settings?.event_subscriptions
  if (!events?.bot_events?.length && !events?.user_events?.length) return { did: 'failed', why: 'the app\'s settings list no events to subscribe to', turnOn: 'events' }
  return m.settings?.socket_mode_enabled === true ? null : { did: 'failed', why: 'Socket Mode is off in the app\'s settings', turnOn: 'socket-mode' }
}

export type AutoEnableDeps = {
  token: SlackConfigToken
  fetch: Fetch
  now: () => number
  log: (line: string) => void
  /** The records' file, and where each app's exported settings are kept. */
  file: () => string
  manifestFile: (appId: string) => string
  /** Writes whole, at mode 0600, making the folder. */
  write: (file: string, text: string) => void
}

export class AutoEnable {
  private records: Record<string, AppRecord> | null = null
  /** The latest ask. They run one after another: Slack may end one app's access token as another renews. */
  private last: Promise<unknown> = Promise.resolve()
  constructor(private readonly d: AutoEnableDeps) {}

  private all(): Record<string, AppRecord> { return this.records ??= existsSync(this.d.file()) ? JSON.parse(readFileSync(this.d.file(), 'utf8')) as Record<string, AppRecord> : {} }
  private of(appId: string): AppRecord { return this.all()[appId] ?? { tries: [], lastTry: null } }
  private save(appId: string, r: AppRecord): void {
    const next = { ...this.all(), [appId]: r }
    this.d.write(this.d.file(), JSON.stringify(next, null, 2) + '\n')
    this.records = next
  }

  tokenHealth(): TokenHealth | null { return this.d.token.health() }

  /** Whether a try waits for a live event to prove it. With the token deleted hydra no longer sees to it. */
  waiting(appId: string | undefined): boolean { return this.ifReadable(() => appId !== undefined && this.of(appId).lastTry === 'sent' && this.d.token.health() !== null) }

  /** Asked as messages arrive, which a record that cannot be read or written must not stop. `shutoff` says what is wrong with it. */
  private ifReadable(ask: () => boolean): boolean { try { return ask() } catch { return false } }

  /** The app delivered an event: a shutoff, if there was one, is over. Answers whether hydra's try ended it. */
  heardLive(appId: string | undefined): boolean {
    return this.ifReadable(() => {
      if (appId === undefined) return false
      const r = this.of(appId)
      if (r.lastTry === null) return false
      this.save(appId, { ...r, lastTry: null })
      return r.lastTry === 'sent'
    })
  }

  /** Live events look off for an app: turns them on where it may, and answers what the operator should be told. */
  shutoff(s: Shutoff): Promise<SwitchOn> {
    const mine = this.last.then(() => this.answer(s))
    this.last = mine
    return mine
  }

  /** Never rejects. */
  private async answer(s: Shutoff): Promise<SwitchOn> {
    try {
      const r = await this.decide(s)
      this.d.log(`daemon: slack connector: live events off for ${s.appId ?? 'an app with no id'}: ${r.did}${r.did === 'failed' ? ` (${r.why})` : ''}\n`)
      return r
    } catch (err) {
      // A record that cannot be read or written: the limits could not be kept, so nothing is sent.
      const why = redactSlackSecrets(err instanceof Error ? err.message : String(err))
      this.d.log(`daemon: slack connector: turning live events back on failed: ${why}\n`)
      return { did: 'failed', why: `hydra could not read or save its own record (${why})` }
    }
  }

  private async decide(s: Shutoff): Promise<SwitchOn> {
    const health = this.d.token.health()
    if (!health) return { did: 'not-set-up' }
    if (!s.appId) return { did: 'failed', why: 'Slack did not say which app this is' }
    const r = this.of(s.appId)
    if (r.lastTry === 'sent') return s.missedAt < r.tries.at(-1)! + SETTLE_MS ? { did: 'waiting' } : this.tryFailed(s.appId, 'hydra tried to switch them on, and nothing has arrived live since')
    if (r.lastTry !== null) return { did: 'failed', why: r.lastTry.failed }
    if (s.connections !== null && s.connections > 1) return { did: 'extra-connection' }
    const tries = r.tries.filter(t => this.d.now() - t < DAY_MS)
    if (tries.length >= MAX_TRIES_A_DAY) return { did: 'failed', why: `hydra has already tried ${MAX_TRIES_A_DAY} times in 24 hours, so it stopped` }
    return await this.turnOn(s, s.appId, tries)
  }

  private tryFailed(appId: string, why: string): SwitchOn {
    this.save(appId, { ...this.of(appId), lastTry: { failed: why } })
    return { did: 'failed', why }
  }

  private async turnOn(s: Shutoff, appId: string, tries: number[]): Promise<SwitchOn> {
    const notYet = (why: string): SwitchOn => s.lastChance ? { did: 'failed', why } : { did: 'waiting' }
    const token = await this.d.token.renew()
    if (!token.ok) return token.why === 'later' ? notYet(token.error) : { did: token.why === 'none' ? 'not-set-up' : 'token-refused' }
    const got = await callSlack<{ manifest?: Manifest }>(this.d.fetch, 'apps.manifest.export', { app_id: appId }, token.accessToken)
    if (!got.ok) return got.sure ? { did: 'failed', why: got.error } : notYet(got.error)
    const refusal = manifestRefusal(got.body.manifest)
    if (refusal) return refusal
    const manifest = JSON.stringify(got.body.manifest)
    this.d.write(this.d.manifestFile(appId), manifest + '\n')
    if (!s.stillOff()) return { did: 'waiting' }
    // Counted before it is sent: a crash in between uses up a try, and never makes one more.
    this.save(appId, { tries: [...tries, this.d.now()], lastTry: 'sent' })
    const sent = await callSlack(this.d.fetch, 'apps.manifest.update', { app_id: appId, manifest }, token.accessToken)
    if (!sent.ok && sent.code === RATE_LIMITED) {
      this.save(appId, { tries, lastTry: null })   // Slack did not carry it out: not a try
      return notYet(sent.error)
    }
    // With no clear answer it may have been carried out: a live event, or its absence, tells.
    if (sent.ok || !sent.sure || !this.waiting(appId)) return { did: 'waiting' }
    return this.tryFailed(appId, sent.error)
  }
}

/** The daemon's own: its files in `stateDir`, written by `write`, and Slack itself. */
export function autoEnableIn(stateDir: string, write: (file: string, text: string, mode: number) => void, log: (line: string) => void, fetch: Fetch = globalThis.fetch): AutoEnable {
  return new AutoEnable({
    token: new SlackConfigToken({ file: () => configTokenPath(stateDir), write, fetch, now: nowMs, log }),
    fetch, log, now: nowMs,
    file: () => join(stateDir, 'slack-auto-enable-events.json'),
    manifestFile: appId => join(stateDir, 'slack-manifests', `${appId}.json`),
    write: (file, text) => { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); write(file, text, 0o600) },
  })
}
