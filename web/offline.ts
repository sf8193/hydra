// What the phone keeps for when there is no signal: the last board and chats it read, and the messages not yet sent.

import type { BoardResponse } from '../shared/web-api.js'
import type { Hydra } from './hydra.js'
import type { Chats, Outgoing } from './store.js'
import { keep, KEPT_CHATS, recall, type Key } from './stored.js'

/** The newest chats and, of each, the newest entries kept: a browser's storage is a few megabytes. */
const CHATS = 8, ENTRIES = 60
const store = () => localStorage

/** The page's own policy names its script's hash, so it changes with every version: data kept by another version is not drawn. */
const build = () => document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? ''

type Saved<T> = { build: string; at?: number; data: T }
const load = <T,>(key: Key): Saved<T> | undefined => {
  const saved = recall<Saved<T>>(key, store)
  return saved?.build === build() ? saved : undefined
}
const save = (key: Key, data: unknown, at?: number) => keep(key, { build: build(), at, data }, store)

export const savedBoard = (hydra: Hydra) => load<BoardResponse>(hydra.key('off.board'))
export const saveBoard = (hydra: Hydra, data: BoardResponse, at: number) => save(hydra.key('off.board'), data, at)

export const savedChats = (hydra: Hydra): Chats => load<Chats>(hydra.key(KEPT_CHATS))?.data ?? {}
export const saveChats = (hydra: Hydra, chats: Chats) => save(hydra.key(KEPT_CHATS), Object.fromEntries(Object.entries(chats).filter(([, c]) => c.loaded).slice(-CHATS)
  .map(([thread, c]) => [thread, { ...c, entries: c.entries.slice(-ENTRIES), more: undefined, pending: null, working: undefined, wait: undefined, activity: c.activity.map(({ running, ...a }) => a) }])))

/** Drops the copies of a hydra that will not have this device, or whose board can't be drawn. What was written to it stays. */
export const forget = (hydra: Hydra) => { keep(hydra.key('off.board'), null, store); keep(hydra.key(KEPT_CHATS), null, store) }

/** Something of this chat has not arrived yet, so a new message queues behind it. A menu command waits for nothing. */
export const mustWait = (outbox: Outgoing[], thread: string): boolean =>
  outbox.some(o => o.thread === thread && !o.command && !o.act && (o.state === 'waiting' || o.state === 'sending'))

/** This tab's unsent messages after another tab wrote its own, from `was` to `is`. The same list when nothing changed, so two tabs settle. */
export function merged(mine: Outgoing[], was: Outgoing[], is: Outgoing[]): Outgoing[] {
  const find = (list: Outgoing[], o: Outgoing) => list.find(x => x.key === o.key)
  const next = [...mine.flatMap(o => {
    const before = find(was, o), now = find(is, o)
    if (!before) return [o]
    if (!now) return []
    return [JSON.stringify(before) === JSON.stringify(now) ? o : now]
  }), ...is.filter(o => !find(was, o) && !find(mine, o))]
  return next.length === mine.length && next.every((o, i) => o === mine[i]) ? mine : next
}

export function keepThePage(): void {
  // Refused outside https and localhost, where the page works as before.
  void navigator.serviceWorker?.register('/sw.js').catch(() => {})
}
