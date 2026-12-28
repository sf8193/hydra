// Alerts on the operator's phone when a session starts needing them. What needs them is Home's own list (web/tree.ts).

import { createECDH, createHash, randomBytes } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { atomicWriteFileSync } from '../infra/atomic-write.js'
import { actFace } from '../shared/acts.js'
import { nowMs } from '../shared/clock.js'
import { firstChars } from '../shared/text.js'
import { HEARD_MS, HYDRA_NAME_RE } from '../shared/constants.js'
import type { BoardResponse } from '../shared/web-api.js'
import { alertChat, alertTag, chatScreen, hashOf } from '../shared/web-hydras.js'
import { authorization, encrypt, newVapidKeys, type Phone, type VapidKeys } from '../shared/web-push.js'
import { boardOf } from '../web/board.js'
import type { Waiting } from '../web/tree.js'

/** A question that settles by itself within this stays quiet. */
const STANDS_MS = 10_000
/** Gone this long, the same words are a new question. Longer than a restart takes to see a stuck dialog again (two probes, a minute apart). */
const FORGET_MS = 10 * 60_000
const RETRY_MS = 60_000
const SEND_TIMEOUT_MS = 10_000
const TOKEN_REUSE_MS = 3600_000
/** How long the push service holds an alert for a phone it cannot reach. */
const TTL_S = 24 * 3600
/** Proposed for declarative messages, not settled: only a real iPhone says. */
const CONTENT_TYPE = 'application/notification+json'
/** Chrome's push service, on Android. */
const GOOGLE = 'fcm.googleapis.com'
/** Google calls a new subscription expired for its first seconds (up to 15 seen). */
const SETTLES_MS = 60_000
/** Where a tap on the alert goes: that screen of the page the phone turned alerts on from. */
const navigateTo = (machine: string, { page, as }: Listed, screen: string) => page && as ? `${page}/${hashOf(as, screen)}` : `https://${machine}/${hashOf(undefined, screen)}`
/** What marks a message iOS shows by itself (declarative Web Push). On Android web/sw.js shows it. */
const DECLARATIVE = 8030
/** The most characters a push service takes in a Topic. */
const TOPIC_MAX = 32
/** In characters; with these the message stays well under Apple's 4 KB. */
const TITLE_MAX = 80, BODY_MAX = 300
/** More sessions waiting than this is no count. */
const ELSEWHERE_MAX = 999

/** One question seen waiting. `gone`: since when it has not been. */
/** `skipped`: when it was kept from a phone that showed the app. `failed`: a send of it did not arrive. */
type Seen = { since: number; gone?: number; told?: true; retryAt?: number; skipped?: number; failed?: true }
export type Told = Record<string, Seen>
/** `urgency`: the push header. `screen`: what a tap opens. `chat`: what tags it, so a chat has one banner. */
export type Alert = { id: string; title: string; body: string; keys: string[]; urgency: 'high' | 'low'; screen: string; chat: string }
/** A waiting session's chat, where the board names it, and whether that has a card or a merge to choose. */
export type Chat = { thread?: string; call: boolean }

/** Pure: what to say now, what is known afterwards, and when to look again if nothing else calls for it. A muted one waits. */
export function decide(list: readonly Waiting[], was: Told, now: number, muted: (w: Waiting) => boolean = () => false, chat: (w: Waiting) => Chat = () => ({ call: false })): { send: Alert[]; told: Told; wakeAt?: number } {
  const told: Told = {}, send: Alert[] = [], wake: number[] = []
  for (const w of list) {
    const due: { key: string; ask: string; line: Waiting['lines'][number] | undefined }[] = []
    for (const [i, ask] of w.asks.entries()) {
      // Two items worded alike are two questions, told apart by which of them this is.
      const nth = w.asks.slice(0, i).filter(a => a === ask).length, key = `${w.id}\n${ask}\n${nth}`, old = was[key]
      const { gone, ...seen }: Seen = old && !(old.gone !== undefined && now - old.gone >= FORGET_MS) ? old : { since: now }
      told[key] = seen
      if (seen.told) continue
      if (muted(w)) continue
      const at = seen.retryAt ?? seen.since + STANDS_MS
      // Its line is found by its words: a put-off question leaves `asks` but not `lines`.
      if (now >= at) due.push({ key, ask, line: w.lines.filter(n => n.text === ask)[nth] })
      else wake.push(at)
    }
    if (!due.length) continue
    const { thread, call } = chat(w), keys = due.map(d => d.key), about = alertChat(thread, w.id)
    // A card filed under an item here may be another chat's, which `call` does not see.
    if (w.mark === 'stuck' || call || due.some(d => d.line?.cards?.length)) send.push({ id: w.id, title: w.name, body: due.map(d => d.ask).join(' · '), keys, urgency: 'high', screen: '/turn', chat: about })
    else {
      const body = due.map(({ ask, line }) => { const act = actFace(line?.act, ''); return act ? `${act.label}: ${ask}` : ask }).join(' · ')
      send.push({ id: w.id, title: `${w.name} · Reminder`, body, keys, urgency: 'low', screen: thread ? chatScreen(thread) : '/turn', chat: about })
    }
  }
  // One that was never told and has gone is nothing to remember.
  for (const [key, s] of Object.entries(was)) {
    if (told[key] || !s.told) continue
    const gone = s.gone ?? now
    if (now - gone < FORGET_MS) told[key] = { ...s, gone }
  }
  return { send, told, ...(wake.length && { wakeAt: Math.min(...wake) }) }
}

/** `device`: the Tailscale address it subscribed from. `since`: when that subscription first came. */
type Listed = Phone & { device: string; since?: number } & About & { /** Another hydra's page it subscribed from. */ page?: string }
/** What a page that shows several hydras says: what it calls this one, and how many sessions needed the operator on the others when it last looked. */
type About = { as?: string; elsewhere?: number }
type State = { vapid: VapidKeys; phones: Listed[]; told: Told }

/** The subscription a page posted, or why it is refused. Outside input: hydra posts to this address, so only Apple's push service and Google's pass. */
export function phoneFrom(body: unknown): Phone | string {
  const b = body as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null | undefined
  const endpoint = b?.endpoint, p256dh = b?.keys?.p256dh, auth = b?.keys?.auth
  if (typeof endpoint !== 'string' || typeof p256dh !== 'string' || typeof auth !== 'string') return 'send the subscription as the browser gives it'
  const url = URL.parse(endpoint)
  if (!url || url.protocol !== 'https:' || !(url.hostname.endsWith('.push.apple.com') || url.hostname === GOOGLE) || url.port || url.username || url.password) return 'only Apple\'s push service and Google\'s are taken'
  try {
    const key = createECDH('prime256v1')
    key.generateKeys()
    key.computeSecret(Buffer.from(p256dh, 'base64url'))   // throws on anything but a point on the curve
  } catch { return 'the subscription\'s key is not one' }
  if (Buffer.from(auth, 'base64url').length !== 16) return 'the subscription\'s secret is not one'
  return { endpoint: url.href, p256dh, auth }
}

/** Outside input too: the name goes in an alert's title and address, the number on the app's icon. */
function aboutFrom(body: unknown): About {
  const { as, elsewhere } = body as { as?: unknown; elsewhere?: unknown }
  return { ...(typeof as === 'string' && HYDRA_NAME_RE.test(as) && { as }), ...(Number.isInteger(elsewhere) && (elsewhere as number) >= 0 && (elsewhere as number) <= ELSEWHERE_MAX && { elsewhere: elsewhere as number }) }
}

const readState = (file: string): State | undefined => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined
/** Where a web hydra keeps its key, phones and what was told. */
export const alertsFile = (stateDir: string) => join(stateDir, 'web-push.json')
/** The key pair alerts are signed with; undefined before the web app first ran. */
export const readKeys = (file: string): VapidKeys | undefined => readState(file)?.vapid
/** Signs with `vapid` from the next start on. Returns how many phones that forgets: what they agreed to was the old key. */
export function takeKeys(file: string, vapid: VapidKeys): number {
  const was = readState(file)?.phones.length ?? 0
  atomicWriteFileSync(file, JSON.stringify({ vapid, phones: [], told: {} } satisfies State), 0o600)
  return was
}

export type AlertDeps = {
  /** Keys, phones and what was told, readable by the operator only. */
  file: string
  board: () => Promise<BoardResponse>
  devices: () => readonly string[]
  machine: () => Promise<string | undefined>
  /** The other hydras' pages it answers. */
  pages: () => readonly string[]
  /** The app is on screen there: its own page shows the question, so an alert would only say it twice. */
  onScreen: (device: string) => boolean
  /** When the device last made an `/api/` request with this hydra on its screen, ms. */
  lastHeard: (device: string) => number
  /** What this hydra is called: the title of a test alert. */
  label: () => string
  fetch?: typeof fetch
  now?: () => number
}

export function startAlerts({ file, board, devices, machine, pages, onScreen, lastHeard, label, fetch: post = fetch, now = nowMs }: AlertDeps) {
  const state: State = readState(file) ?? { vapid: newVapidKeys(), phones: [], told: {} }
  const save = () => atomicWriteFileSync(file, JSON.stringify(state), 0o600)
  save()
  /** A phone taken off the list gets nothing from then on, nor one whose tap would open a page taken off it. */
  const listed = () => state.phones.filter(p => devices().includes(p.device) && (!p.page || pages().includes(p.page)))
  const tokens = new Map<string, { at: number; header: string }>()
  const token = (audience: string) => {
    let t = tokens.get(audience)
    if (!t || now() - t.at >= TOKEN_REUSE_MS) tokens.set(audience, t = { at: now(), header: authorization(state.vapid, audience, Math.floor(now() / 1000)) })
    return t.header
  }
  const log = (line: string) => process.stderr.write(`daemon: web alerts: ${line}\n`)

  /** `again`: a failure that may pass, so worth one more try. */
  async function push(phone: Listed, message: string, topic: string, urgency: Alert['urgency']): Promise<'sent' | 'again' | 'dropped'> {
    try {
      const sender = createECDH('prime256v1')
      sender.generateKeys()
      const res = await post(phone.endpoint, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        headers: { TTL: String(TTL_S), Urgency: urgency, Topic: topic, 'Content-Type': CONTENT_TYPE, 'Content-Encoding': 'aes128gcm', Authorization: token(new URL(phone.endpoint).origin) },
        body: new Uint8Array(encrypt(message, phone, sender, randomBytes(16))),
      })
      if (res.ok) return 'sent'
      const gone = res.status === 404 || res.status === 410, settling = gone && now() - (phone.since ?? -Infinity) < SETTLES_MS
      if (gone && !settling) {
        log(`forgot the phone at ${phone.device}: the push service answered ${res.status}`)
        state.phones = state.phones.filter(p => p.endpoint !== phone.endpoint)
        return 'dropped'
      }
      log(`the push service answered ${res.status}: ${firstChars(await res.text(), 200)}`)
      return settling || res.status === 429 || res.status >= 500 ? 'again' : 'dropped'
    } catch (err) {
      log(`a send failed: ${err instanceof Error ? err.message : err}`)
      return 'again'
    }
  }

  /** `quiet`: only note what waits now, for a phone that just joined hears of what comes after. */
  async function read(quiet: boolean): Promise<number | undefined> {
    const { waiting: list, wake, threadOf, mutedIn, callIn } = boardOf(await board())
    const decided = decide(list, state.told, now(), w => mutedIn(threadOf(w.id)!) !== undefined, w => {
      const thread = threadOf(w.id)
      return { thread, call: !!thread && callIn(thread) }
    })
    const { send, told } = decided
    const wakeAt = wake === undefined ? decided.wakeAt : Math.min(wake, decided.wakeAt ?? wake)
    state.told = told
    if (quiet) for (const s of Object.values(told)) s.told = true
    save()
    if (quiet || !send.length) return wakeAt
    const name = await machine()
    const wakes = [wakeAt]
    await Promise.all(send.map(async alert => {
      const phones = listed()
      // Kept from a phone showing the app, and heard from it since: it was there, and saw it.
      if (alert.keys.every(k => { const at = state.told[k]!.skipped; return at !== undefined && phones.some(p => lastHeard(p.device) > at) })) {
        for (const key of alert.keys) state.told[key]!.told = true
        return
      }
      const results = name ? await Promise.all(phones.filter(p => !onScreen(p.device)).map(p => {
        const message = JSON.stringify({ web_push: DECLARATIVE, notification: { title: firstChars(p.as ? `${p.as}: ${alert.title}` : alert.title, TITLE_MAX), body: firstChars(alert.body, BODY_MAX), tag: alertTag(p.as, alert.chat), navigate: navigateTo(name, p, alert.screen), app_badge: String(list.length + (p.elsewhere ?? 0)) } })
        // The push service replaces an undelivered message of the same topic, so only the same questions of the same hydra share one: each has a main.
        return push(p, message, createHash('sha256').update([...p.as ? [p.as] : [], ...alert.keys].join('\n')).digest('base64url').slice(0, TOPIC_MAX), alert.urgency)
      })) : ['again' as const]
      // Once any phone has it, a second try would alert that one twice.
      const retry = !results.includes('sent') && results.includes('again')
      // Every phone shows the app, or says it does: one off the network looks the same until it has been quiet for a while.
      const unseen = !results.length && phones.length > 0
      for (const key of alert.keys) {
        const s = state.told[key]!
        if (unseen) wakes.push(s.retryAt = (s.skipped = now()) + HEARD_MS)
        else if (retry && !s.failed) { s.failed = true; wakes.push(s.retryAt = now() + RETRY_MS) }
        else {
          s.told = true
          if (retry) log('gave up on an alert after two tries')
        }
      }
    }))
    save()
    const due = wakes.filter(w => w !== undefined)
    return due.length ? Math.min(...due) : undefined
  }

  // One read at a time, so nothing is sent twice; asks that arrive meanwhile make one more.
  let running: Promise<void> | undefined, again = false, quietNext = false, stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  function look(): Promise<void> {
    if (stopped || !listed().length) return Promise.resolve()
    if (running) { again = true; return running }
    return running = (async () => {
      let wakeAt: number | undefined
      do {
        again = false
        const quiet = quietNext
        try {
          wakeAt = await read(quiet)
          if (quiet) quietNext = false
        } catch (err) {
          log(`could not look: ${err instanceof Error ? err.stack : err}`)
          wakeAt = now() + RETRY_MS
        }
      } while (again && !stopped)
      clearTimeout(timer)
      if (wakeAt !== undefined && !stopped) timer = setTimeout(() => void look(), Math.max(0, wakeAt - now()))
      running = undefined
    })()
  }
  void look()

  return {
    publicKey: state.vapid.publicKey,
    look,
    /** Keeps the phone, or says why not. `page`: the listed page of another hydra that asked, as the door read it; never the body's word. */
    subscribe(body: unknown, device: string, page?: string): string | undefined {
      const phone = phoneFrom(body)
      if (typeof phone === 'string') return phone
      if (!listed().length) quietNext = true
      const was = state.phones.find(p => p.endpoint === phone.endpoint)
      const since = was ? was.since : now()
      state.phones = [...state.phones.filter(p => p.endpoint !== phone.endpoint && p.device !== device), { ...phone, since, ...aboutFrom(body), device, ...(page && { page }) }]
      save()
      void look()
      return undefined
    },
    /** An alert to the asking phone alone, on screen or not; a string says why none went. */
    async test(device: string): Promise<string | undefined> {
      const phone = listed().find(p => p.device === device), name = await machine()
      if (!phone || !name) return phone ? 'tailscale has not said what this machine is called' : 'alerts are not on for this phone'
      const sent = await push(phone, JSON.stringify({ web_push: DECLARATIVE, notification: { title: label(), body: 'A test alert. Alerts reach this phone.', navigate: navigateTo(name, phone, '/turn') } }), 'test', 'high')
      save()
      if (sent === 'again') return "the phone's push service is not ready: try again in a minute"
      return sent === 'sent' ? undefined : "the phone's push service did not take it: turn alerts off and on again"
    },
    stop() { stopped = true; clearTimeout(timer) },
  }
}
