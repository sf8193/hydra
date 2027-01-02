// Finding a session by what is typed, for Home's box and the one ⌘K opens: live ones at once, ended ones from hydra.

import { useEffect, useState } from 'preact/hooks'
import type { EndedResponse } from '../shared/web-api.js'
import { doing, type Row, type Waiting } from './tree.js'

export type Ended = EndedResponse['sessions'][number]
export type SearchEnded = (q: string) => Promise<EndedResponse>

/** How long typing has to stop before the ended sessions are searched. */
const SEARCH_MS = 200

/** With nothing typed, both lists are whole and no ended ones are asked for. `ended` is undefined while its search is out. */
export function useSearch(typed: string, every: Row[], rowless: Waiting[], search: SearchEnded) {
  const query = typed.trim().toLowerCase()
  /** With the search they answer: an older one's are not shown as back, even for the frame before they are dropped. */
  const [got, setGot] = useState<{ query: string; ended: Ended[] | { error: string } }>()
  useEffect(() => {
    setGot(undefined)
    if (!query) return
    // A slow answer to an older search is dropped with its timer.
    let live = true
    const wait = setTimeout(() => search(query).then(
      r => { if (live) setGot({ query, ended: r.sessions }) }, (err: Error) => { if (live) setGot({ query, ended: { error: err.message } }) }), SEARCH_MS)
    return () => { live = false; clearTimeout(wait) }
  }, [query])
  return {
    query,
    rows: query ? every.filter(r => `${r.s.name} ${r.s.description} ${doing(r.s)} ${r.status}`.toLowerCase().includes(query)) : every,
    rowless: query ? rowless.filter(w => `${w.name} ${w.work} ${w.asks.map(a => a.text).join(' ')}`.toLowerCase().includes(query)) : rowless,
    ended: got?.query === query ? got.ended : undefined,
  }
}
