// The one line on the phone's Home that turns alerts on, and keeping hydra told where to send them.

import { useEffect, useRef, useState } from 'preact/hooks'
import type { BoardResponse, PushRequest } from '../shared/web-api.js'
import { alertChat, alertTag, alertTagPrefix } from '../shared/web-hydras.js'
import { boardOf } from './board.js'
import { Refused, Unreachable } from './call.js'
import { HOME, HYDRAS, type Hydra } from './hydra.js'
import { ios } from './keyboard.js'
import { deviceKey, useStored } from './stored.js'

/** Only the Home Screen app on a phone: a browser tab there cannot be alerted, and the desk is not offered it. */
const PHONE_SHORT_SIDE = 500
const onPhone = () => matchMedia('(display-mode: standalone)').matches && Math.min(screen.width, screen.height) <= PHONE_SHORT_SIDE

type Push = { getSubscription(): Promise<PushSubscription | null>; subscribe(options: { userVisibleOnly: true; applicationServerKey: Uint8Array }): Promise<PushSubscription> }
/** The window's own is iOS 18.4 and later; off iOS it is the service worker's. An older iOS has that too, untried. */
const pushOf = async (): Promise<Push | undefined> => (window as { pushManager?: Push }).pushManager
  ?? ('PushManager' in window && !ios() ? (await navigator.serviceWorker.ready).pushManager as Push : undefined)

const WORDS = {
  ask: 'Get an alert when a session needs you',
  old: 'Alerts need Chrome on Android, or iOS 18.4 or later.',
  denied: 'Alerts are off. Turn them on for hydra in the phone\'s notification settings.',
  failed: "Couldn't turn alerts on. Try again.",
}

/** Takes down this hydra's banners for chats that wait no longer. Best effort: not every browser lists what it showed. */
export async function clearResolvedAlerts(as: string | undefined, chats: readonly string[], latest: () => boolean): Promise<void> {
  const waiting = new Set(chats.map(chat => alertTag(as, chat)))
  try {
    // Not `ready`, which never settles without a service worker.
    const shown = await (await navigator.serviceWorker?.getRegistration())?.getNotifications?.()
    // Overtaken while asking, by a later board or the app being put away: an alert listed now may be one to keep.
    if (!latest()) return
    const prefix = alertTagPrefix(as)
    for (const n of shown ?? []) if (n.tag.startsWith(prefix) && !waiting.has(n.tag)) n.close()
  } catch {}
}

/** One subscription is made under one key, so a hydra with another can never send to it. A browser that does not say which is taken at its word. */
const bytesOf = (key: string) => Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
const madeUnder = (sub: PushSubscription, key: Uint8Array) => { const its = sub.options?.applicationServerKey; return !its || new Uint8Array(its).join() === key.join() }

/** Clears a hydra's answered banners by each board read while `current`: on screen, and no older than the connection. By what hydra
 * said, never the board as drawn: a Later or Done it then refuses leaves no banner to bring back. */
export function useClearResolvedAlerts(hydra: Hydra, data: BoardResponse | undefined, current: boolean) {
  // Chrome forgets an alert it is still drawing when asked for the list meanwhile, so it is asked once an open and when what waits changes.
  const cleared = useRef<string>(undefined), asked = useRef(0)
  useEffect(() => {
    const again = () => { cleared.current = undefined; asked.current++ }
    document.addEventListener('visibilitychange', again)
    return () => document.removeEventListener('visibilitychange', again)
  }, [])
  // Banners can arrive and be answered while the board is behind, and what waits then reads as it did.
  useEffect(() => {
    if (!current) { cleared.current = undefined; asked.current++ }
  }, [current])
  useEffect(() => {
    if (!data || !current || document.hidden) return
    const board = boardOf(data)
    const chats = board.waiting.map(w => alertChat(board.threadOf(w.id), w.id)).sort(), said = JSON.stringify(chats)
    if (cleared.current === said) return
    cleared.current = said
    const mine = ++asked.current
    void clearResolvedAlerts(calledAs(hydra), chats, () => asked.current === mine)
    // A new board alone: a reconnect is `current` again before it has read one.
  }, [data])
}

/** What this page calls a hydra in its alerts: nothing where it shows only one. */
const calledAs = (hydra: Hydra) => HYDRAS.length > 1 ? hydra.name : undefined

/** `elsewhere`: how many sessions need the operator on the other hydras. Said only where there are others. */
const tell = (hydra: Hydra, sub: PushSubscription, elsewhere: number) =>
  hydra.call('/api/push', { ...sub.toJSON(), ...(HYDRAS.length > 1 && { as: calledAs(hydra), elsewhere }) } satisfies PushRequest)

/** Keeps a hydra other than the page's own told where to send its alerts, and gives a line where they can't arrive. `up`: it answers now. */
export function useAlertsFrom(hydra: Hydra, sub: Subscribed | undefined, homeKey: Uint8Array | undefined, elsewhere: number, up: boolean) {
  const [differs, setDiffers] = useState(false)
  useEffect(() => {
    if (hydra.home || !sub || !homeKey || !up) return
    // One that gives no key sends none.
    void hydra.call<{ key?: string }>('/api/push').then(({ key }) => {
      // The subscription is made under the first hydra's.
      const other = !!key && bytesOf(key).join() !== homeKey.join()
      setDiffers(other)
      return key && !other ? tell(hydra, sub.sub, elsewhere) : undefined
    }).catch(() => {})
  }, [sub, homeKey, elsewhere, up])
  return differs && sub && up ? <div class="alerts" role="status">
    <span>{hydra.name}'s alerts won't arrive on this phone: it signs them with another key. Stop its web hydra, run this on {HOME.name}'s computer, then start it again:</span>
    <code class="mono sm">hydra web key | ssh {'<'}{hydra.name}'s computer{'>'} hydra web key --set</code>
  </div> : undefined
}

/** New at every look, so that every open of the app says it again. */
export type Subscribed = { sub: PushSubscription }

/** The `line` at the top of Home, or once that was turned down a `link` at its foot; neither when there is nothing to say. */
export function useAlerts(elsewhere: number) {
  /** Undefined until known, and when there is nothing to say. */
  const [state, setState] = useState<keyof typeof WORDS>()
  const [dismissed, setDismissed] = useStored(deviceKey('alerts.no'), false, undefined, () => localStorage)
  /** Read ahead: iOS asks permission only straight from a tap, with no request in between. */
  const [ready, setReady] = useState<{ push: Push; key: Uint8Array }>()
  const key = ready?.key
  const [subscribed, setSubscribed] = useState<Subscribed>()
  useEffect(() => {
    if (subscribed) void tell(HOME, subscribed.sub, elsewhere).then(() => setState(undefined), err => {
      // This browser's push service is one hydra does not send to.
      if (err instanceof Refused && err.status === 400) {
        void subscribed.sub.unsubscribe()
        setSubscribed(undefined)
        return setState('old')
      }
      // Already on, and only the signal is gone: the next open says it again.
      setState(was => was === undefined && err instanceof Unreachable ? was : 'failed')
    })
  }, [subscribed, elsewhere])

  useEffect(() => {
    if (!onPhone()) return
    // Every open: the address and the device's own can both change.
    const check = async () => {
      if (document.hidden) return
      const push = await pushOf()
      if (!push) return setState('old')
      const { key } = await HOME.call<{ key: string }>('/api/push')
      const ours = bytesOf(key)
      setReady({ push, key: ours })
      let sub = await push.getSubscription()
      // One made under another key (hydra's state was lost or changed) can never be sent to.
      if (sub && !madeUnder(sub, ours)) {
        await sub.unsubscribe()
        sub = null
      }
      setSubscribed(sub ? { sub } : undefined)
      if (!sub) setState(globalThis.Notification?.permission === 'denied' ? 'denied' : 'ask')
    }
    // No key means this hydra sends none, so nothing is offered.
    const run = () => void check().catch(() => {})
    run()
    document.addEventListener('visibilitychange', run)
    return () => document.removeEventListener('visibilitychange', run)
  }, [])

  const turnOn = () => ready!.push.subscribe({ userVisibleOnly: true, applicationServerKey: ready!.key }).then(sub => setSubscribed({ sub }),
    () => setState(globalThis.Notification?.permission === 'denied' ? 'denied' : 'failed'))

  /** For the settings screen. */
  const phone = { here: onPhone(), why: state && state !== 'ask' ? WORDS[state] : undefined, turnOn: key && (() => void turnOn()), turnOff: () => void subscribed?.sub.unsubscribe().then(() => { setSubscribed(undefined); setState('ask') }) }

  if (!state) return { subscribed, key, phone }
  if (dismissed) return { subscribed, key, phone, link: state === 'ask' && key ? <p class="none"><button class="sm mute" onClick={() => { setDismissed(false); void turnOn() }}>Turn on alerts</button></p> : undefined }
  return { subscribed, key, phone, line: <div class="alerts" role="status">
    <span>{WORDS[state]}</span>
    {(state === 'ask' || state === 'failed') && key && <button class="btn pri" onClick={() => void turnOn()}>Turn on</button>}
    <button class="btn" onClick={() => setDismissed(true)}>Not now</button>
  </div> }
}
