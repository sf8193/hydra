// What the phone keeps for when there is no signal: the last board and chats it read, and whether a message written then may still be sent.

import type { BoardResponse } from '../shared/web-api.js'
import type { Hydra } from './hydra.js'
import type { Chats, Outgoing } from './store.js'
import { keep, recall } from './stored.js'
import { waiting } from './tree.js'

/** The newest chats and, of each, the newest entries kept: a browser's storage is a few megabytes. */
const CHATS = 8, ENTRIES = 60
const store = () => localStorage

export type SavedBoard = { at: number; data: BoardResponse }
export const savedBoard = (hydra: Hydra) => recall<SavedBoard>(hydra.key('off.board'), store)
export const saveBoard = (hydra: Hydra, data: BoardResponse, at: number) => keep(hydra.key('off.board'), { at, data } satisfies SavedBoard, store)

export const savedChats = (hydra: Hydra): Chats => recall<Chats>(hydra.key('off.chats'), store) ?? {}
export const saveChats = (hydra: Hydra, chats: Chats) => keep(hydra.key('off.chats'), Object.fromEntries(Object.entries(chats).filter(([, c]) => c.loaded).slice(-CHATS)
  .map(([thread, c]) => [thread, { ...c, entries: c.entries.slice(-ENTRIES), pending: null }])), store)

/** A hydra that will not have this device leaves nothing of itself here but what was written to it. */
export const forget = (hydra: Hydra) => { keep(hydra.key('off.board'), null, store); keep(hydra.key('off.chats'), null, store) }

/** A session is running in the chat. */
export const runsIn = (board: BoardResponse, thread: string): boolean =>
  board.own.some(id => board.threads[id] === thread && !board.crashed.includes(id))

/** Why a message that waited must not be sent now that hydra can be asked, or nothing. `board` was just read. */
export function overtaken(out: Outgoing, board: BoardResponse): string | undefined {
  if (out.had && !runsIn(board, out.thread)) return 'the session ended while you were offline'
  if (!out.on) return undefined
  const open = waiting(board.board, new Set(board.starting), new Set(board.crashed)).filter(w => board.threads[w.id] === out.thread).flatMap(w => w.asks)
  return out.on.split('\n').some(ask => open.includes(ask)) ? undefined : 'the question was answered while you were offline'
}

export function keepThePage(): void {
  // Refused outside https and localhost, where the page works as before.
  void navigator.serviceWorker?.register('/sw.js').catch(() => {})
}
