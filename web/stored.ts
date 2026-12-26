// State that survives a reload of this tab, or of the browser where `store` says so.

import { useEffect, useState } from 'preact/hooks'

/** A name in the browser's storage: a hydra's own (hydra.ts) or the device's. Never a bare string, which could mix up two hydras. */
export type Key = string & { readonly key: unique symbol }
/** The same whichever hydra is shown. */
export const deviceKey = (name: 'panel' | 'panel.width' | 'alerts.no') => `hydra.${name}` as Key

/** Storage that is full or blocked, or holds something else, costs only the memory of it. */
export function recall<T>(key: Key, store: () => Storage): T | null {
  try { return JSON.parse(store().getItem(key)!) } catch { return null }
}
export function keep(key: Key, value: unknown, store: () => Storage): void {
  try { store().setItem(key, JSON.stringify(value)) } catch {}
}

/** `save` picks what of it is worth keeping. */
export function useStored<T>(key: Key, empty: T, save: (value: T) => T = v => v, store: () => Storage = () => sessionStorage) {
  const [value, set] = useState<T>(() => recall<T>(key, store) ?? empty)
  useEffect(() => keep(key, save(value), store), [value])
  return [value, set] as const
}
