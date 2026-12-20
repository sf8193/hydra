// needs.json: the handle each thing waiting on the operator (an On you item) was given, and the one post that says it in its session's thread.
// A handle is `Y<n>`: `next` only grows, so one is never renumbered and never reused, whatever closes or is pruned. The file is read once, on first use.
// A file that exists but cannot be read is never overwritten and never restarted from 1: no handle is given until the operator has dealt with it. Nor is a handle given when the write fails.
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from './config.js'
import { atomicWriteFileSync } from './util.js'

/** The post that says a need in its session's thread: where it is, and the text last written (so an edit is made only when the text changes). */
export type NeedPost = { channel: string; messageId: string; url?: string; text: string }
/** How long a closed need is kept (its handle still answers "closed"), then dropped. */
export const CLOSED_KEPT_MS = 7 * 24 * 3600_000
/**
 * One need: `session` is the live session it belongs to (a reply to its handle goes there). `closed` is when it left On you; a closed record keeps only
 * its handle, session and act (what a reply to the handle says it was). `postless`: its post was deleted and could not be remade, so it has none and
 * the board's act links the item's own link; `reposted`: its post was remade once after being deleted.
 */
export type NeedRecord = { handle: number; session: string; opened: number; /** Its act, as last drawn: what a reply to the handle says it answers, and what a closed post strikes. */ act?: string; /** The need its post last drew (a BoardNeed), kept so the closed post is drawn whole. */ need?: Record<string, unknown>; post?: NeedPost; postless?: true; reposted?: true; closed?: number }
type Ledger = { next: number; needs: Record<string, NeedRecord> }

const file = () => join(STATE_DIR, 'needs.json')
let ledger: Ledger | undefined
/** Set when the file exists and cannot be read: nothing is given or written until the daemon next starts. */
let unreadable = false

function load(): Ledger | undefined {
  if (ledger) return ledger
  if (unreadable) return undefined
  if (!existsSync(file())) return ledger = { next: 1, needs: {} }
  try {
    const raw = JSON.parse(readFileSync(file(), 'utf8')) as Ledger
    if (typeof raw?.next !== 'number' || !raw.needs || typeof raw.needs !== 'object') throw new Error('not a needs ledger')
    return ledger = raw
  } catch (e) {
    unreadable = true
    process.stderr.write(`daemon: needs.json cannot be read (${(e as Error).message}): no handles are given until it is fixed or removed\n`)
    return undefined
  }
}
/** Whether the ledger was written; a failure is logged. */
function save(l: Ledger): boolean {
  try { atomicWriteFileSync(file(), JSON.stringify(l)); return true } catch (e) { process.stderr.write(`daemon: needs.json not written: ${(e as Error).message}\n`); return false }
}
/** Whether the ledger file exists and cannot be read (so a handle cannot be looked up). */
export const needsUnreadable = (): boolean => { load(); return unreadable }

export const handleText = (n: number): string => `Y${n}`

/** The need `id` (what the board calls an On you item: its session and key, its card, or its words), given its handle the first time it is seen. Seen again after it closed, it keeps the handle and opens anew (no post). Undefined when the file cannot be read or written: the item has no handle (a number is never given that was not stored). */
export function needRecord(id: string, session: string, now: number, act?: string): NeedRecord | undefined {
  const l = load()
  if (!l) return undefined
  const old = l.needs[id]
  if (old && !old.closed && old.session === session) { if (act && old.act !== act) { old.act = act; save(l) } return old }
  const rec: NeedRecord = { handle: old ? old.handle : l.next, session, opened: now, ...(act ? { act } : {}) }
  // A handle is given only once it is written: one that was not could be given again after a restart reads the file back.
  if (!old) l.next++
  l.needs[id] = rec
  if (!save(l)) { if (!old) l.next--; if (old) l.needs[id] = old; else delete l.needs[id]; return undefined }
  return rec
}
/** The need a handle stands for, and its id. */
export function needByHandle(n: number): { id: string; need: NeedRecord } | undefined {
  const hit = Object.entries(load()?.needs ?? {}).find(([, a]) => a.handle === n)
  return hit && { id: hit[0], need: hit[1] }
}
export const openNeeds = (): Array<[string, NeedRecord]> => Object.entries(load()?.needs ?? {}).filter(([, a]) => !a.closed)
export function recordPost(id: string, post: NeedPost, need?: Record<string, unknown>, reposted?: true): void {
  const l = load(), a = l?.needs[id]
  if (l && a) { a.post = post; delete a.postless; if (need) a.need = need; if (reposted) a.reposted = true; save(l) }
}
/** The post is gone and could not be remade: the need has none, and no pass tries again. */
export function markPostless(id: string): void { const l = load(), a = l?.needs[id]; if (l && a) { delete a.post; a.postless = true; save(l) } }
/** Closes a need at `now`, and keeps of it only what a reply to its handle needs. */
export function closeNeed(id: string, now: number): void {
  const l = load(), a = l?.needs[id]
  if (l && a) { a.closed = now; delete a.need; delete a.post; delete a.postless; delete a.reposted; save(l) }
}
/** Drops the needs closed more than CLOSED_KEPT_MS ago. Their handles are never given again (`next` only grows). */
export function pruneClosed(now: number): void {
  const l = load()
  if (!l) return
  const old = Object.entries(l.needs).filter(([, a]) => a.closed && now - a.closed > CLOSED_KEPT_MS)
  if (!old.length) return
  for (const [id] of old) delete l.needs[id]
  save(l)
}
/** Test seam: forget what was read, so the next use reads the file again. */
export const _forgetNeedsForTesting = (): void => { ledger = undefined; unreadable = false }
