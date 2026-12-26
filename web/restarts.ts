// The restarts asked for from this page, and what became of each.

import { useLayoutEffect, useState } from 'preact/hooks'
import type { Fix } from './act.js'
import type { Board } from './board.js'
import type { Hydra } from './hydra.js'
import type { Waiting } from './tree.js'

/** How long one is waited for before it is called unconfirmed: it is answered once the session has started, which can take tens of seconds. */
const RESTART_MS = 120_000

/** Gives the restart a waiting session can be asked for, or undefined where there is none. */
export function useRestarts({ call }: Hydra, board: Board | undefined) {
  /** `from`: the status it was asked from. Once that changes, what became of it is old news. */
  const [asked, setAsked] = useState<Record<string, { from: string; state: NonNullable<Fix['state']> }>>({})
  useLayoutEffect(() => { if (board) setAsked(was => Object.fromEntries(Object.entries(was).filter(([id, f]) => board.statusOf(id) === f.from))) }, [board])

  return (w: Waiting): Fix | undefined => {
    const status = w.row?.s.status
    // With no row, a session hydra still has a chat for is one that crashed.
    const from = status ? (w.row!.mark === 'stuck' && status.actionable ? status.state : undefined)
      : board?.crashed(w.id) ? 'crashed' : undefined
    if (!from) return undefined
    const set = (state: Fix['state']) => setAsked(({ [w.id]: _, ...rest }) => state ? { ...rest, [w.id]: { from, state } } : rest)
    return {
      label: from === 'crashed' || from === 'disconnected' ? 'Restart' : 'Unstick',
      state: asked[w.id]?.state,
      run: () => {
        set('restarting')
        const late = setTimeout(() => set({ error: "Couldn't confirm it restarted." }), RESTART_MS)
        call(`/api/sessions/${encodeURIComponent(w.id)}/fix`, { shown: from })
          .then(() => set(undefined), (err: Error) => set({ error: err.message }))
          .finally(() => clearTimeout(late))
      },
    }
  }
}
