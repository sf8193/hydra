// The waits on a thread's record (shared/waits.ts says what one is): the one writer of `ThreadMetadata.waits`. A wait is the thread's, so it outlives a
// daemon restart, a crash, a relaunch and a handoff. app/waits.ts sets them, wakes the thread for them and cancels them; states: diagrams/wait-states.mmd.

import { emit } from '../infra/event-bus.js'
import { nowMs } from '../shared/clock.js'
import { forNewThread, type Wait } from '../shared/waits.js'
import { threadRegistry } from './registry.js'

export const waitsOn = (threadId: string): readonly Wait[] => threadRegistry.get(threadId)?.waits ?? []

/** Whether a thread waits for something: its session is kept past an idle limit, and boot recovery brings it back however idle. */
export const threadWaits = (threadId: string): boolean => waitsOn(threadId).length > 0

/** The thread these waits are on now (they move together): `last`, where they were last seen, unless they have moved. */
export function threadHolding(waits: readonly Wait[], last: string): string {
  const holds = (on: readonly Wait[] | undefined) => !!on?.some(w => waits.some(b => b.id === w.id))
  return holds(waitsOn(last)) ? last : [...threadRegistry.values()].find(t => holds(t.waits))?.threadId ?? last
}

export function storeWaits(threadId: string, waits: readonly Wait[]): void {
  const thread = threadRegistry.get(threadId)
  if (!thread) return
  if (waits.length) thread.waits = [...waits]; else delete thread.waits
  threadRegistry.persist()
  emit('waits:changed', { threadId })
}

/** A message reached the thread's session while it waits. Whether it has a wait to note it on. */
export function noteWoken(threadId: string, at: number): boolean {
  const thread = threadRegistry.get(threadId)
  if (!thread?.waits?.length) return false
  thread.waits = thread.waits.map(w => ({ ...w, wokenAt: at }))
  threadRegistry.debouncedPersist()
  return true
}

/** Takes ended waits off the record. `wokenAt`: when they were delivered; without it they were cancelled or dropped, now. */
export function removeWaits(threadId: string, gone: readonly Wait[], wokenAt?: number): void {
  const ended = waitsOn(threadId).filter(w => gone.some(g => g.id === w.id))
  if (!ended.length) return
  storeWaits(threadId, waitsOn(threadId).filter(w => !ended.includes(w)))
  emit('waits:ended', { threadId, ended, at: wokenAt ?? nowMs(), woke: wokenAt !== undefined })
}

/** Ends the thread's waits (or only `waits`) undelivered. `why`: for the daemon log. */
export function dropWaits(threadId: string, why: string, waits = waitsOn(threadId)): void {
  if (!waits.length) return
  removeWaits(threadId, waits)
  process.stderr.write(`daemon: waits: dropped ${waits.length} of thread ${threadId}, ${why} (${waits.map(w => w.id).join(', ')})\n`)
}

/** The work goes on in another thread (a revive whose thread is gone, a duplicate that recovery folds into another): its waits go along. */
export function moveWaits(fromThreadId: string, toThreadId: string): void {
  const waits = waitsOn(fromThreadId)
  if (!waits.length || fromThreadId === toThreadId || !threadRegistry.get(toThreadId)) return
  storeWaits(toThreadId, [...waitsOn(toThreadId), ...forNewThread(waits)])
  storeWaits(fromThreadId, [])
  process.stderr.write(`daemon: waits: moved ${waits.length} from thread ${fromThreadId} to ${toThreadId}\n`)
}
