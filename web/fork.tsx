// "Fork from here", beside when a message was sent.

import { useEffect, useRef, useState } from 'preact/hooks'
import type { SpawnResponse } from '../shared/web-api.js'
import { Refused } from './call.js'
import { chatPath, chatScreen, useHydra } from './hydra.js'
import { newKey } from './outbox.js'

/** The key of each press not yet answered, by chat and message: pressed again, it starts no second fork. */
const keys = new Map<string, string>()

export function ForkHere({ thread, message }: { thread: string; message: string }) {
  const { call, go } = useHydra()
  const [state, set] = useState<'running' | { error: string }>()
  /** A reader who has moved to another chat is not taken off it. */
  const here = useRef(true)
  useEffect(() => () => { here.current = false }, [])
  const press = () => {
    set('running')
    const at = `${thread} ${message}`, key = keys.get(at) ?? newKey()
    keys.set(at, key)
    void call<SpawnResponse>(chatPath(thread, '/fork'), { key, message }).then(
      ({ threadId }) => { keys.delete(at); set(undefined); if (here.current) go(chatScreen(threadId)) },
      (err: Error) => { if (err instanceof Refused) keys.delete(at); set({ error: err.message }) })
  }
  return <>
    <button class="forkhere" disabled={state === 'running'} onClick={e => { e.stopPropagation(); press() }}>{state === 'running' ? 'Forking…' : 'Fork from here'}</button>
    {typeof state === 'object' && <span class="failed" role="alert">Couldn't fork: {state.error}</span>}
  </>
}
