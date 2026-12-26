// Ends what a session is doing now. Not the menu's Stop, which ends the session, so it is not called that.

import { useEffect, useState } from 'preact/hooks'
import { useHydra } from './hydra.js'

/** How long a press is given to show in the chat before the button comes back. */
const STOPPING_MS = 5_000

/** `reread`: reads the board and this chat again. The button is gone once the chat says no turn is working. */
export function Interrupt({ thread, session, name, reread }: { thread: string; session: string; name: string; reread: () => void }) {
  const { call } = useHydra()
  const [state, setState] = useState<'ready' | 'asked' | 'stopping' | { error: string }>('ready')
  // Sent once, now or never: a press that waited for signal would stop a later turn.
  const press = () => {
    setState('asked')
    call(`/api/chats/${encodeURIComponent(thread)}/interrupt`, { session }).then(() => setState('stopping'), (err: Error) => setState({ error: err.message }))
  }
  // An engine can take a moment to say its turn ended, and tells nobody when it does.
  useEffect(() => {
    if (state !== 'stopping') return
    reread()
    const again = setInterval(reread, 1000), back = setTimeout(() => setState('ready'), STOPPING_MS)
    return () => { clearInterval(again); clearTimeout(back) }
  }, [state])
  const busy = state === 'asked' || state === 'stopping'
  return <div class="interrupt">
    {typeof state === 'object' && <span class="sm failed" role="alert">{state.error}</span>}
    <button disabled={busy} aria-label={busy ? `Stopping ${name}` : `Interrupt ${name}`} onClick={press}>
      <span aria-hidden="true">■ </span>{busy ? 'Stopping…' : 'Interrupt'}
    </button>
  </div>
}
