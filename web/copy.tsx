// A message's copy button: the text as it was written, markdown and all.

import { useEffect, useState } from 'preact/hooks'

/** How long what a button says of itself shows. */
const DONE_MS = 1000

/** Something said for a moment. */
export function useFlash<T>() {
  const [said, say] = useState<T>()
  useEffect(() => {
    if (said === undefined) return
    const back = setTimeout(() => say(undefined), DONE_MS)
    return () => clearTimeout(back)
  }, [said])
  return [said, say] as const
}

export function Copy({ text, what = 'message' }: { text: string | (() => string); what?: 'message' | 'code' | "the screen's text" | 'the settings lines' | 'the command' }) {
  const [done, setDone] = useFlash<true>()
  // A refused clipboard leaves the icon as it was: no tick for a copy that did not happen.
  return <>
    <button class="copy" aria-label={`Copy ${what}`} title={`Copy ${what}`} onClick={() => void navigator.clipboard.writeText(typeof text === 'string' ? text : text()).then(() => setDone(true), () => {})}>
      <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d={done ? 'M3 8.5l3.5 3.5L13 4.5' : 'M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3'} fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /></svg>
    </button>
    <span class="vh" role="status">{done ? 'Copied' : ''}</span>
  </>
}
