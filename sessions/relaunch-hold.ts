// A thread held while its session is relaunched (app/relaunch.ts): between the kill and the new launch claiming the thread, the
// thread has no session, so a message would go elsewhere (a person's to main, a session's to "no session named"). Each way a
// message picks its session waits here first: the router (a person's message), send_to_thread, and the target deliveries (CLI,
// sends_to). The hold settles with undefined (route again: the new launch is there) or why the message cannot be delivered.

/** What a held message does once the hold settles: undefined, route again; else refused with this reason. */
export type HoldOutcome = string | undefined
type Held = { threadId: string; name: string; sessionId: string; settled: Promise<HoldOutcome> }

const holds = new Set<Held>()

/** Hold the thread of `s` (by its thread, its name and its id) until `until` settles; a message held meanwhile does as `settled` says,
 *  which may settle first (a relaunch past its time limit refuses the messages that wait, and those that come while it runs on). */
export function holdThread(s: { threadId: string; tmuxName: string; sessionId: string }, settled: Promise<HoldOutcome>, until: Promise<unknown> = settled): void {
  const held: Held = { threadId: s.threadId, name: s.tmuxName, sessionId: s.sessionId, settled }
  holds.add(held)
  const release = () => { holds.delete(held) }
  void until.then(release, release)
}

/** The hold a message to this thread, name or session id waits on, if one is in place. */
export function heldFor(to: { threadId?: string; name?: string; sessionId?: string }): Promise<HoldOutcome> | undefined {
  for (const h of holds) {
    if ((to.threadId && h.threadId === to.threadId) || (to.name && h.name === to.name) || (to.sessionId && h.sessionId === to.sessionId)) return h.settled
  }
  return undefined
}
