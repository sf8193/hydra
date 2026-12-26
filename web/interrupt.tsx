// Ends what a session is doing now. Not the menu's Stop, which ends the session, so it is not called that.

import { useState } from 'preact/hooks'
import { useHydra } from './hydra.js'

export function Interrupt({ thread, session, name }: { thread: string; session: string; name: string }) {
  const { call } = useHydra()
  const [state, setState] = useState<'ready' | 'asked' | { error: string }>('ready')
  // Sent once, now or never: a press that waited for signal would stop a later turn.
  const press = () => {
    setState('asked')
    call(`/api/chats/${encodeURIComponent(thread)}/interrupt`, { session }).then(() => setState('ready'), (err: Error) => setState({ error: err.message }))
  }
  return <div class="interrupt">
    {typeof state === 'object' && <span class="sm failed" role="alert">{state.error}</span>}
    <button class="btn" disabled={state === 'asked'} aria-label={`Interrupt ${name}`} onClick={press}>
      <span aria-hidden="true">■ </span>Interrupt
    </button>
  </div>
}
