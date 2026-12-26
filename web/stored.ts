// State that survives a reload of this tab, or of the browser where `store` says so.

import { useEffect, useState } from 'preact/hooks'

/** Storage that is full or blocked, or holds something else, costs only the memory of it. */
export function recall<T>(key: string, store: () => Storage): T | null {
  try { return JSON.parse(store().getItem(key)!) } catch { return null }
}
export function keep(key: string, value: unknown, store: () => Storage): void {
  const write = () => store().setItem(key, JSON.stringify(value))
  // Full: the kept chats are only a copy, and what is written now may be a message nothing else has.
  try { write() } catch { try { store().removeItem('hydra.off.chats'); write() } catch {} }
}

/** `save` picks what of it is worth keeping. */
export function useStored<T>(key: string, empty: T, save: (value: T) => T = v => v, store: () => Storage = () => sessionStorage) {
  const [value, set] = useState<T>(() => recall<T>(key, store) ?? empty)
  useEffect(() => keep(key, save(value), store), [value])
  return [value, set] as const
}
