import type { PaneTarget } from '../../shared/host-protocol.js'

/** A pane's name as tmux and this queue address it: the session, and the window of it when the engine keeps its chat in one. */
export const paneName = (t: PaneTarget): string => (t.window ? `${t.tmuxName}:${t.window}` : t.tmuxName)

/**
 * The order of writes into one pane, kept equal on every host: actions on a pane run one after another, each complete, and a failed one does not
 * poison the next. An interrupt goes at once, but waits for a typed message already between its text and its Enter, so Escape never lands between the two.
 * `queued`: runs after the pane's earlier actions. `pair`: a `queued` one that is a text-then-key pair, so an interrupt waits for it. `interrupt`: not queued.
 */
export type PaneWrite = 'queued' | 'pair' | 'interrupt'

export class PaneQueue {
  /** Per pane, the tail of its queued actions: one action's keys never land between another's. */
  private readonly queues = new Map<string, Promise<void>>()
  /** Per pane, a pair in the middle of its text-then-key: an `interrupt` waits for it. */
  private readonly pairs = new Map<string, Promise<void>>()

  submit(pane: string, write: PaneWrite, perform: () => Promise<void>): Promise<void> {
    if (write === 'interrupt') return (this.pairs.get(pane) ?? Promise.resolve()).then(perform)
    const previous = this.queues.get(pane) ?? Promise.resolve()
    const done = previous.then(() => {
      const performed = perform()
      if (write === 'pair') {
        const settled = performed.then(() => {}, () => {})
        this.pairs.set(pane, settled)
        void settled.then(() => { if (this.pairs.get(pane) === settled) this.pairs.delete(pane) })
      }
      return performed
    })
    const tail = done.catch(() => {})
    this.queues.set(pane, tail)
    void tail.then(() => { if (this.queues.get(pane) === tail) this.queues.delete(pane) })
    return done
  }
}
