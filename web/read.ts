// Something of the hydra on screen, read and kept fresh while it is shown.

import { useEffect, useRef, useState } from 'preact/hooks'
import { noSession } from './call.js'
import { useHydra } from './hydra.js'

/** `error`: why the last read failed; `data` is then from the one before, unless hydra said there is no session. Neither while the first is out. */
export type Read<T> = { data?: T; error?: Error }

/**
 * Reads `path` now, whenever `again` changes, and when the page or the signal comes back; never while the page is hidden. Only the newest
 * read counts, since an older one can answer last. `path` undefined: there is nothing to read. `every`: how long after an
 * answer to read again, ms, from what is known now; a slow answer is waited out.
 */
export function useRead<T>(path: string | undefined, { again, every }: { again?: unknown; every?: (now: Read<T>) => number | undefined } = {}): Read<T> {
  const { call } = useHydra()
  const [got, setGot] = useState<Read<T> & { path?: string }>({})
  const reads = useRef(0)
  const read = () => {
    if (!path || document.hidden) return
    const mine = ++reads.current
    const settle = (next: (was: Read<T> & { path?: string }) => Read<T>) => { if (mine === reads.current) setGot(was => ({ ...next(was), path })) }
    call<T>(path).then(data => settle(() => ({ data })), (error: Error) => settle(was => ({ data: was.path === path && !noSession(error) ? was.data : undefined, error })))
  }
  const newest = useRef(read)
  newest.current = read
  useEffect(() => { read(); return () => { reads.current++ } }, [path, again])
  // What was read before must not flash when the same thing is asked for again later.
  useEffect(() => () => setGot({}), [path])
  useEffect(() => {
    const back = () => newest.current()
    addEventListener('online', back)
    document.addEventListener('visibilitychange', back)
    return () => { removeEventListener('online', back); document.removeEventListener('visibilitychange', back) }
  }, [])
  const now: Read<T> = got.path === path ? got : {}
  const wait = every?.(now)
  useEffect(() => {
    if (wait === undefined) return
    const timer = setTimeout(() => newest.current(), wait)
    return () => clearTimeout(timer)
  }, [wait, got])
  return now
}
