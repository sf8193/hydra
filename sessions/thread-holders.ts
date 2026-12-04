// Things outside a session that keep its thread in use: a connector's conversations bound to the thread wait for a session
// there. Boot recovery (app/recover-idle.ts) revives such a thread's session however long it was idle. daemon.ts adds each
// connector's test at boot; nothing here or in recovery names one.
const holders = new Set<(threadId: string) => boolean>()

/** Adds a test of whether a thread is held; returns its removal. */
export function addThreadHolder(holds: (threadId: string) => boolean): () => void {
  holders.add(holds)
  return () => { holders.delete(holds) }
}

/** Whether anything outside the session holds this thread. */
export const threadHeld = (threadId: string): boolean => [...holders].some(h => h(threadId))
