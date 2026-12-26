// A message's copy button: the text as it was written, markdown and all.

import { useEffect, useState } from 'preact/hooks'

/** How long the tick shows. */
const DONE_MS = 1000

/** Whether something was just done, and saying that it was. */
export function useDone() {
  const [done, setDone] = useState(false)
  useEffect(() => {
    if (!done) return
    const back = setTimeout(() => setDone(false), DONE_MS)
    return () => clearTimeout(back)
  }, [done])
  return [done, () => setDone(true)] as const
}

export function Copy({ text }: { text: string }) {
  const [done, did] = useDone()
  // A refused clipboard leaves the icon as it was: no tick for a copy that did not happen.
  return <>
    <button class="copy" aria-label="Copy message" title="Copy message" onClick={() => void navigator.clipboard.writeText(text).then(did, () => {})}>
      <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d={done ? 'M3 8.5l3.5 3.5L13 4.5' : 'M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3'} fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /></svg>
    </button>
    <span class="vh" role="status">{done ? 'Copied' : ''}</span>
  </>
}
