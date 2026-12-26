// State that survives a reload of this tab, or of the browser where `store` says so.

import { useEffect, useState } from 'preact/hooks'

/** `save` picks what of it is worth keeping. Storage that is full or blocked, or holds something else, costs only the memory of it. */
export function useStored<T>(key: string, empty: T, save: (value: T) => T = v => v, store: () => Storage = () => sessionStorage) {
  const [value, set] = useState<T>(() => {
    try { return JSON.parse(store().getItem(key)!) ?? empty } catch { return empty }
  })
  useEffect(() => { try { store().setItem(key, JSON.stringify(save(value))) } catch {} }, [value])
  return [value, set] as const
}
