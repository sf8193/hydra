// What an address of the page means, within one hydra.

import { useEffect, useState } from 'preact/hooks'
import { TABS } from './frame.js'

export type Route = { turn: true } | { thread: string } | { tab: string }
/** `/s/<thread>` is a chat; `/turn` the question screen; `/<tab>` a tab, or the settings. */
export function routeOf(path: string): Route {
  const [, first = '', second] = path.split('/')
  let thread = second
  // A mangled address is shown as it is rather than not at all.
  try { thread = second && decodeURIComponent(second) } catch {}
  return first === 'turn' ? { turn: true } : first === 's' && thread ? { thread } : { tab: first === 'settings' ? first : TABS.find(t => t[0] === first)?.[0] ?? 'home' }
}

export function useHash() {
  const [hash, setHash] = useState(location.hash)
  useEffect(() => {
    const on = () => setHash(location.hash)
    addEventListener('hashchange', on)
    return () => removeEventListener('hashchange', on)
  }, [])
  /** The second draws an address at once, ahead of the browser's own event. */
  return [hash, setHash] as const
}
