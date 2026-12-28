// The hydras this page shows. Each owns its requests and what the page keeps of it: two can both have a chat, or a main, with one id, so
// a chat's id alone reads, sends and stores nothing.

import { createContext } from 'preact'
import { useContext } from 'preact/hooks'
import { HOME_NAME } from '../shared/constants.js'
import { keptAs, hashOf, chatScreen } from '../shared/web-hydras.js'
import { request, requestIfChanged, type Url } from './call.js'
import type { Key } from './stored.js'

export type Hydra = {
  name: string
  /** The one the page came from. */
  home: boolean
  url: (path: string) => Url
  call: <T>(path: string, body?: object, signal?: AbortSignal) => Promise<T>
  callIfChanged: <T>(path: string, signal?: AbortSignal) => Promise<T | undefined>
  /** Where something of this hydra is kept, or held in memory. */
  key: (name: string) => Key
  /** The address of a screen of it. */
  hash: (path: string) => string
  go: (path: string) => void
}

/** Where hydra answers for a chat, and the screen that shows it. */
export const chatPath = (thread: string, rest = '') => `/api/chats/${encodeURIComponent(thread)}${rest}`
/** A file a message carries. */
export const filePath = (thread: string, message: string, index: number) => chatPath(thread, `/files/${encodeURIComponent(message)}/${index}`)
export { chatScreen }

/** `origin`: undefined for the page's own. */
export function hydraAt(name: string, origin?: string): Hydra {
  const url = (path: string) => `${origin ?? ''}${path}` as Url
  const hash = (path: string) => hashOf(origin && name, path)
  return {
    name, home: !origin, url, hash,
    call: (path, body, signal) => request(url(path), body, signal),
    callIfChanged: (path, signal) => requestIfChanged(url(path), signal),
    // By address, so a new name loses nothing.
    key: k => keptAs(origin, k) as Key,
    go: path => { location.hash = hash(path) },
  }
}

/** The others, as the page was told (build.ts, withHydras). */
const others = Object.entries(JSON.parse(globalThis.document?.querySelector<HTMLMetaElement>('meta[name=hydra-others]')?.content ?? '{}') as Record<string, string>)
export const HYDRAS: readonly Hydra[] = [hydraAt(HOME_NAME), ...others.map(([name, origin]) => hydraAt(name, origin))]
export const HOME = HYDRAS[0]!

/** Which hydra an address is of, and the rest of it. One that is not known here is the page's own Home. */
export function placeOf(hash: string, hydras: readonly Hydra[]): { hydra: Hydra; path: string } {
  const at = /^#\/at\/([^/]*)(.*)$/.exec(hash)
  if (!at) return { hydra: hydras[0]!, path: hash.slice(1) }
  const hydra = hydras.find(h => !h.home && encodeURIComponent(h.name) === at[1])
  return hydra ? { hydra, path: at[2]! } : { hydra: hydras[0]!, path: '' }
}

const Current = createContext<Hydra | undefined>(undefined)
export const HydraProvider = Current.Provider
/** The hydra whose screen this is. */
export const useHydra = (): Hydra => useContext(Current)!
