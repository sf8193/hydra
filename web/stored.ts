// State that survives a reload of this tab, or of the browser where `store` says so.

import { useEffect, useState } from 'preact/hooks'
import { COPIES } from '../shared/web-hydras.js'

/** A name in the browser's storage: a hydra's own (hydra.ts) or the device's. Never a bare string, which could mix up two hydras. */
export type Key = string & { readonly key: unique symbol }
/** The same whichever hydra is shown. */
export const deviceKey = (name: 'panel' | 'panel.width' | 'preview.width' | 'alerts.no' | 'look') => `hydra.${name}` as Key

/** Storage that is full or blocked, or holds something else, costs only the memory of it. */
export function recall<T>(key: Key, store: () => Storage): T | null {
  try { return JSON.parse(store().getItem(key)!) } catch { return null }
}
/** The name a hydra's kept chats go by (offline.ts): the copy that is dropped to make room. */
export const KEPT_CHATS = 'off.chats'
export function keep(key: Key, value: unknown, store: () => Storage): void {
  const write = () => store().setItem(key, JSON.stringify(value))
  // Full: the kept chats are only a copy, and what is written now may be a message nothing else has. One hydra's copy never costs another's.
  const own = COPIES.exec(key)?.[0] ?? ''
  const makeRoom = () => { for (const k of Object.keys(store())) if (COPIES.test(k) && k.endsWith(KEPT_CHATS) && k.startsWith(own)) store().removeItem(k) }
  try { write() } catch { try { makeRoom(); write() } catch {} }
}

/** `save` picks what of it is worth keeping. */
export function useStored<T>(key: Key, empty: T, save: (value: T) => T = v => v, store: () => Storage = () => sessionStorage) {
  const [value, set] = useState<T>(() => recall<T>(key, store) ?? empty)
  useEffect(() => keep(key, save(value), store), [value])
  return [value, set] as const
}
