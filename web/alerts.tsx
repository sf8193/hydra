// The one line on the phone's Home that turns alerts on, and keeping hydra told where to send them.

import { useEffect, useState } from 'preact/hooks'
import { call } from './call.js'
import { useStored } from './stored.js'

/** Only the Home Screen app on a phone: a browser tab there cannot be alerted, and the desk is not offered it. */
const onPhone = () => matchMedia('(display-mode: standalone)').matches && Math.min(screen.width, screen.height) <= 500

type Push = { getSubscription(): Promise<PushSubscription | null>; subscribe(options: { userVisibleOnly: true; applicationServerKey: Uint8Array }): Promise<PushSubscription> }
/** Without a service worker: iOS 18.4 and later only. */
const pushOf = () => (window as { pushManager?: Push }).pushManager

const WORDS = {
  ask: 'Get an alert when a session needs you',
  old: 'Alerts need iOS 18.4 or later.',
  denied: 'Alerts are off. Turn them on in Settings, Notifications, hydra.',
  failed: "Couldn't turn alerts on. Try again.",
}

/** The `line` at the top of Home, or once that was turned down a `link` at its foot; neither when there is nothing to say. */
export function useAlerts() {
  /** Undefined until known, and when there is nothing to say. */
  const [state, setState] = useState<keyof typeof WORDS>()
  const [dismissed, setDismissed] = useStored('hydra.alerts.no', false, undefined, () => localStorage)
  /** Read ahead: iOS asks permission only straight from a tap, with no request in between. */
  const [key, setKey] = useState<Uint8Array>()
  const keep = (sub: PushSubscription) => call('/api/push', sub.toJSON()).then(() => setState(undefined), () => setState('failed'))

  useEffect(() => {
    if (!onPhone()) return
    // Every open: the address and the device's own can both change.
    const check = async () => {
      if (document.hidden) return
      const push = pushOf()
      if (!push) return setState('old')
      const { key } = await call<{ key: string }>('/api/push')
      const ours = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
      setKey(ours)
      let sub = await push.getSubscription()
      // One made under another key (hydra's state was lost or changed) can never be sent to.
      const theirs = sub?.options?.applicationServerKey
      if (theirs && new Uint8Array(theirs).join() !== ours.join()) {
        await sub!.unsubscribe()
        sub = null
      }
      if (sub) await keep(sub)
      else setState(globalThis.Notification?.permission === 'denied' ? 'denied' : 'ask')
    }
    // No key means this hydra sends none, so nothing is offered.
    const run = () => void check().catch(() => {})
    run()
    document.addEventListener('visibilitychange', run)
    return () => document.removeEventListener('visibilitychange', run)
  }, [])

  const turnOn = () => pushOf()!.subscribe({ userVisibleOnly: true, applicationServerKey: key! }).then(keep,
    () => setState(globalThis.Notification?.permission === 'denied' ? 'denied' : 'failed'))

  if (!state) return {}
  if (dismissed) return { link: state === 'ask' && key ? <p class="none"><button class="sm mute" onClick={() => { setDismissed(false); void turnOn() }}>Turn on alerts</button></p> : undefined }
  return { line: <div class="alerts" role="status">
    <span>{WORDS[state]}</span>
    {(state === 'ask' || state === 'failed') && key && <button class="btn pri" onClick={() => void turnOn()}>Turn on</button>}
    <button class="btn" onClick={() => setDismissed(true)}>Not now</button>
  </div> }
}
